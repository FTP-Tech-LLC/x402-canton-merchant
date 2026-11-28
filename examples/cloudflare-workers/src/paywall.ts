// Page a browser sees on a 402. Programmatic clients read the PAYMENT-REQUIRED header instead.
// Setting it per route also stops the SDK from loading its EVM-oriented @x402/paywall UI.

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

export function paywallHtml(price: string, asset: string, description?: string): string {
  const what = description ? `<p>${escape(description)}</p>` : "";
  const assetFlag = asset === "CC" ? "" : ` --asset ${escape(asset)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Payment required</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; background: #fff; }
code, pre { background: #f2f2f2; border-radius: 4px; }
code { padding: 0.1rem 0.3rem; }
pre { padding: 0.75rem; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (prefers-color-scheme: dark) { body { color: #eee; background: #111; } code, pre { background: #222; } a { color: #8ab4f8; } }
</style>
</head>
<body>
<h1>Payment required</h1>
${what}
<p>This resource costs <strong>${escape(price)} ${escape(asset)}</strong>, paid on Canton through the <a href="https://x402.org">x402</a> protocol.</p>
<p>Pay with an x402 client, for example:</p>
<pre><code>npx @ftptech/canton-agent-wallet pay --max ${escape(price)}${assetFlag} &lt;this URL&gt;</code></pre>
<p>The payment details are in the <code>PAYMENT-REQUIRED</code> response header.</p>
</body>
</html>
`;
}
