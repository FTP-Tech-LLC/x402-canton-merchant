# x402 Canton proxy for Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/FTP-Tech-LLC/x402-canton-merchant/tree/main/examples/cloudflare-workers)

A Cloudflare Worker that puts an [x402](https://x402.org) paywall in front of your API and gets paid in Canton Coin (CC) or a CIP-56 token such as USDCx. It runs on the official x402 SDK ([`@x402/hono`](https://www.npmjs.com/package/@x402/hono), [`@x402/canton`](https://www.npmjs.com/package/@x402/canton)). FTP's facilitator verifies and settles each payment on Canton MainNet.

Live demo: [`/__x402/protected`](https://x402-canton-proxy.ftptech.workers.dev/__x402/protected) asks 0.01 CC, and [`/__x402/health`](https://x402-canton-proxy.ftptech.workers.dev/__x402/health) is free.

## How it works

- A request that matches `PROTECTED_PATTERNS` gets `402 Payment Required` until it carries a valid payment. Every other request goes to your origin for free.
- A paid request reaches the origin first. The payment settles only on a 2xx answer, so the payer is not charged when your API fails or redirects.
- Free paths never wait for the facilitator. If it is down, paid paths answer 503 and the rest keeps working.
- `/__x402/health` is free. `/__x402/protected` is a paid example that works before an origin is set.

## Before you deploy

Create the party you are paid to and turn on receiving:

```bash
npx @ftptech/canton-agent-wallet create --relay-url https://facilitator.ftptech.xyz
npx @ftptech/canton-agent-wallet address       # your party id: PAY_TO
# send it a few CC, then
npx @ftptech/canton-agent-wallet claim
npx @ftptech/canton-agent-wallet preapproval   # lasts 30 days
```

To charge a token instead of CC, add its preapproval as well: `preapproval --admin <registrar> --id USDCx`. Registrars are listed under [MainNet values](https://x402-docs.ftptech.xyz/x402-payments.md#mainnet-values).

## Settings

| Variable | Example | Meaning |
| --- | --- | --- |
| `PAY_TO` | `name::1220…` | Party you are paid to. Required. |
| `PROTECTED_PATTERNS` | `[{"pattern": "/premium/*", "price": "0.01", "asset": "CC"}]` | Paths that need payment. `pattern` may start with a method (`GET /api/*`) and use `*` and `[param]`. `price` is in tokens, up to 10 decimals. `asset` is `CC` or a symbol from the facilitator's [`/supported`](https://facilitator.ftptech.xyz/supported) list: USDCx, CBTC, USDXLR, cETH, eXAG, eXAU. |
| `ORIGIN_URL` | `https://api.example.com` | Where requests go after the paywall. Leave it empty when the Worker runs on a route in front of your site. |
| `FACILITATOR_URL` | `https://facilitator.ftptech.xyz` | Facilitator that verifies and settles. |
| `ORIGIN_SECRET` | secret | Optional. Sent to the origin as `x402-origin-secret`, so it needs an https `ORIGIN_URL`. Set it with `npx wrangler secret put ORIGIN_SECRET`. |

Patterns are checked in order and the first match sets the price, so list specific paths before wildcards. A bad setting fails closed: the Worker answers 500 with the reason. An asset the facilitator does not list stops only its own paid paths.

## Lock the origin

Anyone who finds your origin can call it directly and skip the paywall. Let it accept only this Worker: check the `x402-origin-secret` header against `ORIGIN_SECRET`, or use Cloudflare Access, a Tunnel, or authenticated origin pulls with your own certificate (the shared one only proves the request came through Cloudflare).

## Run locally

```bash
npm install
npm run dev -- --var PAY_TO:<party>
curl -i http://localhost:8787/__x402/protected   # 402 with a PAYMENT-REQUIRED header
npx @ftptech/canton-agent-wallet pay --max 0.01 http://localhost:8787/__x402/protected
```

Pay from a second wallet: a party cannot pay itself. `npm test` runs the unit tests.

## Deploy

Use the button above, or run `npx wrangler deploy` and set the variables in `wrangler.jsonc` or the Cloudflare dashboard.

## Notes

- Keep the preapproval live. Without it payments fail with `invalid_exact_canton_preapproval_missing`. `preapproval --status` shows the expiry.
- The `@x402/*` packages are pinned to 2.31.0, the current `@x402/canton` release. Upgrade them together.
- A path that some servers would read as a different paid route, like `/x/..%2Fpremium/secret`, is refused with 400. Other paths pass as they are.
- A paid response is buffered until the payment settles, so a streamed answer arrives in one piece, and a POST runs on the origin before the payment settles.
- If your framework honors `_method` overrides, do not limit a pattern to one method.
- The payment header is about 10 KB. Workers accept it without any setting, and no `nodejs_compat` flag is needed.

## License

Apache-2.0. See the repository [LICENSE](../../LICENSE).
