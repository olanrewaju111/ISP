import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { createStaffLogoutHandler, createCustomerLogoutHandler } from "@/lib/logout-handlers";

describe("staff logout HTTP handler", () => {
  test("revokes the presented cookie before returning success and clears it securely", async () => {
    const events: string[] = [];
    const post = createStaffLogoutHandler({
      cookieName: "hfx_session",
      readToken: (req) => req.cookies.get("hfx_session")?.value,
      revoke: async (token) => { events.push(`revoked:${token}`); },
    });
    const response = await post(new NextRequest("http://localhost/api/auth/logout", {
      method: "POST",
      headers: {
        cookie: "hfx_session=staff-token",
        origin: "http://localhost",
        host: "localhost",
        "x-forwarded-host": "localhost",
        "x-forwarded-proto": "http",
      },
    }));
    expect(response.status).toBe(200);
    expect(events).toEqual(["revoked:staff-token"]);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("hfx_session=");
    expect(cookie.toLowerCase()).toContain("httponly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
    expect(cookie.toLowerCase()).toContain("max-age=0");
    expect(cookie.toLowerCase()).toContain("path=/");
    expect((await response.json()).data.loggedOut).toBe(true);
  });

  test("database failure returns HTTP 500 and does not clear the live cookie", async () => {
    const post = createStaffLogoutHandler({
      cookieName: "hfx_session",
      readToken: (req) => req.cookies.get("hfx_session")?.value,
      revoke: async () => { throw new Error("database unavailable"); },
    });
    const response = await post(new NextRequest("http://localhost/api/auth/logout", {
      method: "POST",
      headers: {
        cookie: "hfx_session=staff-token",
        origin: "http://localhost",
        host: "localhost",
        "x-forwarded-host": "localhost",
        "x-forwarded-proto": "http",
      },
    }));
    expect(response.status).toBe(500);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await response.json()).error.code).toBe("INTERNAL");
  });
});

describe("customer logout HTTP handler", () => {
  test("revokes both Bearer and cookie credentials before clearing the cookie", async () => {
    const events: string[] = [];
    const post = createCustomerLogoutHandler({
      cookieName: "hfx_customer_session",
      revokeCredential: async (credential) => { events.push(credential); },
    });
    const response = await post(new NextRequest("http://localhost/api/mobile/auth/logout", {
      method: "POST",
      headers: {
        authorization: "Bearer bearer-token",
        cookie: "hfx_customer_session=cookie-token",
        origin: "http://localhost",
      },
    }));
    expect(response.status).toBe(200);
    expect(events.sort()).toEqual(["bearer-token", "cookie-token"]);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("hfx_customer_session=");
    expect(cookie.toLowerCase()).toContain("httponly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
    expect(cookie.toLowerCase()).toContain("max-age=0");
    expect(cookie.toLowerCase()).toContain("path=/");
    expect((await response.json()).data.loggedOut).toBe(true);
  });

  test("a database failure returns HTTP 500, attempts all credentials and retains the cookie", async () => {
    const attempted: string[] = [];
    const post = createCustomerLogoutHandler({
      cookieName: "hfx_customer_session",
      revokeCredential: async (credential) => {
        attempted.push(credential);
        if (credential === "cookie-token") throw new Error("database unavailable");
      },
    });
    const response = await post(new NextRequest("http://localhost/api/mobile/auth/logout", {
      method: "POST",
      headers: {
        authorization: "Bearer bearer-token",
        cookie: "hfx_customer_session=cookie-token",
      },
    }));
    expect(response.status).toBe(500);
    expect(attempted.sort()).toEqual(["bearer-token", "cookie-token"]);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await response.json()).error.code).toBe("INTERNAL");
  });

  test("missing credentials still returns success and clears a stale browser cookie", async () => {
    const attempted: string[] = [];
    const post = createCustomerLogoutHandler({
      cookieName: "hfx_customer_session",
      revokeCredential: async (credential) => { attempted.push(credential); },
    });
    const response = await post(new NextRequest("http://localhost/api/mobile/auth/logout", {
      method: "POST",
    }));
    expect(response.status).toBe(200);
    expect(attempted).toEqual([]);
    expect(response.headers.get("set-cookie")).toContain("hfx_customer_session=");
  });
});
