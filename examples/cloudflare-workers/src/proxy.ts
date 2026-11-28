// Forward a request to the origin. A paid request reaches this only after the
// x402 middleware verified the payment, and it settles only on a 2xx answer.

export const ORIGIN_SECRET_HEADER = "x402-origin-secret";

const DROP = [
  // hop-by-hop
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  // the payment is for this Worker, the origin does not need it
  "payment-signature",
  "x-payment",
  // method and URL overrides would let a free request be served as a paid route
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
  "x-original-url",
  "x-rewrite-url",
  // only this Worker may set it
  ORIGIN_SECRET_HEADER,
];
// A conditional request can come back 304 with no body; a paid one must get the resource.
const CONDITIONAL = ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range"];

export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface ProxyOptions {
  /** Service binding to another Worker (ORIGIN_SERVICE). Wins over ORIGIN_URL. */
  service?: { fetch(request: Request): Promise<Response> };
  origin: URL | undefined;
  /** Sent as x402-origin-secret so the origin can refuse traffic that skipped the paywall. */
  originSecret?: string;
  /** True when this request carries a verified payment. */
  paid: boolean;
}

export async function proxy(request: Request, opts: ProxyOptions): Promise<Response> {
  const { service, originSecret, paid } = opts;
  const origin = service ? undefined : opts.origin;
  const incoming = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of DROP) headers.delete(name);
  if (paid) for (const name of CONDITIONAL) headers.delete(name);
  if (originSecret) headers.set(ORIGIN_SECRET_HEADER, originSecret);

  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
  const init: RequestInit = {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  };
  // Streaming a request body needs duplex "half" (fetch spec); Workers and Node both accept it.
  if (hasBody) Object.assign(init, { duplex: "half" });

  let target: URL;
  let base = "";
  if (origin) {
    base = origin.pathname.replace(/\/+$/, "");
    target = new URL(origin.origin + base + incoming.pathname + incoming.search);
    if (target.host === incoming.host) {
      return Response.json({ error: "origin_loop", message: "ORIGIN_URL points at this Worker." }, { status: 508 });
    }
  } else {
    // Service binding: the bound Worker gets the same URL. Route mode: on a route in
    // front of a site, a subrequest to the same URL goes to that site.
    if (!service && (incoming.hostname.endsWith(".workers.dev") || LOCAL_HOSTS.has(incoming.hostname))) {
      return Response.json(
        {
          error: "no_origin",
          message: "No origin: add a route, ORIGIN_URL or an ORIGIN_SERVICE binding in wrangler.jsonc.",
        },
        { status: 404 },
      );
    }
    target = incoming;
  }

  const res = service
    ? await service.fetch(new Request(target.toString(), init))
    : await fetch(target.toString(), init);
  if (res.status < 300 || res.status >= 400) return res;

  // A redirect to the origin's own pages inside ORIGIN_URL keeps the client on this Worker.
  let location: string | undefined;
  const raw = res.headers.get("location");
  if (raw) {
    const to = new URL(raw, target);
    const inBase = !base || to.pathname === base || to.pathname.startsWith(`${base}/`);
    if (origin && to.origin === origin.origin && inBase) {
      location = incoming.origin + (to.pathname.slice(base.length) || "/") + to.search + to.hash;
    } else if (!origin && to.origin === incoming.origin) {
      location = to.href;
    }
  }

  if (paid) {
    // Settling now would charge for a page that was not served. A status of 400 or
    // more makes the x402 middleware cancel the payment.
    return Response.json(
      {
        error: "origin_redirect",
        message: `The origin answered ${res.status}, so the payment was not taken. Retry at the new address.`,
        ...(location ? { location } : {}),
      },
      { status: 502 },
    );
  }
  if (origin && location) {
    const out = new Response(res.body, res);
    out.headers.set("location", location);
    return out;
  }
  return res;
}
