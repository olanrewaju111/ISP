import { describe, expect, test } from "bun:test";
import { bearerTokenFromHeader, logoutCookieOptions, revokeBeforeLogout, revokeLogoutCredentials } from "@/lib/logout-policy";

describe("logout policy", () => {
  test("does not call the revoker when no credential is present", async () => {
    let calls = 0;
    await revokeBeforeLogout(undefined, async () => { calls += 1; });
    expect(calls).toBe(0);
  });

  test("awaits successful revocation before allowing logout to continue", async () => {
    const events: string[] = [];
    await revokeBeforeLogout("session-token", async (token) => {
      expect(token).toBe("session-token");
      await Promise.resolve();
      events.push("revoked");
    });
    events.push("response");
    expect(events).toEqual(["revoked", "response"]);
  });

  test("propagates revocation failures instead of allowing a false logout success", async () => {
    const failure = new Error("database unavailable");
    await expect(revokeBeforeLogout("session-token", async () => {
      throw failure;
    })).rejects.toBe(failure);
  });

  test("revokes both distinct Bearer and cookie credentials before logout completes", async () => {
    const revoked: string[] = [];
    await revokeLogoutCredentials(["bearer-token", "cookie-token"], async (token) => {
      revoked.push(token);
    });
    expect(revoked).toEqual(["bearer-token", "cookie-token"]);
  });

  test("deduplicates credentials and ignores empty values", async () => {
    const revoked: string[] = [];
    await revokeLogoutCredentials(["same-token", " same-token ", undefined, ""], async (token) => {
      revoked.push(token);
    });
    expect(revoked).toEqual(["same-token"]);
  });

  test("propagates a failure while revoking any presented credential", async () => {
    const failure = new Error("database unavailable");
    const attempted: string[] = [];
    await expect(revokeLogoutCredentials(["first", "second"], async (token) => {
      attempted.push(token);
      if (token === "second") throw failure;
    })).rejects.toBe(failure);
    expect(attempted).toEqual(["first", "second"]);
  });

  test("parses Bearer credentials case-insensitively and rejects empty or malformed values", () => {
    expect(bearerTokenFromHeader("Bearer abc123")).toBe("abc123");
    expect(bearerTokenFromHeader("bearer abc123")).toBe("abc123");
    expect(bearerTokenFromHeader("BEARER abc123")).toBe("abc123");
    expect(bearerTokenFromHeader("Bearer   abc123  ")).toBe("abc123");
    expect(bearerTokenFromHeader("Bearer ")).toBeUndefined();
    expect(bearerTokenFromHeader("Basic abc123")).toBeUndefined();
    expect(bearerTokenFromHeader(null)).toBeUndefined();
  });

  test("clears the cookie with the authentication security attributes", () => {
    const options = logoutCookieOptions();
    expect(options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });
    expect(typeof options.secure).toBe("boolean");
    if (process.env.NODE_ENV === "production" || process.env.AUTH_COOKIE_SECURE === "true") {
      expect(options.secure).toBe(true);
    }
  });
});
