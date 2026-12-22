/**
 * A handler's 5xx, shared caches and a payer who leaves, for the Next adapter.
 */
import { describe, it, expect, vi } from "vitest";
import {
  HEADER_PAYMENT_REQUIRED_V2,
  HEADER_PAYMENT_RESPONSE_V2,
  HEADER_PAYMENT_SIGNATURE_V2,
  createInMemoryRedeemedStore,
  decodeBase64Json,
  encodeBase64Json,
  type PaymentRequirements,
} from "@ftptech/x402-canton-core";
import { withCantonPayment } from "./index.js";

const URL_ = "https://app.example.com/api/data";
const PAYER = "agent::1220abc";

function requirements(): PaymentRequirements {
  return {
    scheme: "exact",
    network: "canton:devnet",
    amount: "1000000000",
    asset: "canton-coin",
    payTo: "merchant::1220m",
    maxTimeoutSeconds: 60,
    extra: {
      assetTransferMethod: "transfer-factory",
      feePayer: "ftp_facilitator::1220fff",
      synchronizerId: "global-domain::1220xyz",
      instrumentId: { admin: "ftp_facilitator::1220fff", id: "CC" },
      executeBeforeSeconds: 120,
    },
  };
}

const signature = encodeBase64Json({
  x402Version: 2,
  accepted: requirements(),
  payload: { assetTransferMethod: "transfer-factory" },
});

let seq = 0;

function facilitator(id: string, onSettle: () => void = () => {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/verify")) return Response.json({ isValid: true, payer: PAYER });
    onSettle();
    return Response.json({ success: true, transaction: id, payer: PAYER, network: "canton:devnet" });
  });
}

const paid = (init: RequestInit = {}) =>
  new Request(URL_, { ...init, headers: { [HEADER_PAYMENT_SIGNATURE_V2]: signature } });

describe("withCantonPayment, money-safety", () => {
  it("a 5xx the handler returns gives the payment back, so the same payment is served on retry", async () => {
    let calls = 0;
    const fetch = facilitator(`upd-next-5xx-${++seq}`);
    const handler = withCantonPayment(
      async () => {
        calls++;
        return calls === 1 ? Response.json({ error: "upstream down" }, { status: 502 }) : Response.json({ data: "premium-payload" });
      },
      { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: fetch as never, redeemed: createInMemoryRedeemedStore() }
    );
    expect((await handler(paid())).status).toBe(502);
    expect((await handler(paid())).status).toBe(200);
    expect(calls).toBe(2);
  });

  const failures: [string, () => Promise<Response>, (number | string)[]][] = [
    ["answers 502", async () => Response.json({ error: "upstream down" }, { status: 502 }), [502, 502, 402, 402, 402]],
    [
      "throws",
      async () => {
        throw new Error("database down");
      },
      ["threw", "threw", "threw", 402, 402],
    ],
  ];
  it.each(failures)("a handler that %s on every try gets the payment back twice: three runs at most", async (_l, fail, expected) => {
    let calls = 0;
    const fetch = facilitator(`upd-next-5xx-again-${++seq}`);
    const handler = withCantonPayment(
      async () => {
        calls++;
        return fail();
      },
      { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: fetch as never, redeemed: createInMemoryRedeemedStore() }
    );
    const statuses: (number | string)[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(await Promise.resolve(handler(paid())).then((r) => r.status, () => "threw"));
    }
    expect(statuses).toEqual(expected);
    expect(calls).toBe(3);
  });

  it("instances that share one redeemed store share the three runs", async () => {
    const redeemed = createInMemoryRedeemedStore();
    const fetch = facilitator(`upd-next-shared-${++seq}`);
    let calls = 0;
    const handlers = [];
    for (let i = 0; i < 3; i++) {
      vi.resetModules();
      const { withCantonPayment: fresh } = await import("./index.js");
      handlers.push(
        fresh(
          async () => {
            calls++;
            return Response.json({ error: "upstream" }, { status: 502 });
          },
          { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: fetch as never, redeemed }
        )
      );
    }
    const statuses: number[] = [];
    for (const h of [...handlers, ...handlers]) statuses.push((await h(paid())).status);
    expect(statuses).toEqual([502, 502, 402, 402, 402, 402]);
    expect(calls).toBe(3);
  });

  it("a 5xx on the last run is the final answer: the content was not delivered", async () => {
    const id = `upd-next-last-${++seq}`;
    const handler = withCantonPayment(async () => Response.json({ error: "upstream" }, { status: 502 }), {
      accepts: [requirements()],
      facilitatorUrl: "http://fac.test",
      fetch: facilitator(id) as never,
      redeemed: createInMemoryRedeemedStore(),
    });
    await handler(paid());
    await handler(paid());
    const last = await handler(paid());
    expect(last.status).toBe(402);
    expect(await last.json()).toEqual({
      error: "payment_already_redeemed",
      message: "the content was not delivered, and this payment cannot be served again: do NOT pay again",
    });
    expect(last.headers.get(HEADER_PAYMENT_REQUIRED_V2)).toBeNull();
    expect(last.headers.get("retry-after")).toBeNull();
    const receipt = decodeBase64Json<{ success?: boolean; errorReason?: string; transaction?: string }>(
      last.headers.get(HEADER_PAYMENT_RESPONSE_V2) as string
    );
    expect(receipt).toMatchObject({ success: false, errorReason: "payment_already_redeemed", transaction: id });
  });

  it("a 429 after settlement is a 503 to retry the same payment, and spends no run", async () => {
    const id = `upd-next-429-${++seq}`;
    const answers = [429, 429, 429, 429, 502, 502, 502, 200];
    let calls = 0;
    const handler = withCantonPayment(
      async () => Response.json({ error: "slow down" }, { status: answers[calls++], headers: { "X-Leak": "1" } }),
      { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: facilitator(id) as never, redeemed: createInMemoryRedeemedStore() }
    );
    const responses: Response[] = [];
    for (let i = 0; i < answers.length; i++) responses.push(await handler(paid()));
    expect(responses.map((r) => r.status)).toEqual([503, 503, 503, 503, 502, 502, 402, 402]);
    const limited = responses[0] as Response;
    expect(await limited.json()).toEqual({ error: "the merchant is rate limiting: do NOT pay again; retry the same payment" });
    expect(limited.headers.get("retry-after")).toBe("3");
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(limited.headers.get("x-leak")).toBeNull();
    const receipt = decodeBase64Json<{ success?: boolean; errorReason?: string; transaction?: string }>(
      limited.headers.get(HEADER_PAYMENT_RESPONSE_V2) as string
    );
    expect(receipt).toMatchObject({ success: false, errorReason: "settlement_pending", transaction: id });
    expect(calls).toBe(7);
  });

  it("the answer after the last run carries the updateId and no offer", async () => {
    const id = `upd-next-final-${++seq}`;
    const handler = withCantonPayment(async () => Response.json({ data: "premium-payload" }), {
      accepts: [requirements()],
      facilitatorUrl: "http://fac.test",
      fetch: facilitator(id) as never,
      redeemed: createInMemoryRedeemedStore(),
    });
    expect((await handler(paid())).status).toBe(200);
    const replay = await handler(paid());
    expect(replay.status).toBe(402);
    expect(await replay.json()).toEqual({ error: "payment_already_redeemed", message: "this payment cannot be served again" });
    expect(replay.headers.get(HEADER_PAYMENT_REQUIRED_V2)).toBeNull();
    expect(replay.headers.get("retry-after")).toBeNull();
    expect(replay.headers.get("cache-control")).toBe("no-store");
    const receipt = decodeBase64Json<{ success?: boolean; errorReason?: string; transaction?: string }>(
      replay.headers.get(HEADER_PAYMENT_RESPONSE_V2) as string
    );
    expect(receipt).toMatchObject({ success: false, errorReason: "payment_already_redeemed", transaction: id });
  });

  it("the 402 is no-store and the paid response is private, merged with the handler's own", async () => {
    const fetch = facilitator(`upd-next-cache-${++seq}`);
    const handler = withCantonPayment(
      async () => new Response("premium-payload", { headers: { "Cache-Control": "public, max-age=60" } }),
      { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: fetch as never, redeemed: createInMemoryRedeemedStore() }
    );
    const required = await handler(new Request(URL_));
    expect(required.status).toBe(402);
    expect(required.headers.get("cache-control")).toBe("no-store");
    const res = await handler(paid());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60, private");
  });

  it("a payer who left before /settle is not charged, and one who left during it is served on retry", async () => {
    const before = new AbortController();
    before.abort();
    const fetch1 = facilitator(`upd-next-gone1-${++seq}`);
    let ran = 0;
    const handler1 = withCantonPayment(
      async () => {
        ran++;
        return Response.json({ data: "premium-payload" });
      },
      { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: fetch1 as never, redeemed: createInMemoryRedeemedStore() }
    );
    await handler1(paid({ signal: before.signal }));
    expect(fetch1.mock.calls.map((c) => String(c[0]))).toEqual(["http://fac.test/verify"]);
    expect(ran).toBe(0);

    const during = new AbortController();
    const fetch2 = facilitator(`upd-next-gone2-${++seq}`, () => during.abort());
    const handler2 = withCantonPayment(
      async () => {
        ran++;
        return Response.json({ data: "premium-payload" });
      },
      { accepts: [requirements()], facilitatorUrl: "http://fac.test", fetch: fetch2 as never, redeemed: createInMemoryRedeemedStore() }
    );
    await handler2(paid({ signal: during.signal }));
    expect(ran).toBe(0);
    expect((await handler2(paid())).status).toBe(200);
    expect(ran).toBe(1);
  });
});
