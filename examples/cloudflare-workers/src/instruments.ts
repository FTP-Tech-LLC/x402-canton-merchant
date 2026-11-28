// Token symbol to Canton instrument. The facilitator settles the instrument in
// extra.instrumentId and ignores `asset`, so every price carries it explicitly.
import { CC_MAINNET, NETWORK } from "./config";

export interface Instrument {
  admin: string;
  id: string;
}

/** A setting the operator has to fix, as opposed to a facilitator that is down. */
export class ConfigError extends Error {}

interface SupportedBody {
  kinds?: Array<{
    network?: string;
    extra?: { instruments?: Array<{ symbol?: string; instrumentId?: Partial<Instrument> }> };
  }>;
}

/** Instruments the facilitator lists for canton:mainnet, keyed by symbol. CC is always present. */
export async function loadInstruments(facilitatorUrl: string, timeoutMs = 10_000): Promise<Map<string, Instrument>> {
  const res = await fetch(`${facilitatorUrl}/supported`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${facilitatorUrl}/supported answered ${res.status}`);
  const body = (await res.json()) as SupportedBody;

  const map = new Map<string, Instrument>([["CC", { ...CC_MAINNET }]]);
  for (const kind of body.kinds ?? []) {
    if (kind.network !== NETWORK) continue;
    for (const item of kind.extra?.instruments ?? []) {
      const { admin, id } = item.instrumentId ?? {};
      if (item.symbol && admin && id && !map.has(item.symbol)) map.set(item.symbol, { admin, id });
    }
  }
  return map;
}

export function pickInstrument(instruments: Map<string, Instrument>, asset: string): Instrument {
  const hit = instruments.get(asset);
  if (!hit) {
    throw new ConfigError(
      `asset "${asset}" is not offered by the facilitator; use one of: ${[...instruments.keys()].join(", ")}`,
    );
  }
  return hit;
}
