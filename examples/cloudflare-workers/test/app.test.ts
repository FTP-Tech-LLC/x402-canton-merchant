import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp, type Env } from "../src/index";

// Live copy of https://facilitator.ftptech.xyz/supported (public), taken 2026-11-28.
const SUPPORTED = JSON.parse(readFileSync(new URL("./fixtures/supported.json", import.meta.url), "utf8"));
const USDCX = SUPPORTED.kinds[0].extra.instruments.find((i: { symbol: string }) => i.symbol === "USDCx").instrumentId;
const PAY_TO = "ftp-x402-demo::12209a0d3ab729afdbdb519a5616b5870538fa75c25ed7be3752aab3c026d8dcc4d8";
const FACILITATOR = "https://facilitator.test";
const ORIGIN = "https://origin.test";

let calls: Request[] = [];
let facilitatorUp = true;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  facilitatorUp = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(req);
    if (req.url.startsWith(FACILITATOR)) {
      if (!facilitatorUp) return new Response("down", { status: 503 });
      if (req.url === `${FACILITATOR}/supported`) return Response.json(SUPPORTED);
    }
    if (req.url.startsWith(ORIGIN)) {
      const u = new URL(req.url);
      return Response.json({ from: "origin", path: u.pathname + u.search, secret: req.headers.get("x402-origin-secret") });
    }
    return new Response(`unexpected fetch ${req.url}`, { status: 599 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const env = (over: Partial<Env> = {}): Env => ({
  PAY_TO,
  FACILITATOR_URL: FACILITATOR,
  ORIGIN_URL: ORIGIN,
  PROTECTED_PATTERNS: [
    { pattern: "/premium/*", price: "0.01", asset: "CC" },
    { pattern: "GET /usd/*", price: "0.05", asset: "USDCx" },
  ],
  ...over,
});

const requirements = (res: Response) => {
  const header = res.headers.get("payment-required");
  assert.ok(header, "PAYMENT-REQUIRED header");
  return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
};
const toFacilitator = () => calls.filter((c) => c.url.startsWith(FACILITATOR)).length;
const toOrigin = () => calls.filter((c) => c.url.startsWith(ORIGIN)).length;

test("health is free and touches nothing", async () => {
  const res = await createApp().request("https://w.test/__x402/health", {}, env());
  assert.equal(res.status, 200);
  assert.equal(calls.length, 0);
});

test("the example route asks for 0.01 CC to PAY_TO on canton:mainnet", async () => {
  const res = await createApp().request("https://w.test/__x402/protected", {}, env());
  assert.equal(res.status, 402);
  const a = requirements(res).accepts[0];
  assert.equal(a.scheme, "exact");
  assert.equal(a.network, "canton:mainnet");
  assert.equal(a.amount, "100000000");
  assert.equal(a.payTo, PAY_TO);
  assert.equal(a.extra.instrumentId.id, "Amulet");
  assert.match(a.extra.instrumentId.admin, /^DSO::1220/);
  assert.equal(a.extra.feePayer, SUPPORTED.kinds[0].extra.feePayer);
  assert.equal(a.extra.synchronizerId, SUPPORTED.kinds[0].extra.synchronizerId);
  assert.equal(toOrigin(), 0, "no origin call before payment");
});

test("a USDCx pattern carries the USDCx instrument from /supported", async () => {
  const res = await createApp().request("https://w.test/usd/report?q=1", {}, env());
  assert.equal(res.status, 402);
  const a = requirements(res).accepts[0];
  assert.equal(a.amount, "500000000");
  assert.deepEqual(a.extra.instrumentId, USDCX);
});

test("a method in the pattern limits it: POST to a GET-only path is free", async () => {
  const res = await createApp().request("https://w.test/usd/report", { method: "POST", body: "{}" }, env());
  assert.equal(res.status, 200);
  assert.equal((await res.json()).from, "origin");
});

test("free paths go to the origin without payment headers and never call the facilitator", async () => {
  const res = await createApp().request(
    "https://w.test/public/a?b=1",
    { headers: { "payment-signature": "c2VjcmV0", "x-custom": "kept" } },
    env(),
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).path, "/public/a?b=1");
  const sent = calls.find((c) => c.url.startsWith(ORIGIN));
  assert.equal(sent?.headers.get("payment-signature"), null);
  assert.equal(sent?.headers.get("x-custom"), "kept");
  assert.equal(toFacilitator(), 0);
});

test("with an ORIGIN_SERVICE binding, free paths go to that Worker", async () => {
  const service = { fetch: async (r: Request) => Response.json({ from: "service", path: new URL(r.url).pathname }) };
  const res = await createApp().request("https://w.test/public/x", {}, env({ ORIGIN_SERVICE: service }));
  assert.deepEqual(await res.json(), { from: "service", path: "/public/x" });
  assert.equal(toOrigin(), 0);
});

test("ORIGIN_SECRET reaches the origin", async () => {
  const res = await createApp().request("https://w.test/public", {}, env({ ORIGIN_SECRET: "s3cret" }));
  assert.equal((await res.json()).secret, "s3cret");
});

test("paths that some servers would read as a paid route are refused", async () => {
  const app = createApp();
  const e = env({
    PROTECTED_PATTERNS: [
      { pattern: "/premium/*", price: "0.01", asset: "CC" },
      { pattern: "/api/report", price: "0.02", asset: "CC" },
    ],
  });
  for (const path of [
    "/x/..%2Fpremium/secret",
    "/x/..%5Cpremium/secret",
    "/premium;x/secret",
    "/x/..;/premium/secret",
    "/premium./secret",
    "/x/%252e%252e/premium/secret",
    "/api/report%20",
    "/api/report::$DATA",
  ]) {
    const res = await app.request(`https://w.test${path}`, {}, e);
    assert.equal(res.status, 400, path);
    assert.equal((await res.json()).error, "ambiguous_path");
  }
  assert.equal(calls.length, 0, "nothing reached the origin or the facilitator");
});

test("a path that folds onto a pricier route is refused, so nobody pays the cheap price for it", async () => {
  const e = env({
    PROTECTED_PATTERNS: [
      { pattern: "/cheap/*", price: "0.01", asset: "CC" },
      { pattern: "/expensive/*", price: "1", asset: "CC" },
    ],
  });
  const res = await createApp().request("https://w.test/cheap/..%2Fexpensive/x", {}, e);
  assert.equal(res.status, 400);
});

test("ordinary paths with odd characters stay usable", async () => {
  const app = createApp();
  for (const path of [
    "/api/queues/%2F/myqueue",
    "/v1/objects/folder%2Ffile.txt",
    "/wiki/Washington,_D.C.",
    "/shop/cart;jsessionid=ABC123",
    "/discount/50%",
  ]) {
    const res = await app.request(`https://w.test${path}`, {}, env());
    assert.equal(res.status, 200, path);
  }
  const paid = await app.request("https://w.test/premium/file;v=2", {}, env());
  assert.equal(paid.status, 402, "a paid path with ;params is still just paid");
});

test("ORIGIN_SECRET over plain http is refused as a setting", async () => {
  const res = await createApp().request(
    "https://w.test/public",
    {},
    env({ ORIGIN_URL: "http://203.0.113.5:8080", ORIGIN_SECRET: "s3cret" }),
  );
  assert.equal(res.status, 500);
  assert.match((await res.json()).message, /https/);
});

test("a browser gets a short HTML page with the price, still as a 402", async () => {
  const res = await createApp().request(
    "https://w.test/usd/report",
    { headers: { accept: "text/html,application/xhtml+xml", "user-agent": "Mozilla/5.0" } },
    env(),
  );
  assert.equal(res.status, 402);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.match(html, /0\.05 USDCx/);
  assert.match(html, /--asset USDCx/);
  assert.doesNotMatch(html, /@x402\/paywall/);
});

test("with the facilitator down, free paths still work and paid paths answer 503", async () => {
  const app = createApp();
  facilitatorUp = false;
  assert.equal((await app.request("https://w.test/public", {}, env())).status, 200);
  const paid = await app.request("https://w.test/premium/a", {}, env());
  assert.equal(paid.status, 503);
  assert.equal((await paid.json()).error, "facilitator_unavailable");
  assert.equal(toOrigin(), 1, "only the free request reached the origin");

  facilitatorUp = true;
  assert.equal((await app.request("https://w.test/premium/a", {}, env())).status, 402, "recovers on the next request");
});

test("a bad PAY_TO fails closed for every path", async () => {
  const app = createApp();
  for (const path of ["/__x402/protected", "/premium/a", "/public"]) {
    const res = await app.request(`https://w.test${path}`, {}, env({ PAY_TO: "not-a-party" }));
    assert.equal(res.status, 500, path);
    assert.equal((await res.json()).error, "x402_config");
  }
  assert.equal(toOrigin(), 0);
});

test("an asset the facilitator does not list fails its paid path, free paths keep working", async () => {
  const app = createApp();
  const e = env({ PROTECTED_PATTERNS: [{ pattern: "/x/*", price: "1", asset: "DOGE" }] });
  const paid = await app.request("https://w.test/x/a", {}, e);
  assert.equal(paid.status, 500);
  const body = await paid.json();
  assert.equal(body.error, "x402_config");
  assert.match(body.message, /DOGE/);
  assert.equal((await app.request("https://w.test/public", {}, e)).status, 200);
  const again = await app.request("https://w.test/x/b", {}, e);
  assert.equal(again.status, 500);
  assert.equal(toFacilitator(), 1, "the refused setting is remembered, /supported is not fetched again");
});

test("setup is retried after a failure", async () => {
  const app = createApp();
  assert.equal((await app.request("https://w.test/public", {}, env({ PAY_TO: "" }))).status, 500);
  assert.equal((await app.request("https://w.test/public", {}, env())).status, 200);
});
