import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ORIGIN_SECRET_HEADER, proxy } from "../src/proxy";

let seen: Request[] = [];
let answer: (req: Request) => Response;
const realFetch = globalThis.fetch;

beforeEach(() => {
  seen = [];
  answer = () => new Response("ok");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push(req);
    return answer(req);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ORIGIN = new URL("https://origin.example/api/");
const redirect = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });

test("keeps path and query, joins the origin base path, drops payment and override headers", async () => {
  const req = new Request("https://worker.example/report/1?x=2", {
    headers: {
      "payment-signature": "secret",
      "x-payment": "secret",
      "x-http-method-override": "GET",
      "x-original-url": "/premium/secret",
      "x-rewrite-url": "/premium/secret",
      "x-custom": "kept",
    },
  });
  const res = await proxy(req, { origin: ORIGIN, paid: false });
  assert.equal(res.status, 200);
  assert.equal(seen[0]?.url, "https://origin.example/api/report/1?x=2");
  for (const h of ["payment-signature", "x-payment", "x-http-method-override", "x-original-url", "x-rewrite-url"]) {
    assert.equal(seen[0]?.headers.get(h), null, h);
  }
  assert.equal(seen[0]?.headers.get("x-custom"), "kept");
});

test("sends ORIGIN_SECRET and never forwards a client's copy", async () => {
  const req = new Request("https://worker.example/x", { headers: { [ORIGIN_SECRET_HEADER]: "forged" } });
  await proxy(req, { origin: ORIGIN, paid: false, originSecret: "s3cret" });
  assert.equal(seen[0]?.headers.get(ORIGIN_SECRET_HEADER), "s3cret");
  await proxy(req, { origin: ORIGIN, paid: false });
  assert.equal(seen[1]?.headers.get(ORIGIN_SECRET_HEADER), null);
});

test("a paid request drops conditional headers so it is never answered 304", async () => {
  const req = new Request("https://worker.example/x", { headers: { "if-none-match": '"abc"' } });
  await proxy(req, { origin: ORIGIN, paid: true });
  assert.equal(seen[0]?.headers.get("if-none-match"), null);
  await proxy(req, { origin: ORIGIN, paid: false });
  assert.equal(seen[1]?.headers.get("if-none-match"), '"abc"');
});

test("free: a redirect inside ORIGIN_URL is rewritten back onto the Worker", async () => {
  answer = redirect("https://origin.example/api/login?next=1");
  const res = await proxy(new Request("https://worker.example/report"), { origin: ORIGIN, paid: false });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "https://worker.example/login?next=1");
});

test("free: redirects outside the base path or to other sites are left alone", async () => {
  for (const loc of ["https://origin.example/apiv2/x", "https://origin.example/login", "https://sso.example/start"]) {
    answer = redirect(loc);
    const res = await proxy(new Request("https://worker.example/report"), { origin: ORIGIN, paid: false });
    assert.equal(res.headers.get("location"), loc, loc);
  }
});

test("paid: any 3xx becomes 502 so the payment is not taken", async () => {
  answer = redirect("https://origin.example/api/dir/", 301);
  const res = await proxy(new Request("https://worker.example/dir"), { origin: ORIGIN, paid: true });
  assert.equal(res.status, 502);
  const body = (await res.json()) as { error: string; location?: string };
  assert.equal(body.error, "origin_redirect");
  assert.equal(body.location, "https://worker.example/dir/");

  answer = redirect("https://sso.example/start");
  const out = (await (await proxy(new Request("https://worker.example/dir"), { origin: ORIGIN, paid: true })).json()) as {
    location?: string;
  };
  assert.equal(out.location, undefined, "the origin's other hosts are not revealed");
});

test("refuses an origin that is the Worker itself", async () => {
  const res = await proxy(new Request("https://worker.example/x"), { origin: new URL("https://worker.example"), paid: false });
  assert.equal(res.status, 508);
  assert.equal(seen.length, 0);
});

test("without an origin on workers.dev it answers 404 and fetches nothing", async () => {
  const res = await proxy(new Request("https://x402-canton-proxy.acme.workers.dev/x"), { origin: undefined, paid: false });
  assert.equal(res.status, 404);
  assert.equal(seen.length, 0);
});

test("without an origin on a route it passes the request on to the same URL", async () => {
  await proxy(new Request("https://shop.example/x?y=1", { headers: { "payment-signature": "secret" } }), {
    origin: undefined,
    paid: false,
  });
  assert.equal(seen[0]?.url, "https://shop.example/x?y=1");
  assert.equal(seen[0]?.headers.get("payment-signature"), null);
});

test("a service binding gets the request with the Worker's own URL and wins over ORIGIN_URL", async () => {
  const got: Request[] = [];
  const service = { fetch: async (r: Request) => (got.push(r), new Response("from service")) };
  const req = new Request("https://worker.example/report?x=1", { headers: { "payment-signature": "secret" } });
  const res = await proxy(req, { service, origin: ORIGIN, paid: false });
  assert.equal(await res.text(), "from service");
  assert.equal(got[0]?.url, "https://worker.example/report?x=1");
  assert.equal(got[0]?.headers.get("payment-signature"), null);
  assert.equal(seen.length, 0, "no fetch to ORIGIN_URL");
});

test("a paid redirect from a service binding is not charged either", async () => {
  const service = { fetch: async () => new Response(null, { status: 302, headers: { location: "/login" } }) };
  const res = await proxy(new Request("https://worker.example/report"), { service, origin: undefined, paid: true });
  assert.equal(res.status, 502);
});
