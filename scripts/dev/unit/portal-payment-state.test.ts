import { describe, expect, test } from "bun:test";
import { persistPortalInitiationResult } from "../../../src/lib/hotspot-purchase";

function fakePaymentClient(initialStatus: string) {
  let status = initialStatus;
  let updateCalls = 0;
  return {
    client: {
      updateMany: async ({ where, data }: any) => {
        updateCalls++;
        if (status !== where.status) return { count: 0 };
        status = data.status;
        return { count: 1 };
      },
      findUnique: async () => ({ status }),
    } as any,
    getStatus: () => status,
    getUpdateCalls: () => updateCalls,
  };
}

describe("portal provider initiation settlement race", () => {
  test("moves INITIATED to PENDING when no webhook has won", async () => {
    const fake = fakePaymentClient("INITIATED");
    const status = await persistPortalInitiationResult("pay-1", {
      providerRef: "provider-1",
      checkoutUrl: "https://checkout.example",
    }, fake.client);
    expect(status).toBe("PENDING");
    expect(fake.getStatus()).toBe("PENDING");
    expect(fake.getUpdateCalls()).toBe(1);
  });

  test("preserves SUCCESSFUL when a webhook settles before initiate returns", async () => {
    const fake = fakePaymentClient("SUCCESSFUL");
    const status = await persistPortalInitiationResult("pay-2", {
      providerRef: "provider-2",
      checkoutUrl: "https://checkout.example",
    }, fake.client);
    expect(status).toBe("SUCCESSFUL");
    expect(fake.getStatus()).toBe("SUCCESSFUL");
    expect(fake.getUpdateCalls()).toBe(1);
  });

  test("does not overwrite FAILED or EXPIRED terminal outcomes", async () => {
    for (const terminal of ["FAILED", "EXPIRED", "REVERSED"]) {
      const fake = fakePaymentClient(terminal);
      const status = await persistPortalInitiationResult("pay-terminal", {}, fake.client);
      expect(status).toBe(terminal);
      expect(fake.getStatus()).toBe(terminal);
    }
  });

  test("rejects an unexpected intermediate state instead of overwriting it", async () => {
    const fake = fakePaymentClient("PROCESSING");
    await expect(persistPortalInitiationResult("pay-3", {}, fake.client))
      .rejects.toMatchObject({ code: "PAYMENT_STATE_CONFLICT" });
    expect(fake.getStatus()).toBe("PROCESSING");
  });
});
