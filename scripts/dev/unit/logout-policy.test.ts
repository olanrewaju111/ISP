import { describe, expect, test } from "bun:test";
import { logoutCookieOptions, revokeBeforeLogout } from "@/lib/logout-policy";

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
