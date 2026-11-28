import { test } from "node:test";
import assert from "node:assert/strict";
import { checkOrigin, checkPayTo, parsePatterns, toAtomic } from "../src/config";

const PARTY = "ftp-x402-demo::12209a0d3ab729afdbdb519a5616b5870538fa75c25ed7be3752aab3c026d8dcc4d8";

test("toAtomic converts token amounts exactly", () => {
  assert.equal(toAtomic("0.01"), "100000000");
  assert.equal(toAtomic("1"), "10000000000");
  assert.equal(toAtomic("12.5"), "125000000000");
  assert.equal(toAtomic("0.0000000001"), "1");
  assert.equal(toAtomic(" 3 "), "30000000000");
});

test("toAtomic refuses zero, negatives, exponents and more than 10 decimals", () => {
  for (const bad of ["0", "0.00", "-1", "1e-3", "abc", "", ".5", "0.00000000001"]) {
    assert.throws(() => toAtomic(bad), undefined, bad);
  }
});

test("parsePatterns takes an array or the same array as a JSON string", () => {
  const list = [{ pattern: "get /premium/*", price: "0.01" }, { pattern: "/api/[id]", price: 2, asset: "USDCx", description: "API" }];
  const expected = [
    { pattern: "GET /premium/*", price: "0.01", asset: "CC" },
    { pattern: "/api/[id]", price: "2", asset: "USDCx", description: "API" },
  ];
  assert.deepEqual(parsePatterns(list), expected);
  assert.deepEqual(parsePatterns(JSON.stringify(list)), expected);
  assert.deepEqual(parsePatterns(""), []);
  assert.deepEqual(parsePatterns(undefined), []);
});

test("parsePatterns refuses malformed entries", () => {
  const bad: unknown[] = [
    "not json",
    { pattern: "/x", price: "1" },
    [{ pattern: "premium/*", price: "1" }],
    [{ pattern: "FETCH /x", price: "1" }],
    [{ pattern: "GET /x extra", price: "1" }],
    [{ pattern: "/__x402/protected", price: "1" }],
    [{ pattern: "/x", price: "0" }],
    [{ pattern: "/x", price: "1", asset: "" }],
    [{ pattern: "/x", price: "1" }, { pattern: "/x", price: "2" }],
    [{ pattern: "/x" }],
  ];
  for (const raw of bad) assert.throws(() => parsePatterns(raw), undefined, JSON.stringify(raw));
});

test("checkPayTo wants a full Canton party id", () => {
  assert.equal(checkPayTo(` ${PARTY} `), PARTY);
  for (const bad of ["", "ftp-x402-demo", "ftp::1220abc", `${PARTY}x`, undefined]) {
    assert.throws(() => checkPayTo(bad), undefined, String(bad));
  }
});

test("checkOrigin accepts an absolute http(s) URL or nothing", () => {
  assert.equal(checkOrigin(""), undefined);
  assert.equal(checkOrigin(undefined), undefined);
  assert.equal(checkOrigin("https://api.example.com/v1")?.href, "https://api.example.com/v1");
  for (const bad of ["api.example.com", "ftp://x.example", "https://x.example/?a=1", "https://x.example/#a"]) {
    assert.throws(() => checkOrigin(bad), undefined, bad);
  }
});
