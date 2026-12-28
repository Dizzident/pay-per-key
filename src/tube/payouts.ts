/**
 * Commission that creators' key servers owe a site or a curator: claimed, and taken into the wallet. A key server pays a
 * claim once and counts it as paid, so a payout is kept (in `file`, if there is one) until it is in the wallet or known
 * spent, however long its mint is away. It shows its last few payouts again, for a claim whose answer was cut off.
 */
import { getTokenMetadata } from '@cashu/cashu-ts';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { readRecord } from '../lib/file-store.ts';
import { writeWhole } from '../lib/write-whole.ts';
import { secpPublicKey } from '../lib/locked.ts';
import { restMs } from '../lib/mint-manners.ts';
import { normalizeMint } from '../lib/multi-mint.ts';
import { jsonAtMost } from '../lib/read-limit.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';
import { pubkeyOf, sign } from './nostr.ts';

type Payout = { from: string; token: string; at: number; tries: number; next: number; /** The mint we named, if it was paid out when we claimed, and not only shown as an older one. */ claimed?: string };
/** `had`: the hashes of the last payouts that each key server handed over. */
interface OnDisk {
  waiting: Payout[];
  had: Record<string, string | string[]>;
}
const hashOf = (token: string) => bytesToHex(sha256(utf8ToBytes(token)));

export class Payouts {
  /** What each key server last said against a claim, told once. */
  private readonly refusals = new Map<string, string>();

  private constructor(
    private readonly o: { wallet: ViewerWallet; nostrSk: string; payoutSk: string; file?: string; log?: (m: string) => void },
    private readonly s: OnDisk,
  ) {}

  static async open(o: Payouts['o']): Promise<Payouts> {
    return new Payouts(o, (o.file && (await readRecord<OnDisk>(o.file))) || { waiting: [], had: {} });
  }

  private log(m: string) {
    this.o.log?.(m);
  }
  private async save() {
    if (this.o.file) await writeWhole(this.o.file, JSON.stringify(this.s));
  }

  private async keep(from: string, token: string, claimed?: string) {
    const had = hashOf(token);
    const before = [this.s.had[from] ?? []].flat();
    if (before.includes(had)) return;
    this.s.had[from] = [...before, had].slice(-20);
    this.s.waiting.push({ from, token, at: Date.now(), tries: 0, next: 0, ...(claimed && { claimed }) });
    await this.save();
  }

  /** Said when a payout is of another mint than the wallet. */
  private mintOf(token: string) {
    const ours = this.o.wallet.mintUrl;
    try {
      const { mint } = getTokenMetadata(token);
      return normalizeMint(mint) === normalizeMint(ours) ? '' : ` (it is ecash of ${mint}, and this wallet is at ${ours})`;
    } catch {
      return '';
    }
  }

  /**
   * Has a payout of this key server's waited for less than a week? (Then no other is asked for: it would fare the same.
   * One of before, at a mint where this wallet is not, does not count: we name our mint now.)
   */
  waiting(from: string) {
    return this.s.waiting.some((x) => x.from === from && (x.claimed === this.o.wallet.mintUrl || !this.mintOf(x.token)) && Date.now() - x.at < 7 * 86_400_000);
  }

  /** Take what waits into the wallet. Returns how much came in. */
  async take(): Promise<number> {
    let came = 0;
    for (const p of this.s.waiting.filter((x) => x.next <= Date.now())) {
      const rest = restMs(this.o.wallet.mintUrl);
      if (rest) break;
      const r = await this.o.wallet.takeBack(p.token, undefined, this.o.payoutSk);
      if ('back' in r) {
        came += r.back;
        this.log(`received ${r.back} sat commission from ${p.from}`);
      } else if (!('spent' in r)) {
        // (Kept, however long: it may be at a mint that is away, or at one where this wallet is not, from a key server of before 2026-12-27.)
        if (p.tries < 10 || p.tries % 24 === 0) this.log(`the commission from ${p.from} could not be received yet: ${r.unsure}${this.mintOf(p.token)}`);
        Object.assign(p, { tries: p.tries + 1, next: Date.now() + (restMs(this.o.wallet.mintUrl) || Math.min(3_600_000, 10_000 * 2 ** p.tries)) });
        await this.save();
        continue;
      } else this.log(`the commission from ${p.from} was taken before: its token is spent`);
      this.s.waiting = this.s.waiting.filter((x) => x !== p);
      await this.save();
    }
    return came;
  }

  /** Claim what this key server owes, and take it. `owedMsat`: what it still owes; `error`: why it does not pay it now. */
  async claim(ks: string): Promise<{ received: number; owedMsat?: number; error?: string }> {
    let received = 0;
    if (this.waiting(ks)) return { received, error: 'an earlier payout is not in the wallet yet: tried again later' };
    const pubkey = pubkeyOf(this.o.nostrSk);
    // Any payout whose answer never came, before the next one: an answered claim says nothing of one before it that was cut off.
    const { lastPayout, payouts: last } = await jsonAtMost<{ lastPayout?: string; payouts?: string[] }>(await fetch(`${ks}/referrals/${pubkey}`, { signal: AbortSignal.timeout(20_000) }));
    for (const token of Array.isArray(last) ? last.slice(-5) : [lastPayout]) if (typeof token === 'string') await this.keep(ks, token);
    received += await this.take();
    if (this.waiting(ks)) return { received, error: 'an earlier payout is not in the wallet yet: tried again later' };
    const url = `${ks}/referrals/claim`;
    const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', secpPublicKey(this.o.payoutSk)], ['mint', this.o.wallet.mintUrl]] }, this.o.nostrSk);
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` }, signal: AbortSignal.timeout(60_000) });
    const r = await jsonAtMost<{ token?: string; owedMsat?: number; error?: string }>(res);
    const no = r.token ? '' : String(r.error ?? '').slice(0, 300);
    if (no && this.refusals.get(ks) !== no) this.log(`${ks} owes ${Math.floor((r.owedMsat ?? 0) / 1000)} sat of commission and does not pay it now: ${no}`);
    this.refusals.set(ks, no);
    if (r.token) {
      await this.keep(ks, r.token, this.o.wallet.mintUrl);
      received += await this.take();
    }
    return { received, owedMsat: r.owedMsat ?? 0, ...(no ? { error: no } : r.token && this.waiting(ks) && { error: `paid out, and not in the wallet yet: tried again later${this.mintOf(r.token)}` }) };
  }
}
