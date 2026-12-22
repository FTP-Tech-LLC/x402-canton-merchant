import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createInMemoryRedeemedStore, type PaymentRequirements } from "@ftptech/x402-canton-core";
import { wrapFetchWithCantonPayment } from "@ftptech/x402-canton-client";
import { cantonPaymentMiddleware } from "./index.js";

const FACILITATOR_PARTY = "ftp_facilitator::1220fff";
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
      feePayer: FACILITATOR_PARTY,
      synchronizerId: "global-domain::1220xyz",
      instrumentId: { admin: FACILITATOR_PARTY, id: "CC" },
      executeBeforeSeconds: 120,
    },
  };
}

describe("express.static's directory redirect, paid by the real client", () => {
  let dir: string;
  let server: Server;
  let base = "";
  const settles: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "x402-static-redirect-"));
    mkdirSync(join(dir, "reports"));
    writeFileSync(join(dir, "reports", "index.html"), "<h1>reports</h1>");
    const facilitator = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/verify")) {
        return new Response(JSON.stringify({ isValid: true, payer: PAYER }), { status: 200 });
      }
      settles.push(String(init?.body));
      return new Response(JSON.stringify({ success: true, transaction: "u-dir", network: "canton:devnet", payer: PAYER }), {
        status: 200,
      });
    }) as typeof globalThis.fetch;
    const app = express();
    app.use(
      cantonPaymentMiddleware({
        routes: { "GET /reports": { accepts: [requirements()] } },
        facilitatorUrl: "http://fac.test",
        fetch: facilitator,
        redeemed: createInMemoryRedeemedStore(),
      })
    );
    app.use(express.static(dir));
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("pays /reports once and is served the page /reports/ holds", async () => {
    const signer = {
      party: PAYER,
      signTransferFactory: vi.fn().mockResolvedValue({
        payerParty: PAYER,
        preparedTxHash: "ab".repeat(32),
        preparedTransactionBytes: new Uint8Array([1, 2, 3, 4]),
        signatureB64: Buffer.alloc(64, 7).toString("base64"),
      }),
    };
    const res = await wrapFetchWithCantonPayment(fetch, signer, { paidResends: 0 })(`${base}/reports`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>reports</h1>");
    expect(signer.signTransferFactory).toHaveBeenCalledTimes(1);
    expect(settles.length).toBeGreaterThan(0);
    expect(new Set(settles).size).toBe(1);
  });
});
