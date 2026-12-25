/**
 * The facilitator's scheme answers for the Next adapter: a repeat refused with
 * its updateId is the payment's ticket, and `settlement_pending` is retried.
 */
import { describe, it, expect, vi } from "vitest";
import {
  HEADER_PAYMENT_REQUIRED_V2,
  HEADER_PAYMENT_SIGNATURE_V2,
  createInMemoryRedeemedStore,
  encodeBase64Json,
  type PaymentRequirements,
} from "@ftptech/x402-canton-core";
import { withCantonPayment } from "./index.js";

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
const signature = encodeBase64Json({ x402Version: 2, accepted: requirements(), payload: { assetTransferMethod: "transfer-factory" } });
const paid = () => new Request("https://app.example.com/api/data", { headers: { [HEADER_PAYMENT_SIGNATURE_V2]: signature } });

/** A /settle body, or [status, body], or an error to throw; the last one
 *  repeats. /verify is valid `validFor` times, then refuses with `reason`: the
 *  deadline has passed. */
type Answer = Record<string, unknown> | [number, Record<string, unknown>] | Error;
function facilitator(answers: Answer[], validFor = Infinity, reason = "expired") {
  let i = 0;
  let verifies = 0;
  return vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/verify")) {
      return Response.json(verifies++ < validFor ? { isValid: true, payer: PAYER } : { isValid: false, invalidReason: reason });
    }
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return Array.isArray(a) ? Response.json(a[1], { status: a[0] }) : Response.json(a);
  });
}
const unknown: Answer = [503, { error: "settle_outcome_unknown" }];
const already = (id: string) => ({
  success: false,
  errorReason: "invalid_exact_canton_payment_already_settled",
  transaction: id,
  network: "canton:devnet",
  payer: PAYER,
});
const PENDING = { success: false, errorReason: "settlement_pending", transaction: "ab".repeat(32), network: "canton:devnet" };
const settles = (f: ReturnType<typeof facilitator>) => f.mock.calls.filter((c) => String(c[0]).endsWith("/settle")).length;
const offers = (r: Response) => r.headers.has(HEADER_PAYMENT_REQUIRED_V2);
const handler = (
  fetch: ReturnType<typeof facilitator>,
  run: () => Promise<Response> = async () => Response.json({ data: "premium-payload" })
) =>
  withCantonPayment(run, {
    accepts: [requirements()],
    facilitatorUrl: "http://fac.test",
    fetch: fetch as never,
    redeemed: createInMemoryRedeemedStore(),
  });

describe("withCantonPayment, settle answers", () => {
  it("a refusal naming the settled updateId is served once, then refused", async () => {
    const h = handler(facilitator([{ success: false, errorReason: "invalid_exact_canton_payment_already_settled", transaction: "upd-next-already", network: "canton:devnet" }]));
    expect((await h(paid())).status).toBe(200);
    expect((await h(paid())).status).toBe(402);
  });

  it.each([
    ["a 503 with the pending body", [503, PENDING] as Answer],
    ["a 200 pending answer", PENDING as Answer],
  ])("%s is retried until it settles", { timeout: 15_000 }, async (_l, pending) => {
    const fetch = facilitator([pending, { success: true, transaction: `upd-next-pending-${String(_l).length}`, payer: PAYER, network: "canton:devnet" }]);
    expect((await handler(fetch)(paid())).status).toBe(200);
    expect(settles(fetch)).toBe(2);
  });

  it("still pending after the retries is 502 do NOT pay again", { timeout: 15_000 }, async () => {
    const fetch = facilitator([[503, PENDING]]);
    const res = await handler(fetch)(paid());
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/do NOT pay again/);
    expect(settles(fetch)).toBe(4);
  });

  it("a 503 that is not the pending answer is 502 at once, not retried", async () => {
    const fetch = facilitator([[503, { error: "settle_outcome_unknown" }]]);
    const res = await handler(fetch)(paid());
    expect(res.status).toBe(502);
    expect(settles(fetch)).toBe(1);
  });

  it("past its deadline, a payment whose outcome was unknown is served, then offered again", async () => {
    const h = handler(facilitator([unknown, already("upd-next-late")], 1));
    expect((await h(paid())).status).toBe(502);
    expect((await h(paid())).status).toBe(200);
    expect(offers(await h(paid()))).toBe(true);
  });

  it.each(["throws", "answers 5xx"])("past its deadline, a payment whose handler %s is served, on its three runs", async (how) => {
    const id = `upd-next-late-${how.length}`;
    let runs = 0;
    const h = handler(facilitator([{ ...already(id), success: true }, already(id)], 1), async () => {
      runs++;
      if (how === "throws") throw new Error("upstream down");
      return Response.json({ error: "upstream down" }, { status: 502 });
    });
    for (let i = 0; i < 3; i++) await h(paid()).catch(() => undefined);
    const spent = await h(paid());
    expect(spent.status).toBe(402);
    expect(offers(spent)).toBe(false);
    expect(runs).toBe(3);
  });

  it("past its deadline, a payment never sent to /settle, or refused by it, gets the offer", async () => {
    const late = facilitator([], 0);
    expect(offers(await handler(late)(paid()))).toBe(true);
    expect(settles(late)).toBe(0);
    const dead = facilitator([unknown, { success: false, errorReason: "invalid_exact_canton_execute_failed" }], 1);
    const h = handler(dead);
    expect((await h(paid())).status).toBe(502);
    expect(offers(await h(paid()))).toBe(false);
    expect(offers(await h(paid()))).toBe(true);
    expect(settles(dead)).toBe(2);
  });

  it("a payment /verify calls settled gets no offer, unless this process still owes it", async () => {
    const settled = "invalid_exact_canton_payment_already_settled";
    const elsewhere = facilitator([], 0, settled);
    const refusal = await handler(elsewhere)(paid());
    expect(refusal.status).toBe(402);
    expect(offers(refusal)).toBe(false);
    expect(await refusal.json()).toEqual({ error: settled });
    expect(settles(elsewhere)).toBe(0);
    const here = handler(facilitator([unknown, already("upd-next-owed")], 1, settled));
    expect((await here(paid())).status).toBe(502);
    expect((await here(paid())).status).toBe(200);
  });

  it("'settled nothing' is said only when no /settle of this process got through", { timeout: 15_000 }, async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
    const error = async (r: Response) => ((await r.json()) as { error: string }).error;
    const down = handler(facilitator([refused]));
    expect(await error(await down(paid()))).toMatch(/settled nothing/);
    expect(await error(await down(paid()))).toMatch(/settled nothing/);
    const restarted = handler(facilitator([[503, PENDING], refused]));
    expect(await error(await restarted(paid()))).toMatch(/do NOT pay again/);
    expect(await error(await restarted(paid()))).toMatch(/do NOT pay again/);
  });
});
