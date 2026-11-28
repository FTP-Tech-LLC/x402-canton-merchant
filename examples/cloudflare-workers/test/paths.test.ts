import { test } from "node:test";
import assert from "node:assert/strict";
import { fold, foldings } from "../src/paths";

test("fold reduces a path the way lenient servers do", () => {
  const cases: Array<[string, string]> = [
    ["/premium/x", "/premium/x"],
    ["/x/..%2Fpremium/secret", "/premium/secret"],
    ["/x/..%5Cpremium/secret", "/premium/secret"],
    ["/premium;x/secret", "/premium/secret"],
    ["/x/..;/premium/secret", "/premium/secret"],
    ["/premium./secret", "/premium/secret"],
    ["/api/report%20", "/api/report"],
    ["/api/report::$DATA", "/api/report"],
    ["/premium%00.png", "/premium"],
    ["/%EF%BD%90remium/x", "/premium/x"], // fullwidth p, NFKC
    ["//premium//x/", "/premium/x"],
    ["/discount/50%", "/discount/50%"],
  ];
  for (const [input, want] of cases) assert.equal(fold(input), want, input);
});

test("foldings covers double encoding and leaves plain paths alone", () => {
  assert.deepEqual(foldings("/premium/x"), []);
  assert.ok(foldings("/x/%252e%252e/premium").includes("/premium"));
});
