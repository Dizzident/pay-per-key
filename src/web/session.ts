import { decodePaymentRequest } from '@cashu/cashu-ts';
import { hexToBytes, sha256Hex } from '../lib/iso.ts';
import { prepayLocked, spendFromPurse, type PrepaidPurse } from '../lib/locked.ts';
import type { Manifest } from '../lib/manifest.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';

export type SegmentState = 'pending' | 'fetching' | 'paying' | 'verified' | 'failed';

export type SessionEvent =
  | { type: 'segment'; index: number; state: SegmentState; detail?: string; ms?: number }
  | { type: 'prepaid'; count: number; amount: number }
  /** One attempt to fetch an encrypted segment from a mirror (ok: it matched the manifest hash). */
  | { type: 'mirror'; index: number; url: string; ok: boolean; detail?: string }
  | { type: 'ledger' }
  /** The sponsoring site declined (budget, policy); the viewer pays from here on. */
  | { type: 'sponsor-declined'; reason: string }
  | { type: 'stopped'; reason: string };

export interface SessionOptions {
  budget: number;
  mode: 'online' | 'locked';
  onEvent: (e: SessionEvent) => void;
  /**
   * Where the encrypted bytes of a segment can be fetched, in order of
   * preference. Mirrors are interchangeable because every segment is checked
   * against its hash in the signed manifest. Default: the segment's path
   * relative to the manifest URL.
   */
  sources?: (index: number) => string[];
  /**
   * A site that pays for this viewing (e.g. ad-supported): asked first for each
   * key. Returns the key it bought, or undefined to let the viewer pay.
   */
  sponsor?: (index: number) => Promise<{ key: ArrayBuffer; paid: number; credited: number } | { refused: string }>;
  /** The site that referred this viewing, credited a commission by the creator's key server where the creator allows it. */
  referral?: { pubkey: string; percent: number };
}

/**
 * Browser-side purchasing of segment keys. Everything the viewer needs to trust
 * is checked here, before hls.js is handed a key:
 *   - the encrypted segment matches the signed manifest (else: nothing is paid),
 *   - the 402 price matches the manifest and fits the budget,
 *   - the key decrypts the segment to the plaintext hash in the manifest (else: stop).
 * Keys are cached, so seeking back or re-watching never pays twice.
 */
export class KeySession {
  readonly keys = new Map<number, ArrayBuffer>();
  /** Verified encrypted segments, by index. */
  readonly ciphers = new Map<number, ArrayBuffer>();
  spent = 0;
  /** Paid by the sponsoring site rather than the viewer. */
  sponsored = 0;
  /** Commission credited to the referring site, in millisats. */
  commissionMsat = 0;
  private sponsorDeclined = false;
  stopped?: string;
  purse?: PrepaidPurse;
  readonly startBalance: number;
  private inflight = new Map<number, Promise<ArrayBuffer>>();
  private cipherInflight = new Map<number, Promise<ArrayBuffer>>();
  private readonly urlIndex = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly manifest: Manifest,
    readonly manifestUrl: string,
    readonly wallet: ViewerWallet,
    readonly opts: SessionOptions,
  ) {
    this.startBalance = wallet.balance;
    manifest.segments.forEach((_, i) => this.urlIndex.set(this.segmentUrl(i), i));
  }

  get cost() {
    return this.startBalance - this.wallet.balance;
  }

  /** The URL the HLS playlist uses for a segment (requests for it are answered by fetchCipher). */
  segmentUrl(index: number) {
    return new URL(this.manifest.segments[index]!.uri, this.manifestUrl).href;
  }

  indexForSegmentUrl(url: string): number | undefined {
    return this.urlIndex.get(url);
  }

  /**
   * The encrypted bytes of a segment, from the first source whose bytes match
   * the manifest hash. A mirror that is down, refuses, or serves altered data
   * is skipped; nothing is ever paid for unverified bytes.
   */
  fetchCipher(index: number): Promise<ArrayBuffer> {
    const done = this.ciphers.get(index);
    if (done) return Promise.resolve(done);
    let p = this.cipherInflight.get(index);
    if (!p) {
      p = this.fetchFromMirrors(index);
      this.cipherInflight.set(index, p);
      p.finally(() => this.cipherInflight.delete(index)).catch(() => {});
    }
    return p;
  }

  private async fetchFromMirrors(index: number): Promise<ArrayBuffer> {
    const seg = this.manifest.segments[index];
    if (!seg) throw new Error(`no segment ${index}`);
    const sources = this.opts.sources?.(index) ?? [this.segmentUrl(index)];
    let tampered = false;
    for (const url of sources) {
      const attempt = (ok: boolean, detail?: string) => this.opts.onEvent({ type: 'mirror', index, url, ok, detail });
      try {
        const res = await fetch(url);
        if (!res.ok) {
          attempt(false, `${res.status} ${res.headers.get('X-Reason') ?? res.statusText}`.trim());
          continue;
        }
        const bytes = await res.arrayBuffer();
        if (sha256Hex(new Uint8Array(bytes)) !== seg.cipherSha256) {
          tampered = true;
          attempt(false, 'bytes do not match the manifest hash');
          continue;
        }
        attempt(true);
        this.ciphers.set(index, bytes);
        return bytes;
      } catch (e) {
        attempt(false, `unreachable (${(e as Error).message})`);
      }
    }
    throw new Error(tampered ? 'mirror served tampered data (nothing paid)' : `no mirror could serve segment ${index} (nothing paid)`);
  }

  keyUrl(index: number) {
    return `${this.manifest.keyServer}/content/${this.manifest.contentId}/key/${index}`;
  }

  indexForKeyUrl(url: string): number | undefined {
    const m = /\/content\/([0-9a-f]{32})\/key\/(\d+)$/.exec(url);
    return m && m[1] === this.manifest.contentId ? Number(m[2]) : undefined;
  }

  stop(reason: string) {
    if (this.stopped) return;
    this.stopped = reason;
    this.opts.onEvent({ type: 'stopped', reason });
  }

  /** Buy (or return the cached) key for a segment. Purchases are serialised. */
  buyKey(index: number): Promise<ArrayBuffer> {
    const cached = this.keys.get(index);
    if (cached) return Promise.resolve(cached);
    let p = this.inflight.get(index);
    if (!p) {
      p = this.queue.then(() => this.purchase(index));
      this.queue = p.catch(() => {});
      this.inflight.set(index, p);
      p.finally(() => this.inflight.delete(index)).catch(() => {});
    }
    return p;
  }

  /** Does this key decrypt the segment to the plaintext hash in the signed manifest? */
  private async keyMatches(key: ArrayBuffer, iv: string, plainSha256: string, cipher: ArrayBuffer): Promise<boolean> {
    try {
      const k = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['decrypt']);
      const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: hexToBytes(iv) }, k, cipher);
      return sha256Hex(new Uint8Array(plain)) === plainSha256;
    } catch {
      return false;
    }
  }

  private async purchase(index: number): Promise<ArrayBuffer> {
    if (this.stopped) throw new Error(this.stopped);
    const seg = this.manifest.segments[index];
    if (!seg) throw new Error(`no segment ${index}`);
    const emit = (state: SegmentState, detail?: string, ms?: number) => this.opts.onEvent({ type: 'segment', index, state, detail, ms });
    const fail = (reason: string): never => {
      emit('failed', reason);
      this.stop(`segment ${index}: ${reason}`);
      throw new Error(reason);
    };
    const t0 = performance.now();

    // 1. Encrypted bytes from any mirror, checked before paying.
    emit('fetching');
    let cipher: ArrayBuffer;
    try {
      cipher = await this.fetchCipher(index);
    } catch (e) {
      return fail((e as Error).message);
    }

    // 2a. A sponsoring site may buy the key for us. Its key is checked exactly
    // like one we bought, so a site cannot slip us anything else.
    emit('paying');
    if (this.opts.sponsor && !this.sponsorDeclined) {
      const s = await this.opts.sponsor(index).catch((e: Error) => ({ refused: e.message }));
      if ('refused' in s) {
        this.sponsorDeclined = true;
        this.opts.onEvent({ type: 'sponsor-declined', reason: s.refused });
      } else {
        if (!(await this.keyMatches(s.key, seg.iv, seg.plainSha256, cipher))) return fail('the sponsoring site sent a wrong key');
        this.sponsored += s.paid;
        this.commissionMsat += s.credited;
        this.keys.set(index, s.key);
        this.opts.onEvent({ type: 'ledger' });
        emit('verified', `paid by the site (${s.paid} ${this.manifest.unit})`, performance.now() - t0);
        return s.key;
      }
    }

    // 2b. HTTP 402 challenge.
    const challenge = await fetch(this.keyUrl(index));
    if (challenge.status !== 402) return fail(`expected 402, got ${challenge.status}`);
    const pr = decodePaymentRequest(challenge.headers.get('X-Cashu') ?? '');
    const price = pr.amount?.toNumber() ?? NaN;
    if (!(price >= 0) || price > seg.price) return fail(`asked ${price} ${pr.unit}, manifest says ${seg.price}`);
    if (pr.unit !== this.manifest.unit || (pr.mints && !pr.mints.includes(this.wallet.mintUrl))) return fail('payment request for another mint or unit');
    if (this.spent + price > this.opts.budget) return fail(`budget of ${this.opts.budget} ${this.manifest.unit} reached`);

    // 3. Pay: a prepaid locked proof if the creator accepts them, else a fresh bearer token.
    let token: string | undefined;
    if (this.opts.mode === 'locked' && pr.nut10?.kind === 'P2PK') {
      if (!this.purse || this.purse.creatorPubkey !== pr.nut10.data || this.purse.proofs.length === 0) {
        const remaining = this.manifest.segments.length - index;
        const affordable = Math.floor((this.opts.budget - this.spent) / Math.max(price, 1));
        const count = Math.max(1, Math.min(remaining, affordable));
        this.purse = await prepayLocked(this.wallet, { creatorPubkey: pr.nut10.data, count, price, lockSeconds: 3600 });
        this.opts.onEvent({ type: 'prepaid', count, amount: count * price });
      }
      token = spendFromPurse(this.purse, price);
    }
    const refund = token ? async () => false : undefined;
    let reclaim = refund;
    if (!token) {
      const paid = await this.wallet.pay(price);
      token = paid.token;
      reclaim = paid.refund;
    }
    const ref = this.opts.referral;
    const res = await fetch(this.keyUrl(index), {
      headers: { 'X-Cashu': token, ...(ref && ref.percent > 0 ? { 'X-PPK-Referrer': ref.pubkey, 'X-PPK-Commission': String(ref.percent) } : {}) },
    });
    if (res.status !== 200) {
      const back = await reclaim!();
      if (!back) this.spent += price;
      return fail(`key server refused payment (${res.status}: ${await res.text()})`);
    }
    this.spent += price;
    this.commissionMsat += Number(res.headers.get('X-PPK-Commission-Credited') ?? 0);
    this.opts.onEvent({ type: 'ledger' });
    const key = await res.arrayBuffer();

    // 4. Check the key before hls.js uses it.
    if (!(await this.keyMatches(key, seg.iv, seg.plainSha256, cipher))) return fail(`sold a wrong key; stopped after losing ${price} ${this.manifest.unit}`);

    this.keys.set(index, key);
    emit('verified', `${price} ${this.manifest.unit}`, performance.now() - t0);
    return key;
  }
}
