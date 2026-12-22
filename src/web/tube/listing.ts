/**
 * Reading both forms of a video announcement (docs/spec/drafts): ours, which
 * lists the price in `ppk-price`, and the draft's minimal NIP-71 form, which
 * leaves price, key server and mints to the signed manifest. Kept out of
 * app.ts so the app only calls these.
 */
import type { VideoInfo } from '../../tube/nostr.ts';

const origin = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

/** The card's price: per minute when listed, else a pointer to the manifest. */
export const cardPrice = (v: VideoInfo) =>
  v.priceListed ? `${Math.round((v.price.amount * 60) / (v.price.perSeconds || 4))} ${v.price.unit}/min` : 'paid · price in manifest';

/**
 * The manifest against the listing. A listed price is a promise: a manifest
 * asking more is refused. An unlisted one (minimal form) is shown as the
 * manifest's own, which the viewer's budget still caps.
 */
export function priceCheck(v: VideoInfo, maxPrice: number, unit: string): { ok: boolean | null; text: string } {
  if (!v.priceListed) return { ok: null, text: `The listing names no price; the signed manifest asks up to ${maxPrice} ${unit} per segment (your budget still applies)` };
  if (maxPrice > v.price.amount) return { ok: false, text: `Manifest asks ${maxPrice} ${unit} per segment but the listing said ${v.price.amount}: refusing to play` };
  return { ok: true, text: `Price per segment (${maxPrice} ${unit}) is what the listing says` };
}

/** Hosts that may hold the video's blobs: those announced for the manifest and for the HLS playlist (same blobs, by hash). */
export const announcedOrigins = (v: VideoInfo) => [...v.manifestUrls, ...(v.hls?.urls ?? [])].map(origin).filter(Boolean);
