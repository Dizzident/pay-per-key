/**
 * A creator's minimum buy (docs/CHANNELS.md, "A minimum to start"): the least that starting a video or a stream costs.
 * It is in the signed manifest (or start record), the same for everybody, so no viewer can be asked for more than another.
 *
 * A video's keys are cut into fixed bundles, from segment 0: each the fewest keys that reach the minimum, a short rest
 * going with the one before. By token a whole bundle is bought at once; by channel the first payment covers the price
 * of the bundle it starts in, and keys are then taken one by one from it. Whoever starts pays the same either way, and
 * nothing has to be remembered about who has started already.
 */
import type { Manifest } from './manifest.ts';

export interface Bundle {
  /** Its first segment, and the one after its last. */
  from: number;
  to: number;
  price: number;
}

/** What a manifest or start record may say. Absent or 0: none. */
export const validMinBuy = (x: unknown) => x === undefined || (Number.isSafeInteger(x) && (x as number) >= 0);

export function bundlesOf(prices: number[], min: number): Bundle[] {
  const out: Bundle[] = [];
  let b: Bundle = { from: 0, to: 0, price: 0 };
  for (const [i, p] of prices.entries()) {
    b = { from: b.from, to: i + 1, price: b.price + p };
    if (b.price < min) continue;
    out.push(b);
    b = { from: i + 1, to: i + 1, price: 0 };
  }
  if (b.to > b.from) {
    const last = out.pop();
    out.push(last ? { from: last.from, to: b.to, price: last.price + b.price } : b);
  }
  return out;
}

const known = new WeakMap<Manifest, Map<number, Bundle>>();
/** The bundle a segment is in; undefined for a video without a minimum, and for a stream (its keys do not exist yet). */
export function bundleAt(m: Manifest, index: number): Bundle | undefined {
  if (!m.minBuy) return undefined;
  let by = known.get(m);
  if (!by) {
    by = new Map();
    for (const b of bundlesOf(m.segments.map((s) => s.price), m.minBuy)) for (let i = b.from; i < b.to; i++) by.set(i, b);
    known.set(m, by);
  }
  return by.get(index);
}

/** What starting a stream costs: whole keys. */
export const liveStartPrice = (minBuy: number | undefined, price: number) => (minBuy ? (price > 0 ? Math.ceil(minBuy / price) * price : minBuy) : 0);

/** The first payment of a viewing by channel (ChannelWant.start). */
export interface ChannelStart {
  /** The video or stream. */
  content: string;
  /** The segment it starts at. */
  index: number;
  /** What the payment covers at least. It does not come back. */
  need: number;
  /** Go on in a channel that has begun only if it has this much room: a new channel then begins with a bundle, and none is paid for twice. */
  room?: number;
}

/** What a channel's first payment for the key of segment `index` is, or undefined without a minimum. `live`: a stream's price. */
export function channelStart(m: Manifest, index: number, live?: number): ChannelStart | undefined {
  if (!m.minBuy) return undefined;
  if (live !== undefined) return { content: m.contentId, index, need: liveStartPrice(m.minBuy, live) };
  const b = bundleAt(m, index);
  return b && { content: m.contentId, index, need: b.price, ...(index === b.from && { room: b.price }) };
}

/** How large a channel is made for it: `keys` keys as for any video, made up to whole bundles. The same for everybody who starts there. */
export function startCapacity(m: Manifest, start: ChannelStart, usual: number, live?: number): number {
  if (live !== undefined) return Math.max(usual, start.need);
  let sum = 0;
  for (let b = bundleAt(m, start.index); b && (sum < usual || !sum); b = bundleAt(m, b.to)) sum += b.price;
  return Math.max(sum, start.need);
}
