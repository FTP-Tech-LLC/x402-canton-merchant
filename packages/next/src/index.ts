/**
 * withCantonPayment — Next.js App Router Route-Handler wrapper that
 * gates a route behind Canton x402 payment via a facilitator.
 *
 * Usage:
 *
 *   // app/api/data/route.ts
 *   import { withCantonPayment } from "@ftptech/x402-canton-next";
 *
 *   export const GET = withCantonPayment(
 *     async (_req) => Response.json({ data: "premium" }),
 *     {
 *       accepts: [paymentRequirements],
 *       facilitatorUrl: process.env.FACILITATOR_URL!,
 *       description: "Premium market data",
 *       mimeType: "application/json",
 *     }
 *   );
 *
 * Per-request flow (same semantics as @ftptech/x402-canton-express, just
 * adapted to Next.js's Web-Fetch handler signature):
 *
 *   1. Missing PAYMENT-SIGNATURE → 402 + PAYMENT-REQUIRED header.
 *   2. PAYMENT-SIGNATURE present → POST {facilitatorUrl}/verify.
 *      isValid: false → 402 + invalidReason in PAYMENT-REQUIRED.
 *   3. isValid: true → POST {facilitatorUrl}/settle.
 *      success: false → 402 + errorReason.
 *   4. success: true → call the wrapped handler. Clone its response
 *      and attach PAYMENT-RESPONSE with the settlement metadata.
 *
 * Settled pre-handler — same trade-off as the Express middleware:
 * payment lands before the resource is delivered. That is
 * merchant-friendly, and the cost falls on the PAYER, not the
 * merchant: if the handler crashes after a successful settle, the
 * money is already on-ledger and the resource never arrived. (An
 * earlier version of this sentence said the losses were the
 * merchant's, which is backwards — the merchant has the money.)
 * This wrapper therefore gives the redemption ticket back on a
 * handler throw, so the payer can retry the SAME payment; see the
 * handler call below.
 *
 * No dependency on `next`. Uses plain `Request`/`Response`/`Headers`
 * from the Web Fetch API — Next.js's `NextRequest` extends `Request`
 * so this wrapper composes cleanly without a framework version pin.
 */

import { createHash } from "node:crypto";
import {
  HEADER_PAYMENT_REQUIRED_V2,
  HEADER_PAYMENT_SIGNATURE_V2,
  HEADER_PAYMENT_RESPONSE_V2,
  encodeBase64Json,
  decodeBase64Json,
  selectServerRequirements,
  assertAssetInstrumentConsistency,
  createInMemoryRedeemedStore,
  type RedeemedStore,
  type PaymentRequirements,
  type X402ResourceInfo,
  connectionNeverEstablished,
} from "@ftptech/x402-canton-core";

export interface WithCantonPaymentConfig {
  /** Entries advertised in 402.accepts[]. */
  accepts: PaymentRequirements[];
  /** Base URL of the Canton x402 facilitator (no trailing slash). */
  facilitatorUrl: string;
  /** Description echoed in PAYMENT-REQUIRED.resource.description. */
  description?: string;
  /** Content-Type the protected handler returns. */
  mimeType?: string;
  /** Injectable fetch — defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /**
   * One payment, one delivery. A settle updateId may be redeemed ONCE; a replay
   * is answered 402 rather than served again. Defaults to an in-process store —
   * pass a SHARED implementation when running more than one instance, or each
   * instance will serve the same replay once. Explicit `null` restores the old
   * unlimited-redemption behaviour.
   */
  redeemed?: RedeemedStore | null;
}

export type CantonPaymentHandler<TCtx = unknown> = (
  request: Request,
  context?: TCtx
) => Promise<Response> | Response;

interface PaymentPayloadEnvelope {
  x402Version: number;
  scheme: string;
  accepted: PaymentRequirements;
  resource: X402ResourceInfo;
  payload: unknown;
  extensions?: Record<string, unknown>;
}

/**
 * ONE default store for the whole process, not one per wrapper.
 *
 * App Router applies withCantonPayment once per route file, and the default
 * store used to be built inside the call — so each route remembered its own
 * redemptions. A settled payment was therefore redeemable once PER ROUTE: pay
 * for /api/a, then replay the identical PAYMENT-SIGNATURE header at /api/b and
 * /api/c, and every equally-priced route unlocked for that one payment. The
 * ticket has to be global, because the thing it identifies — a settle
 * updateId — is global.
 *
 * A merchant on several instances still needs a SHARED store (Redis, a table)
 * and can pass one; this only fixes the single-process default, which used to
 * be wrong even there.
 */
let processRedeemed: RedeemedStore | undefined;

/** Waits before each retry of a `settlement_pending` settle: about 7 s in all. */
const PENDING_RETRY_MS = [1000, 2000, 4000];

/** The facilitator's refusal of a payment that settled before. */
const ALREADY_SETTLED = "invalid_exact_canton_payment_already_settled";

/** For a payment that may have settled. */
const UNCONFIRMED =
  "facilitator could not confirm the payment — do NOT pay again; " +
  "retry the same payment or check the merchant's receipt";

/**
 * Payments sent to /settle and neither refused nor served since, by a hash of
 * their header: the newest 10,000, each for an hour.
 */
function owedPayments() {
  const since = new Map<string, number>();
  return {
    has(key: string): boolean {
      const at = since.get(key);
      return at !== undefined && Date.now() - at < 60 * 60_000;
    },
    add(key: string): void {
      since.delete(key);
      since.set(key, Date.now());
      if (since.size > 10_000) since.delete(since.keys().next().value!);
    },
    delete(key: string): void {
      since.delete(key);
    },
  };
}

/** The body of a 503 /settle when it is the scheme's `settlement_pending`
 *  answer, else null (a proxy error page, or a facilitator that cannot tell). */
async function pendingBody(r: Response): Promise<Record<string, unknown> | null> {
  const body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  return body !== null &&
    typeof body === "object" &&
    body.success === false &&
    body.errorReason === "settlement_pending"
    ? body
    : null;
}

export function withCantonPayment<TCtx = unknown>(
  handler: CantonPaymentHandler<TCtx>,
  config: WithCantonPaymentConfig
): CantonPaymentHandler<TCtx> {
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const facilitatorUrl = config.facilitatorUrl.replace(/\/$/, "");
  const redeemed =
    config.redeemed === null
      ? null
      : (config.redeemed ??
        (processRedeemed ??= createInMemoryRedeemedStore()));
  const owed = owedPayments();

  // Config-time guard (audit L1): asset must agree with extra.instrumentId on
  // every advertised entry (the facilitator validates instrumentId and ignores
  // asset on the CIP-56 path). Fail fast at setup.
  for (const r of config.accepts) assertAssetInstrumentConsistency(r);

  return async function withCantonPaymentHandler(request, context) {
    const sigHeader = request.headers.get(HEADER_PAYMENT_SIGNATURE_V2);
    if (!sigHeader) {
      return paymentRequired(request, config);
    }

    let decoded: unknown;
    try {
      decoded = decodeBase64Json<unknown>(sigHeader);
    } catch {
      decoded = undefined;
    }
    // Valid JSON may still be null, an array or a primitive; only an object
    // is an envelope. Reading `.accepted` of null threw.
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
      return jsonError(400, "malformed PAYMENT-SIGNATURE header");
    }
    const envelope = decoded as PaymentPayloadEnvelope;

    // SECURITY (SEC-1): never trust the client-supplied `accepted` block as
    // the payment requirements — pin to this route's configured accepts[].
    // Forwarding the client's claim would let an attacker pay `amount: "1"`
    // (or redirect `payTo`) and still unlock the resource. No match → 402,
    // and never call the facilitator with the client's numbers.
    const requirements = selectServerRequirements(
      config.accepts,
      (envelope as { accepted?: unknown }).accepted
    );
    if (!requirements) {
      return paymentRequired(
        request,
        config,
        "payment requirements do not match this resource's price"
      );
    }

    const paymentKey = createHash("sha256").update(sigHeader).digest("base64");
    const wasOwed = owed.has(paymentKey);

    // /verify
    let verifyJson: { isValid?: boolean; invalidReason?: string };
    try {
      const r = await fetchImpl(`${facilitatorUrl}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          x402Version: 2,
          paymentPayload: envelope,
          paymentRequirements: requirements,
        }),
      });
      // See the express middleware: a non-2xx /verify is the facilitator
      // failing to judge, not a refused payment, and answering 402 makes the
      // paying client mint a brand-new signed transfer.
      if (!r.ok) {
        return jsonError(
          502,
          wasOwed
            ? UNCONFIRMED
            : "facilitator could not verify the payment — retry the SAME " +
                "payment; this request settled nothing"
        );
      }
      verifyJson = (await r.json()) as typeof verifyJson;
    } catch {
      return jsonError(502, "facilitator unreachable on /verify");
    }

    // An owed payment past its deadline is "expired" here whatever became of
    // it: /settle knows (see the express middleware).
    if (!verifyJson.isValid && !wasOwed) {
      // Settled by a request this process knows nothing of: no offer either.
      if (verifyJson.invalidReason === ALREADY_SETTLED) return jsonError(402, ALREADY_SETTLED);
      return paymentRequired(request, config, verifyJson.invalidReason);
    }
    // The payer left during /verify: settle nothing (see the express middleware).
    if (request.signal?.aborted) return jsonError(499, "client closed the request; nothing was settled");

    // /settle (pre-handler)
    let settleJson: {
      success?: boolean;
      errorReason?: string;
      /** Settle updateId — the redemption ticket, see RedeemedStore. */
      transaction?: string;
    } & Record<
      string,
      unknown
    > = {};
    // A pending settle is retried with the same payment; see the express
    // middleware.
    owed.add(paymentKey);
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetchImpl(`${facilitatorUrl}/settle`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            x402Version: 2,
            paymentPayload: envelope,
            paymentRequirements: requirements,
          }),
        });
        // STATUS FIRST, BODY SECOND — see the express middleware for why: this
        // check used to sit after `r.json()`, so a non-2xx with a non-JSON body
        // (the bodyless 502/504 the shipped reverse proxy returns on an upstream
        // read timeout) threw past the guard into the catch.
        //
        // A non-2xx /settle means the facilitator could not determine whether the
        // submission committed. Answering 402 makes the paying client mint a
        // SECOND real payment, so answer a transport error and let the caller
        // retry the SAME envelope.
        // The scheme's pending answer travels as a 503 with its body (see the
        // express middleware) and is retried below like a 200 one.
        if (!r.ok) {
          const pending = r.status === 503 ? await pendingBody(r) : null;
          if (!pending) return jsonError(502, UNCONFIRMED);
          settleJson = pending as typeof settleJson;
        } else {
          settleJson = (await r.json()) as typeof settleJson;
        }
      } catch (err) {
        // See the express middleware: a connection that was never established
        // PROVES the request never left this server, so nothing was settled and a
        // retry is free. Everything else happened with a socket open and the
        // request possibly delivered — that one stays ambiguous, and so does a
        // payment an earlier /settle call received.
        if (!wasOwed && attempt === 0 && connectionNeverEstablished(err)) {
          owed.delete(paymentKey);
          return jsonError(
            502,
            "facilitator unreachable on /settle — the request never left this " +
              "server and settled nothing; retry the same payment"
          );
        }
        return jsonError(502, UNCONFIRMED);
      }
      if (settleJson.errorReason === "settlement_pending" && attempt < PENDING_RETRY_MS.length) {
        await new Promise((r) => setTimeout(r, PENDING_RETRY_MS[attempt]));
        if (request.signal?.aborted) return jsonError(499, "client closed the request");
        continue;
      }
      break;
    }
    if (settleJson.errorReason === "settlement_pending") {
      return jsonError(
        502,
        "the payment is pending on the ledger — do NOT pay again; retry the same payment shortly"
      );
    }
    // A repeat of a settled payment, refused with its updateId by a facilitator
    // that follows the scheme: the updateId is the ticket the claim below
    // decides on (see the express middleware). Without a store, a refusal.
    if (
      settleJson.success !== true &&
      settleJson.errorReason === ALREADY_SETTLED &&
      typeof settleJson.transaction === "string" &&
      settleJson.transaction.length > 0 &&
      redeemed !== null
    ) {
      const { transaction, network, payer } = settleJson;
      settleJson = {
        success: true,
        transaction,
        ...(network !== undefined ? { network } : {}),
        ...(payer !== undefined ? { payer } : {}),
      };
    }

    // Positive confirmation only (SEC-1 / M1): a missing or non-`true`
    // `success` must NOT fall through to running the handler.
    if (settleJson.success !== true) {
      if (settleJson.errorReason) owed.delete(paymentKey);
      return jsonError(402, settleJson.errorReason ?? "settle failed");
    }
    // Settled, but the payer left: claim nothing and run nothing, so a retry of
    // the same payment is still served.
    if (request.signal?.aborted) return jsonError(499, "client closed the request");

    // ONE PAYMENT, ONE DELIVERY. The facilitator returns the SAME updateId for
    // every replay of the same signed bytes, so claiming it here is what
    // separates "this payment bought this response" from "this payment buys
    // responses until executeBefore passes".
    // A SETTLE WE CANNOT IDENTIFY IS NOT ONE WE CAN DELIVER AGAINST.
    //
    // The ticket is the settle updateId, and `?? ""` used to turn a missing one
    // into the SHARED key "". The first such payment claimed "", and every
    // later payment from anyone was then refused `payment_already_redeemed`
    // after settling on-ledger: paid, undelivered, and told to pay again,
    // permanently.
    //
    // This is not a hypothetical about our own facilitator. `facilitatorUrl` is
    // merchant-configured and x402's whole model is that the SERVER picks the
    // facilitator, so a published middleware may not assume the remote fills a
    // field. It cannot dedup what it cannot name, and the honest answer is to
    // say the response was non-conforming rather than open a replay window or
    // burn a key everyone shares.
    if (redeemed !== null) {
      const ticket = settleJson.transaction;
      if (typeof ticket !== "string" || ticket.length === 0) {
        return jsonError(
          502,
          "facilitator reported success without a transaction id — the " +
            "payment cannot be identified, so this route will not deliver " +
            "against it; the payment may have settled, do NOT pay again"
        );
      }
      const first = await redeemed.claim(ticket);
      if (!first) {
        return redeemedResponse(ticket, requirements.network);
      }
      // The payer left while the ticket was being claimed: give it back and
      // run nothing, as before the claim.
      if (request.signal?.aborted) {
        try {
          await redeemed.release?.(ticket);
        } catch {
          /* nothing was delivered either way */
        }
        return jsonError(499, "client closed the request");
      }
    }

    // Run the handler and clone its response to attach the
    // PAYMENT-RESPONSE header without consuming the body stream.
    //
    // A THROW HERE MEANS NOTHING WAS DELIVERED, so the ticket claimed a moment
    // ago must go back. Otherwise the payer — who has already paid on-ledger —
    // gets a 500 and is then refused `payment_already_redeemed` on every retry
    // of that same payment: paid, unserved, and permanently unservable.
    //
    // Safe precisely because this wrapper AWAITS a Response object: a throw
    // means the handler returned nothing and the client has been sent nothing.
    // The Express sibling cannot do this — it hands off via `next()` and never
    // awaits, so a route there may throw after writing bytes to `res`.
    //
    // The error is re-thrown unchanged. Swallowing it would turn a merchant
    // bug into a silent success, and Next's own error handling is the right
    // place for it.
    //
    // A give-back spends one of the payment's two extra runs, kept as markers in
    // the redeemed store (see the express middleware); a 429 from the
    // merchant's limiter spends nothing. It reports whether no run was left.
    const release = async (spend: boolean): Promise<boolean> => {
      if (!redeemed?.release) return false;
      const ticket = settleJson.transaction as string;
      // A store that fails to release must not replace the merchant's real
      // error with its own; the payer is no worse off than before this fix.
      try {
        if (spend && !(await spendExtraRun(redeemed, ticket))) return true;
        await redeemed.release(ticket);
      } catch {
        /* keep the original failure */
      }
      return false;
    };
    // With no way to give the ticket back, nothing is owed after this answer.
    if (!redeemed?.release) owed.delete(paymentKey);
    let original: Response;
    try {
      original = await handler(request, context);
    } catch (err) {
      await release(true);
      throw err;
    }
    // A 5xx the handler RETURNED is the same failure as one it threw: in Next
    // an upstream error is usually `return Response.json(..., { status: 502 })`,
    // which kept the ticket spent, so the payer who paid was refused
    // payment_already_redeemed on every retry. Express gives it back on 5xx.
    // On the last run no retry is left, and the payer is told so.
    const ticket = settleJson.transaction as string;
    if (original.status >= 500 && (await release(true))) {
      await original.body?.cancel().catch(() => undefined);
      return redeemedResponse(ticket, requirements.network, NOT_DELIVERED);
    }
    // A 429 after settlement is a 503 to retry the same payment, never a new one.
    if (original.status === 429 && redeemed?.release) {
      await release(false);
      await original.body?.cancel().catch(() => undefined);
      return limitedResponse(ticket, requirements.network);
    }
    if (original.status < 500) owed.delete(paymentKey);
    const headers = new Headers(original.headers);
    headers.set(HEADER_PAYMENT_RESPONSE_V2, encodeBase64Json(settleJson));
    // Paid, so private: a shared cache in front must not serve this body to the
    // next caller without payment (as upstream's withPrivateCacheControl).
    headers.set("Cache-Control", withPrivate(headers.get("Cache-Control")));
    return new Response(original.body, {
      status: original.status,
      statusText: original.statusText,
      headers,
    });
  };
}

/** The markers of the two extra runs a payment can spend on give-backs. */
const EXTRA_RUNS = ["r1", "r2"];

/** Claim the first free extra run of a ticket; false when both are spent. */
async function spendExtraRun(redeemed: RedeemedStore, ticket: string): Promise<boolean> {
  for (const run of EXTRA_RUNS) if (await redeemed.claim(`${ticket}:${run}`)) return true;
  return false;
}

const NOT_DELIVERED = "the content was not delivered, and this payment cannot be served again: do NOT pay again";

/**
 * The final answer for a payment that was served or whose runs are spent: 402
 * without an offer, so no client pays again from it, and the updateId in
 * PAYMENT-RESPONSE.
 */
function redeemedResponse(
  ticket: string,
  network: string,
  message = "this payment cannot be served again"
): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  headers.set(
    HEADER_PAYMENT_RESPONSE_V2,
    encodeBase64Json({ success: false, errorReason: "payment_already_redeemed", transaction: ticket, network })
  );
  return new Response(JSON.stringify({ error: "payment_already_redeemed", message }), { status: 402, headers });
}

/** A 429 after settlement: 503 to retry the same payment, as the express middleware answers. */
function limitedResponse(ticket: string, network: string): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "3" });
  headers.set(
    HEADER_PAYMENT_RESPONSE_V2,
    encodeBase64Json({ success: false, errorReason: "settlement_pending", transaction: ticket, network })
  );
  return new Response(
    JSON.stringify({ error: "the merchant is rate limiting: do NOT pay again; retry the same payment" }),
    { status: 503, headers }
  );
}

function paymentRequired(
  request: Request,
  config: WithCantonPaymentConfig,
  errorReason?: string
): Response {
  const url = request.url;
  const required = {
    x402Version: 2,
    error: errorReason ?? "PAYMENT-SIGNATURE header required",
    resource: {
      url,
      ...(config.description !== undefined
        ? { description: config.description }
        : {}),
      ...(config.mimeType !== undefined ? { mimeType: config.mimeType } : {}),
    },
    accepts: config.accepts,
    extensions: {},
  };
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  headers.set(HEADER_PAYMENT_REQUIRED_V2, encodeBase64Json(required));
  return new Response("{}", { status: 402, headers });
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function withPrivate(value: string | null): string {
  if (!value) return "private";
  return value.split(",").some((d) => d.trim().toLowerCase() === "private") ? value : `${value}, private`;
}
