// x402 paywall in front of any API, paid in Canton Coin or a CIP-56 token.
// Official x402 SDK (@x402/hono + @x402/canton); FTP's facilitator verifies and settles.
import { Hono, type MiddlewareHandler } from "hono";
import {
  RouteConfigurationError,
  paymentMiddlewareFromHTTPServer,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/hono";
import { HTTPFacilitatorClient, type RouteConfig } from "@x402/core/server";
import { ExactCantonScheme } from "@x402/canton/exact/server";
import {
  CC_MAINNET,
  DEFAULT_FACILITATOR_URL,
  NETWORK,
  checkOrigin,
  checkPayTo,
  parsePatterns,
  toAtomic,
  type ProtectedPattern,
} from "./config";
import { ConfigError, loadInstruments, pickInstrument, type Instrument } from "./instruments";
import { foldings } from "./paths";
import { paywallHtml } from "./paywall";
import { LOCAL_HOSTS, proxy } from "./proxy";

export interface Env {
  PAY_TO?: string;
  PROTECTED_PATTERNS?: unknown;
  ORIGIN_URL?: string;
  /** Service binding to an origin Worker; wins over ORIGIN_URL. */
  ORIGIN_SERVICE?: { fetch(request: Request): Promise<Response> };
  /** Secret: sent to the origin as x402-origin-secret. */
  ORIGIN_SECRET?: string;
  FACILITATOR_URL?: string;
}

interface Config {
  payTo: string;
  origin: URL | undefined;
  originSecret: string | undefined;
  patterns: ProtectedPattern[];
  facilitatorUrl: string;
  /** Same route keys as the payment server: tells free from paid without the facilitator. */
  matcher: RouteLookup;
}

/** The SDK's own route lookup. TypeScript-private, callable at runtime; checked in readConfig. */
interface RouteLookup {
  getRouteConfig(path: string, method: string, decodedPath?: string): { pattern: string } | undefined;
}

/** Paid example that works before an origin is set; it uses the first pattern's price. */
const DEMO_ROUTE = "GET /__x402/protected";
const INIT_TIMEOUT_MS = 15_000;

function routesFor(patterns: ProtectedPattern[], payTo: string, instrument: (asset: string) => Instrument) {
  const routes: Record<string, RouteConfig> = {};
  for (const p of patterns) {
    routes[p.pattern] = {
      accepts: {
        scheme: "exact",
        network: NETWORK,
        payTo,
        maxTimeoutSeconds: 120,
        price: {
          amount: toAtomic(p.price),
          asset: p.asset,
          extra: { instrumentId: instrument(p.asset), executeBeforeSeconds: 120 },
        },
      },
      customPaywallHtml: paywallHtml(p.price, p.asset, p.description),
      ...(p.description ? { description: p.description } : {}),
    };
  }
  return routes;
}

const resourceServer = (facilitatorUrl: string) =>
  new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(NETWORK, new ExactCantonScheme());

/** Settings only, no network. A bad value fails every path closed. */
function readConfig(env: Env): Config {
  const payTo = checkPayTo(env.PAY_TO);
  const origin = checkOrigin(env.ORIGIN_URL);
  const listed = parsePatterns(env.PROTECTED_PATTERNS);
  const first = listed[0] ?? { price: "0.01", asset: "CC" };
  const patterns: ProtectedPattern[] = [
    { pattern: DEMO_ROUTE, price: first.price, asset: first.asset, description: "x402 example endpoint" },
    ...listed,
  ];
  const facilitatorUrl = (env.FACILITATOR_URL || DEFAULT_FACILITATOR_URL).replace(/\/+$/, "");
  const originSecret = env.ORIGIN_SECRET || undefined;
  if (originSecret && origin?.protocol === "http:" && !LOCAL_HOSTS.has(origin.hostname)) {
    throw new Error("ORIGIN_SECRET would travel in clear text: use an https ORIGIN_URL");
  }
  const matcher = new x402HTTPResourceServer(
    resourceServer(facilitatorUrl),
    routesFor(patterns, payTo, () => CC_MAINNET),
  ) as unknown as RouteLookup;
  if (typeof matcher.getRouteConfig !== "function") {
    throw new Error("this @x402/core has no getRouteConfig; keep @x402/* at the pinned version");
  }
  return { payTo, origin, originSecret, patterns, facilitatorUrl, matcher };
}

/** The route pattern the SDK would charge for, or undefined for a free path. */
function routeOf(cfg: Config, method: string, path: string): string | undefined {
  return cfg.matcher.getRouteConfig(path, method, decoded(path))?.pattern;
}

/** The payment side. Only paid requests need it, and it needs the facilitator. */
async function buildPayment(cfg: Config): Promise<MiddlewareHandler> {
  const instruments = await loadInstruments(cfg.facilitatorUrl);
  const http = new x402HTTPResourceServer(
    resourceServer(cfg.facilitatorUrl),
    routesFor(cfg.patterns, cfg.payTo, (asset) => pickInstrument(instruments, asset)),
  );
  // Initialize here, inside the request that needs it. Workers refuse a promise
  // started by one request and awaited by another, so the SDK must not start its
  // own background sync (last argument false).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the facilitator did not answer within ${INIT_TIMEOUT_MS / 1000} s`)), INIT_TIMEOUT_MS);
  });
  try {
    await Promise.race([http.initialize(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return paymentMiddlewareFromHTTPServer(http, undefined, undefined, false);
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function createApp() {
  // Only finished objects are shared between requests, never a pending promise.
  let config: Config | undefined;
  let payment: MiddlewareHandler | undefined;
  // A setting the facilitator rejects (an unknown asset) will not fix itself: remember it.
  let paymentConfigError: string | undefined;
  const app = new Hono<{ Bindings: Env; Variables: { cfg: Config; paid: boolean } }>();

  app.get("/__x402/health", (c) => c.json({ ok: true }));

  app.use("*", async (c, next) => {
    let cfg = config;
    if (!cfg) {
      try {
        cfg = readConfig(c.env);
        config = cfg;
      } catch (err) {
        // Fail closed: with a bad setting no path is served, paid or free.
        return c.json({ error: "x402_config", message: reason(err) }, 500);
      }
    }
    c.set("cfg", cfg);
    c.set("paid", false);

    const path = c.req.path;
    const method = c.req.method;
    const route = routeOf(cfg, method, path);
    for (const alt of foldings(path)) {
      if (routeOf(cfg, method, alt) !== route) {
        return c.json(
          {
            error: "ambiguous_path",
            message: "Some servers read this path as a different route, so it is refused. Use the plain path.",
          },
          400,
        );
      }
    }
    if (route === undefined) return next();

    if (paymentConfigError) return c.json({ error: "x402_config", message: paymentConfigError }, 500);
    let pay = payment;
    if (!pay) {
      try {
        pay = await buildPayment(cfg);
        payment = pay;
      } catch (err) {
        // A paid path cannot be served without the facilitator; free paths keep working.
        if (err instanceof ConfigError || err instanceof RouteConfigurationError) {
          paymentConfigError = reason(err);
          return c.json({ error: "x402_config", message: paymentConfigError }, 500);
        }
        return c.json({ error: "facilitator_unavailable", message: reason(err) }, 503);
      }
    }
    c.set("paid", true);
    return pay(c, next);
  });

  app.get("/__x402/protected", (c) => c.json({ paid: true, message: "Paid in Canton through x402." }));
  app.all("*", (c) => {
    const cfg = c.get("cfg");
    return proxy(c.req.raw, {
      service: c.env.ORIGIN_SERVICE,
      origin: cfg.origin,
      originSecret: cfg.originSecret,
      paid: c.get("paid"),
    });
  });
  return app;
}

export default createApp();
