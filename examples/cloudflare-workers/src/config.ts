// Worker settings, read from wrangler vars. Pure functions, covered by test/config.test.ts.

export const NETWORK = "canton:mainnet" as const;
export const DEFAULT_FACILITATOR_URL = "https://facilitator.ftptech.xyz";

/** Canton Coin on MainNet: instrument "Amulet" administered by the DSO party. */
export const CC_MAINNET = {
  admin: "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc",
  id: "Amulet",
} as const;

/** Every Canton token the facilitator lists uses 10 decimals. */
const DECIMALS = 10;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const PARTY_ID = /^[^\s:]{1,185}::1220[0-9a-f]{64}$/;

export interface ProtectedPattern {
  /** Route key for the x402 SDK: "/premium/*" or "GET /premium/*". */
  pattern: string;
  /** Price in tokens, for example "0.01". */
  price: string;
  /** "CC" or a symbol from the facilitator's /supported list. */
  asset: string;
  description?: string;
}

/** "0.01" tokens to atomic units ("100000000"). Refuses more than 10 decimals and zero. */
export function toAtomic(price: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(price.trim());
  if (!m) throw new Error(`price "${price}" must be a number of tokens, like "0.01"`);
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  if (frac.length > DECIMALS) throw new Error(`price "${price}" has more than ${DECIMALS} decimals`);
  const atomic = BigInt(whole) * 10n ** BigInt(DECIMALS) + BigInt(frac.padEnd(DECIMALS, "0") || "0");
  if (atomic <= 0n) throw new Error(`price "${price}" must be above zero`);
  return atomic.toString();
}

export function checkPayTo(value: unknown): string {
  const party = typeof value === "string" ? value.trim() : "";
  if (!PARTY_ID.test(party)) {
    throw new Error("PAY_TO must be the Canton party id you are paid to, like name::1220…");
  }
  return party;
}

/** ORIGIN_URL is optional: empty means the Worker runs on a route in front of the origin. */
export function checkOrigin(value: unknown): URL | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error("ORIGIN_URL must be an absolute URL, like https://api.example.com");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("ORIGIN_URL must use http or https");
  if (url.search || url.hash) throw new Error("ORIGIN_URL must not have a query or a fragment");
  return url;
}

/** PROTECTED_PATTERNS from wrangler vars: a JSON array, or the same array as a string. */
export function parsePatterns(raw: unknown): ProtectedPattern[] {
  let value = raw;
  if (typeof value === "string") {
    if (!value.trim()) return [];
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("PROTECTED_PATTERNS must be a JSON array");
    }
  }
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("PROTECTED_PATTERNS must be a JSON array");

  const seen = new Set<string>();
  return value.map((item, i) => {
    const where = `PROTECTED_PATTERNS[${i}]`;
    if (!item || typeof item !== "object") throw new Error(`${where} must be an object`);
    const { pattern, price, asset = "CC", description } = item as Record<string, unknown>;

    if (typeof pattern !== "string") throw new Error(`${where}.pattern must be a string`);
    const parts = pattern.trim().split(/\s+/);
    const method = parts.length === 2 ? parts[0]!.toUpperCase() : undefined;
    const path = parts.length === 2 ? parts[1]! : parts[0]!;
    if (parts.length > 2 || (method !== undefined && !METHODS.has(method)) || !path.startsWith("/")) {
      throw new Error(`${where}.pattern "${pattern}" must look like "/premium/*" or "GET /premium/*"`);
    }
    if (path.startsWith("/__x402")) throw new Error(`${where}.pattern: /__x402 paths are reserved`);
    const key = method ? `${method} ${path}` : path;
    if (seen.has(key)) throw new Error(`${where}.pattern "${key}" is listed twice`);
    seen.add(key);

    if (typeof price !== "string" && typeof price !== "number") throw new Error(`${where}.price must be a string like "0.01"`);
    toAtomic(String(price));
    if (typeof asset !== "string" || !asset.trim()) throw new Error(`${where}.asset must be a token symbol like "CC"`);
    if (description !== undefined && typeof description !== "string") throw new Error(`${where}.description must be a string`);

    return {
      pattern: key,
      price: String(price),
      asset: asset.trim(),
      ...(description ? { description } : {}),
    };
  });
}
