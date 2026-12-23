#!/usr/bin/env python3
"""Static validation of the Heedfx Docker stacks (no Docker daemon required):
YAML semantics, required-var gates, healthcheck chain, entrypoint sed
correctness, migration readiness, build-context hygiene, env coverage vs the
app's process.env reads — for BOTH the root unified stack (docker-compose.yml)
and the audited minimal core (infra/production/docker-compose.yml)."""
import re
import yaml
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
fails: list[str] = []
runs = 0


def check(name, ok, detail=""):
    global runs
    runs += 1
    print(("PASS  " if ok else "FAIL  ") + name + (f" — {detail}" if detail else ""))
    if not ok:
        fails.append(name)


# ── A. infra/production — audited minimal core (postgres/redis/app/freeradius)
d = yaml.safe_load((ROOT / "infra/production/docker-compose.yml").read_text())
svcs = d["services"]

check("(core) services include DB-backed NAS renderer before FreeRADIUS", set(svcs) == {"postgres", "redis", "app", "bootstrap-admin", "hotspot-enforcement", "fup-reconcile", "radius-client-render", "freeradius"})
app_env = svcs["app"]["environment"]
core = ["DATABASE_URL", "REDIS_URL", "NODE_ENV", "RADIUS_REST_SECRET"]
check("(core) env wired into app", all(k in app_env for k in core), ", ".join(core))
providers = ["FLUTTERWAVE_SECRET_KEY", "FLUTTERWAVE_SECRET_HASH",
             "TERMII_API_KEY", "TERMII_SENDER_ID", "RESEND_API_KEY", "NOTIFICATIONS_FROM_EMAIL",
             "AD_VIEWER_SALT"]
check("(core) optional provider/salt passthroughs declared", all(k in app_env for k in providers))
check("(core) postgres requires POSTGRES_PASSWORD (:? gate)",
      str(svcs["postgres"]["environment"]["POSTGRES_PASSWORD"]).startswith("${POSTGRES_PASSWORD:?"))
check("(core) app requires RADIUS_REST_SECRET (:? gate)",
      str(app_env["RADIUS_REST_SECRET"]).startswith("${RADIUS_REST_SECRET:?"))
check("(core) app healthy -> DB-backed NAS renderer completed -> FreeRADIUS",
      svcs["app"]["depends_on"]["postgres"]["condition"] == "service_healthy"
      and svcs["app"]["depends_on"]["redis"]["condition"] == "service_healthy"
      and svcs["radius-client-render"]["depends_on"]["app"]["condition"] == "service_healthy"
      and svcs["freeradius"]["depends_on"]["app"]["condition"] == "service_healthy"
      and svcs["freeradius"]["depends_on"]["radius-client-render"]["condition"] == "service_completed_successfully"
      and all("healthcheck" in svcs[s] for s in ("postgres", "redis", "app")))
fr_entry = svcs["freeradius"]["entrypoint"][2]
check("(core) freeradius entrypoint swaps secret through the closing quote (no doubling)",
      '${RADIUS_REST_SECRET}' in fr_entry and 'X-RADIUS-SECRET: [^\\"]*\\"' in fr_entry
      and 'X-RADIUS-SECRET: [^\\"]*$' in fr_entry and 'SECRET: $' in fr_entry,
      "adds-quote-after-quote-preserving-match doubles it -> radiusd refuses to boot")
check("(core) freeradius entrypoint rewrites connect_uri to the bridge upstream",
      r'connect_uri = \"[^\"]*\"' in fr_entry and r'connect_uri = \"http://app:3000\"' in fr_entry,
      "committed lab tree targets 127.0.0.1 (host net) — dead in bridge mode")
check("(core) freeradius entrypoint ends with exec freeradius -f", fr_entry.rstrip().endswith("exec freeradius -f"))
check("(core) OTP echo forced off in production", app_env.get("HFX_EXPOSE_OTP_IN_RESPONSE") == "")
check("(core) ports 3000/tcp + LAN-bound 1812-1813/udp only",
      svcs["app"]["ports"] == ["3000:3000"] and svcs["freeradius"]["ports"] ==
      ["${HFX_RADIUS_BIND_IP:-10.22.32.10}:1812:1812/udp",
       "${HFX_RADIUS_BIND_IP:-10.22.32.10}:1813:1813/udp"])
check("(core) NAS renderer uses isolated Docker target and encrypted DB inputs",
      svcs["radius-client-render"]["build"]["target"] == "radius-config"
      and "HFX_NAS_CREDENTIAL_KEY" in svcs["radius-client-render"]["environment"]
      and "NAS_RADIUS_SECRET" in svcs["radius-client-render"]["environment"]
      and svcs["radius-client-render"]["restart"] == "no")
check("(core) FreeRADIUS clients.conf includes generated runtime allowlist",
      "$INCLUDE ${confdir}/clients.generated.conf" in (ROOT / "infra/freeradius/etc/clients.conf").read_text()
      and "clients.generated.conf" in (ROOT / ".gitignore").read_text())
check("(core) named volumes pgdata/redisdata", sorted(d["volumes"]) == ["pgdata", "redisdata"])

# ── B. root docker-compose.yml — unified full stack
r = yaml.safe_load((ROOT / "docker-compose.yml").read_text())
rs = r["services"]

check("(unified) services include NAS renderer + migrate + adminer(tools)",
      set(rs) == {"postgres", "redis", "migrate", "app", "bootstrap-admin", "hotspot-enforcement", "fup-reconcile", "radius-client-render", "freeradius", "adminer"}
      and rs["adminer"].get("profiles") == ["tools"], f"{sorted(rs)}")
renv = rs["app"]["environment"]
check("(unified) app env covers core + providers + OTP gate",
      all(k in renv for k in core + providers) and renv.get("HFX_EXPOSE_OTP_IN_RESPONSE") == "")
check("(unified) required-var gates on postgres + app",
      str(rs["postgres"]["environment"]["POSTGRES_PASSWORD"]).startswith("${POSTGRES_PASSWORD:?")
      and str(renv["RADIUS_REST_SECRET"]).startswith("${RADIUS_REST_SECRET:?"))
check("(unified) migrate one-shot: deps-stage target, pg-gated, no restart",
      rs["migrate"]["build"]["target"] == "migrate"
      and rs["migrate"]["build"]["dockerfile"] == "infra/production/Dockerfile"
      and rs["migrate"]["depends_on"]["postgres"]["condition"] == "service_healthy"
      and rs["migrate"]["restart"] == "no")
mig_cmd = "prisma migrate deploy"
dockerfile_txt = (ROOT / "infra/production/Dockerfile").read_text()
check("(unified) migrate target CMD runs prisma migrate deploy on the postgres schema",
      "FROM deps AS migrate" in dockerfile_txt and mig_cmd in dockerfile_txt
      and "schema.postgres.prisma" in dockerfile_txt)
check("(unified) app waits for migrate + NAS renderer waits for app health",
      rs["app"]["depends_on"]["migrate"]["condition"] == "service_completed_successfully"
      and rs["app"]["depends_on"]["postgres"]["condition"] == "service_healthy"
      and rs["app"]["depends_on"]["redis"]["condition"] == "service_healthy"
      and rs["radius-client-render"]["depends_on"]["migrate"]["condition"] == "service_completed_successfully"
      and rs["radius-client-render"]["depends_on"]["postgres"]["condition"] == "service_healthy"
      and rs["freeradius"]["depends_on"]["radius-client-render"]["condition"] == "service_completed_successfully")
check("(unified) app healthcheck present (unauthenticated DB-backed /api/health)",
      "wget" in rs["app"]["healthcheck"]["test"][1] and "/api/health" in rs["app"]["healthcheck"]["test"][1])
check("(unified) freeradius entrypoint: quote-safe secret swap + bridge URI sed then exec -f",
      'X-RADIUS-SECRET: [^\\"]*\\"' in rs["freeradius"]["entrypoint"][2]
      and 'X-RADIUS-SECRET: [^\\"]*$' in rs["freeradius"]["entrypoint"][2]
      and r'connect_uri = \"http://app:3000\"' in rs["freeradius"]["entrypoint"][2]
      and rs["freeradius"]["entrypoint"][2].rstrip().endswith("exec freeradius -f"))
check("(unified) parameterized app/adminer ports + LAN-bound RADIUS ports",
      rs["app"]["ports"] == ["${HFX_APP_PORT:-3000}:3000"]
      and rs["freeradius"]["ports"] ==
      ["${HFX_RADIUS_BIND_IP:-10.22.32.10}:${HFX_RADIUS_AUTH_PORT:-1812}:1812/udp",
       "${HFX_RADIUS_BIND_IP:-10.22.32.10}:${HFX_RADIUS_ACCT_PORT:-1813}:1813/udp"]
      and rs["adminer"]["ports"] == ["${HFX_ADMINER_PORT:-8081}:8080"])
check("(unified) NAS renderer uses isolated Docker target and encrypted DB inputs",
      rs["radius-client-render"]["build"]["target"] == "radius-config"
      and "HFX_NAS_CREDENTIAL_KEY" in rs["radius-client-render"]["environment"]
      and "NAS_RADIUS_SECRET" in rs["radius-client-render"]["environment"]
      and rs["radius-client-render"]["restart"] == "no")
check("(unified) named volumes pgdata/redisdata",
      sorted(r["volumes"]) == ["pgdata", "redisdata"])
check("(unified) project name heedfx shared with core stack (mixed bring-up refused)",
      d.get("name") == "heedfx" and r.get("name") == "heedfx")

# ── C. cross-stack consistency (core definitions must not drift)
norm = lambda v: str(v).replace("../freeradius/etc", "RADDB").replace("./infra/freeradius/etc", "RADDB")
check("(cross) postgres definition identical in both stacks",
      svcs["postgres"]["environment"] == rs["postgres"]["environment"]
      and svcs["postgres"]["image"] == rs["postgres"]["image"]
      and svcs["postgres"]["healthcheck"] == rs["postgres"]["healthcheck"])
check("(cross) redis definition identical in both stacks",
      svcs["redis"]["image"] == rs["redis"]["image"]
      and svcs["redis"]["command"] == rs["redis"]["command"]
      and svcs["redis"]["healthcheck"] == rs["redis"]["healthcheck"])
check("(cross) app core env identical in both stacks",
      all(app_env[k] == renv[k] for k in core + providers + ["HFX_EXPOSE_OTP_IN_RESPONSE"]))
check("(cross) app healthcheck identical in both stacks",
      svcs["app"]["healthcheck"] == rs["app"]["healthcheck"])
check("(cross) freeradius mounts the same raddb tree + same image",
      svcs["freeradius"]["image"] == rs["freeradius"]["image"]
      and norm(svcs["freeradius"]["volumes"]) == norm(rs["freeradius"]["volumes"]))

# ── D. lab NAS compose
lab = yaml.safe_load((ROOT / "infra/freeradius/docker-compose.yml").read_text())["services"]["freeradius-lab"]
check("(lab) host networking + raddb mount intact",
      lab.get("network_mode") == "host" and "./etc:/etc/raddb" in lab["volumes"])
check("(lab) entrypoint pins the lab REST upstream (self-heals after bridge runs)",
      r'connect_uri = \"http://127.0.0.1:3000\"' in lab["entrypoint"][2]
      and lab["entrypoint"][2].rstrip().endswith("exec freeradius -X"))

# ── E. migration readiness + build-context hygiene
lock = (ROOT / "prisma/migrations/migration_lock.toml").read_text()
migs = sorted((ROOT / "prisma/migrations").glob("*/migration.sql"))
sql_all = "\n".join(m.read_text() for m in migs) if migs else ""
models = len(re.findall(r"^model ", (ROOT / "prisma/schema.postgres.prisma").read_text(), re.M))
check("(migrate) migration_lock.toml = postgresql", 'provider = "postgresql"' in lock)
check("(migrate) migration chain creates one table per model",
      len(migs) >= 1 and sql_all.count("CREATE TABLE") == models and models > 0,
      f"{len(migs)} file(s), {sql_all.count('CREATE TABLE')} tables vs {models} models")
norm_sql = re.sub(r"\s+", " ", sql_all)   # Prisma pads ADD COLUMN with 5 spaces
check("(migrate) four-eyes approval stamps present in the chain (§45 parity)",
      norm_sql.count('ADD COLUMN "approvedBy"') == 2
      and norm_sql.count('ADD COLUMN "approvedAt"') == 2
      and "SET DEFAULT 'PENDING_APPROVAL'" in norm_sql
      and norm_sql.count("\"createdBy\" TEXT NOT NULL DEFAULT 'system'") == 2,
      "Docker migrate deploy must produce the §45 approval schema, "
      "not the pre-approval shape (stale init migration)")
fresh = __import__("subprocess").run(
    ["bun", "scripts/dev/build-postgres-schema.ts", "--check"], cwd=ROOT, capture_output=True, text=True)
check("(migrate) schema.postgres.prisma fresh vs canonical", fresh.returncode == 0, fresh.stdout.strip() or fresh.stderr.strip())

dign = [l.strip() for l in (ROOT / ".dockerignore").read_text().splitlines()
        if l.strip() and not l.strip().startswith("#")]
check("(hygiene) .dockerignore keeps secrets/data/deps out of the build context",
      ".env" in dign and ".env.*" in dign and "node_modules" in dign and "db" in dign)
check("(hygiene) .dockerignore force-includes the Dockerfile (own build context)",
      "!infra/production/Dockerfile" in dign, "excluding it breaks `docker build` outright")

# ── F. app env reads vs compose coverage (both stacks; optional vars degrade)
src = ""
for p in (ROOT / "src").rglob("*.ts"):
    src += p.read_text()
used = set(re.findall(r"process\.env\.([A-Z_]+)", src))
missing_optional = {k for k in used
                    if k not in app_env and k not in {"HFX_REDIS_URL", "TERMII_SENDER_ID",
                                                      "FLUTTERWAVE_BASE_URL", "HFX_EXPOSE_OTP_IN_RESPONSE"}
                    and not k.startswith("NEXT_") and k not in {"NODE_ENV"}}
check("(env) every app process.env read is wired or a documented optional (core stack)",
      not missing_optional, f"unwired: {sorted(missing_optional) or 'none'}")
missing_unified = {k for k in used if k not in renv
                   and k not in {"HFX_REDIS_URL", "TERMII_SENDER_ID",
                                 "FLUTTERWAVE_BASE_URL", "HFX_EXPOSE_OTP_IN_RESPONSE"}
                   and not k.startswith("NEXT_") and k not in {"NODE_ENV"}}
check("(env) every app process.env read is wired or a documented optional (unified stack)",
      not missing_unified, f"unwired: {sorted(missing_unified) or 'none'}")

# ── G. LAN-only RADIUS host firewall assets
fw = (ROOT / "scripts/security/mwc-radius-firewall.sh").read_text()
installer = (ROOT / "scripts/security/install-radius-firewall.sh").read_text()
rollback = (ROOT / "scripts/security/remove-radius-firewall.sh").read_text()
check("(firewall) exact private NAS allowlist + Docker DNAT and host INPUT coverage",
      "MWC_RADIUS_NAS_IPV4S" in fw and "MWC-RADIUS-IN" in fw
      and "MWC-RADIUS-DOCKER" in fw and "--ctorigdstport" in fw
      and '"-I INPUT 1"'.replace('"', "") in fw
      and "-j RETURN" in fw and "-j ACCEPT" not in fw
      and "MWC-RADIUS-IN -p udp" in fw)
check("(firewall) IPv6 RADIUS ingress blocked",
      "MWC-RADIUS6-IN" in fw and "MWC-RADIUS6-DOCKER" in fw and "ip6tables" in fw)
check("(firewall) installer is explicit, preflighted, and reapplies after Docker restart",
      "APPLY-RADIUS-FIREWALL" in installer and "DOCKER-USER" in installer
      and "PartOf=docker.service" in installer and "enable --now mwc-radius-firewall.service" in installer)
check("(firewall) rollback removes only MWC-owned chains",
      all(name in rollback for name in ("MWC-RADIUS-IN", "MWC-RADIUS-DOCKER",
                                        "MWC-RADIUS6-IN", "MWC-RADIUS6-DOCKER")))
egress_fw = (ROOT / "scripts/security/nas-egress-firewall.sh").read_text()
check("(firewall) app private egress is dry-run by default and scoped to DOCKER-USER",
      'MODE="${1:---dry-run}"' in egress_fw and "MWC-NAS-EGRESS" in egress_fw
      and "ESTABLISHED,RELATED" in egress_fw and "DOCKER-USER" in egress_fw)
check("(firewall) RADIUS ingress and app egress are separate owned policies",
      "MWC-RADIUS-IN" in fw and "MWC-NAS-EGRESS" in egress_fw
      and "HFX_NAS_EGRESS_ALLOWLIST" in egress_fw)

print(f"\nCOMPOSE VALIDATION: {runs - len(fails)} PASS / {len(fails)} FAIL")
raise SystemExit(1 if fails else 0)
