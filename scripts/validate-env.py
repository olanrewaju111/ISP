#!/usr/bin/env python3
"""Validate myWorldConnect ISP deployment environment without printing secrets."""
from __future__ import annotations

import base64
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = ROOT / ".env"
COMPOSE_FILES = ("docker-compose.yml", "infra/production/docker-compose.yml")
REQUIRED = (
    "POSTGRES_PASSWORD",
    "RADIUS_REST_SECRET",
    "NAS_RADIUS_SECRET",
    "HFX_HOTSPOT_RECOVERY_PEPPER",
    "HFX_HOTSPOT_CREDENTIAL_KEY",
    "HOTSPOT_ENFORCEMENT_CRON_SECRET",
)
HEX_LENGTHS = {
    "RADIUS_REST_SECRET": 48,
    "NAS_RADIUS_SECRET": 64,
    "HFX_HOTSPOT_RECOVERY_PEPPER": 64,
    "HOTSPOT_ENFORCEMENT_CRON_SECRET": 64,
}


def parse_env(path: Path) -> tuple[dict[str, str], list[str]]:
    values: dict[str, str] = {}
    duplicates: list[str] = []
    if not path.is_file():
        raise RuntimeError(".env file is missing")
    for number, raw in enumerate(path.read_text().splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = re.match(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$", line)
        if not match:
            raise RuntimeError(f".env contains an invalid assignment on line {number}")
        key, value = match.groups()
        if key in values:
            duplicates.append(key)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        else:
            value = re.split(r"\s+#", value, maxsplit=1)[0].rstrip()
        values[key] = value
    return values, duplicates


def fail(message: str) -> None:
    print(f"FAIL: {message}")
    sys.exit(1)


def main() -> None:
    try:
        values, duplicates = parse_env(ENV_FILE)
    except Exception as exc:
        fail(str(exc))

    if duplicates:
        fail("duplicate .env keys: " + ", ".join(sorted(set(duplicates))))

    missing = [key for key in REQUIRED if not values.get(key)]
    if missing:
        fail("missing required variables: " + ", ".join(missing))

    for key, length in HEX_LENGTHS.items():
        value = values[key]
        if len(value) != length or not re.fullmatch(r"[0-9a-fA-F]+", value):
            fail(f"{key} must be exactly {length} hexadecimal characters")

    if len(values["POSTGRES_PASSWORD"]) < 32 or values["POSTGRES_PASSWORD"].startswith("<"):
        fail("POSTGRES_PASSWORD must be a generated secret of at least 32 characters")

    credential_key = values["HFX_HOTSPOT_CREDENTIAL_KEY"]
    try:
        decoded = base64.b64decode(credential_key, validate=True)
    except Exception:
        fail("HFX_HOTSPOT_CREDENTIAL_KEY must be valid base64")
    if len(decoded) != 32:
        fail("HFX_HOTSPOT_CREDENTIAL_KEY must decode to exactly 32 bytes")

    secure = values.get("AUTH_COOKIE_SECURE", "true").lower()
    if secure not in ("true", "false"):
        fail("AUTH_COOKIE_SECURE must be true or false")
    if secure == "false":
        print("WARN: AUTH_COOKIE_SECURE=false; use only while the site is HTTP-only.")

    try:
        import shutil
        if not shutil.which("docker"):
            fail("Docker CLI is not installed; Compose validation cannot run")
        for compose_file in COMPOSE_FILES:
            path = ROOT / compose_file
            if not path.is_file():
                fail(f"Compose file is missing: {compose_file}")
            command = [
                "docker", "compose", "--env-file", str(ENV_FILE),
                "-f", str(path), "config", "--format", "json",
            ]
            result = subprocess.run(
                command, cwd=ROOT, text=True, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, check=False,
            )
            if result.returncode:
                fail(f"Compose validation failed for {compose_file}; inspect locally with docker compose config")
            config = json.loads(result.stdout)
            app_env = config.get("services", {}).get("app", {}).get("environment", {})
            resolved = str(app_env.get("AUTH_COOKIE_SECURE", "")).lower()
            if resolved != secure:
                fail(f"{compose_file} does not pass AUTH_COOKIE_SECURE consistently to app")
            print(f"PASS: {compose_file} resolves and passes app environment")
    except json.JSONDecodeError:
        fail("Compose returned invalid JSON")
    except FileNotFoundError:
        fail("Docker CLI is unavailable")

    print("PASS: required secrets, formats, duplicate keys and cookie setting validated.")
    print("No secret values were displayed.")


if __name__ == "__main__":
    main()
