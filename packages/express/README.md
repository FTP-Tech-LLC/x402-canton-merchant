# @ftptech/x402-canton-express

Express middleware that charges per request in Canton Coin or a CIP-56 token. The facilitator verifies and settles the payment before your handler runs.

## Install

```bash
npm install @ftptech/x402-canton-express
```

## Before you start

The party that receives payments needs a live `TransferPreapproval`:

```bash
npx @ftptech/canton-agent-wallet create --relay-url https://facilitator.ftptech.xyz
npx @ftptech/canton-agent-wallet address       # your party id: payTo
# send it a few CC, then
npx @ftptech/canton-agent-wallet claim
npx @ftptech/canton-agent-wallet preapproval   # lasts 30 days
```

## Quickstart

```ts
import express from "express";
import { cantonPaymentMiddleware } from "@ftptech/x402-canton-express";

// FTP MainNet values, copy as is (current ones: https://facilitator.ftptech.xyz/supported)
const DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";
const price = {
  scheme: "exact",
  network: "canton:mainnet",
  asset: "CC",
  amount: "100000000", // 0.01 CC (1 CC = 10^10)
  payTo: "<your party id>",
  maxTimeoutSeconds: 120,
  extra: {
    assetTransferMethod: "transfer-factory",
    feePayer: "ftp-x402-infrastructure::1220da867ceb28e1531ebfbea9ca9b25f75be06755999f48f0ec4b96f4174e3cd133",
    synchronizerId: "global-domain::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc",
    instrumentId: { admin: DSO, id: "Amulet" },
    executeBeforeSeconds: 120,
  },
} as const;

const app = express();
app.use(
  cantonPaymentMiddleware({
    facilitatorUrl: "https://facilitator.ftptech.xyz",
    routes: { "GET /api/data": { accepts: [price], description: "Premium data" } },
  }),
);
app.get("/api/data", (_req, res) => res.json({ data: "paid" }));
app.listen(3000);
```

`curl -i http://localhost:3000/api/data` now answers 402.

## Money safety

- Route keys are literal `"METHOD /path"`. A pattern (`:id`, `*`, `[slug]`) is refused at startup.
- Mount it on the app with `app.use()`, before your routers and anything that rewrites `req.url`. A request it never sees is served free.
- One payment, one response: a replay gets 402 `payment_already_redeemed`. With several processes, pass one shared `redeemed` store; otherwise the same payment is served once per process.
- Settlement runs before your handler. A 5xx, a throw or a connection dropped before the answer gives the payment back, and the payer can retry the same payment. One payment runs your handler at most three times. The count lives in the `redeemed` store, as two markers per payment.
- A 429 from your handler goes out as 503 `do NOT pay again; retry the same payment` with `Retry-After`, in place of your answer, and does not count: the payment has already settled. This needs a `redeemed` store with `release`, as the default one has; without it the 429 goes out as it is, with a successful PAYMENT-RESPONSE.
- After the third run the same payment gets 402 `payment_already_redeemed` with the updateId and no offer.
- Mount auth and body parsers before the gate: a request they reject is never charged. After it, a 4xx from middleware gives the payment back within the same three runs; inside a route (`app.post(path, express.json(), handler)`) it counts as served.
- A 502 means the facilitator could not confirm the payment, for example `settlement_pending`. The payer retries the same payment and never pays again. For an hour the process that settled it serves that retry past the payment's deadline too.
- The payment header is 8 to 10 KiB, 22 KiB for a payment in Circle's USDC. Every proxy in front must accept 16 KiB, or 32 KiB for USDC: nginx `large_client_header_buffers 4 32k;`, Node `--max-http-header-size=32768`.
- The preapproval lasts 30 days, and payments to an expired one fail. Run `preapproval` again before then; `--force` renews early.
- `~/.canton-agent/wallet.json` holds the key of the party you are paid to. Back it up with `npx @ftptech/canton-agent-wallet export`.
- Express 4 or 5.

## Docs

[Merchant integration](https://x402-docs.ftptech.xyz/x402-merchant) on the FTP docs site.
