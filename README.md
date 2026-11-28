# x402-canton-merchant

Charge per HTTP request in Canton Coin or a CIP-56 token. Middleware for Express and the Next.js App Router, and plugins for the official x402 Go and Python SDKs. FTP's facilitator settles the payments.

| Package | Install |
| --- | --- |
| [`@ftptech/x402-canton-express`](packages/express/README.md) | `npm i @ftptech/x402-canton-express` |
| [`@ftptech/x402-canton-next`](packages/next/README.md) | `npm i @ftptech/x402-canton-next` |
| [Go: net/http, gin, echo](go/README.md) | `go get github.com/FTP-Tech-LLC/x402-canton-merchant/go/canton` |
| [Python: FastAPI, Flask](python/README.md) | `pip install "ftptech-x402-canton[fastapi]"` |
| [Cloudflare Workers: x402 proxy template](examples/cloudflare-workers/README.md) | [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/FTP-Tech-LLC/x402-canton-merchant/tree/main/examples/cloudflare-workers) |

## Quickstart

1. Create a wallet and turn on receiving:
   ```bash
   npx @ftptech/canton-agent-wallet create --relay-url https://facilitator.ftptech.xyz
   npx @ftptech/canton-agent-wallet address       # your party id: payTo
   # send a few CC to it, then
   npx @ftptech/canton-agent-wallet claim
   npx @ftptech/canton-agent-wallet preapproval
   ```
2. Gate a route: copy the example from the [Express](packages/express/README.md#quickstart), [Next.js](packages/next/README.md#quickstart), [Go](go/README.md#quickstart) or [Python](python/README.md#quickstart) README and set `payTo` and the price.

Full guide: [x402-docs.ftptech.xyz/x402-merchant](https://x402-docs.ftptech.xyz/x402-merchant).

## Related

- [x402-canton-agent](https://github.com/FTP-Tech-LLC/x402-canton-agent): pay x402 endpoints (CLI, SDK, MCP)
- [x402-canton-core](https://github.com/FTP-Tech-LLC/x402-canton-core): shared types and ledger client
- [x402-canton-facilitator](https://github.com/FTP-Tech-LLC/x402-canton-facilitator): the facilitator
- [Spec](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_canton.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
