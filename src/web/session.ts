import { decodePaymentRequest } from '@cashu/cashu-ts';
import { hexToBytes, sha256Hex } from '../lib/iso.ts';
import { prepayLocked, spendFromPurse, type PrepaidPurse } from '../lib/locked.ts';
import type { Manifest } from '../lib/manifest.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';

export type SegmentState = 'pending' | 'fetching' | 'paying' | 'verified' | 'failed';

export type SessionEvent =
  | { type: 'segment'; index: number; state: SegmentState; detail?: string; ms?: number }
  | { type: 'prepaid'; count: number; amount: number }
  | { type: 'ledger' }
  | { type: 'stopped'; reason: string };

export interface SessionOptions {
  budget: number;
  mode: 'online' | 'locked';
  onEvent: (e: SessionEvent) => void;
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
  readonly ciphers = new Map<string, ArrayBuffer>();
  spent = 0;
  stopped?: string;
  purse?: PrepaidPurse;
  readonly startBalance: number;
  private inflight = new Map<number, Promise<ArrayBuffer>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly manifest: Manifest,
    readonly manifestUrl: string,
    readonly wallet: ViewerWallet,
    readonly opts: SessionOptions,
  ) {
    this.startBalance = wallet.balance;
  }

  get cost() {
    return this.startBalance - this.wallet.balance;
  }

  segmentUrl(index: number) {
    return new URL(this.manifest.segments[index]!.uri, this.manifestUrl).href;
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
    const url = this.segmentUrl(index);
    let cipher = this.ciphers.get(url);
    if (!cipher) {
      cipher = await (await fetch(url)).arrayBuffer();
      if (sha256Hex(new Uint8Array(cipher)) !== seg.cipherSha256) return fail('mirror served tampered data (nothing paid)');
      this.ciphers.set(url, cipher);
    }

    // 2. HTTP 402 challenge.
    emit('paying');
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
    const res = await fetch(this.keyUrl(index), { headers: { 'X-Cashu': token } });
    if (res.status !== 200) {
      const back = await reclaim!();
      if (!back) this.spent += price;
      return fail(`key server refused payment (${res.status}: ${await res.text()})`);
    }
    this.spent += price;
    this.opts.onEvent({ type: 'ledger' });
    const key = await res.arrayBuffer();

    // 4. Check the key before hls.js uses it.
    let plain: ArrayBuffer;
    try {
      const k = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['decrypt']);
      plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: hexToBytes(seg.iv) }, k, cipher);
    } catch {
      plain = new ArrayBuffer(0);
    }
    if (sha256Hex(new Uint8Array(plain)) !== seg.plainSha256) return fail(`sold a wrong key; stopped after losing ${price} ${this.manifest.unit}`);

    this.keys.set(index, key);
    emit('verified', `${price} ${this.manifest.unit}`, performance.now() - t0);
    return key;
  }
}
