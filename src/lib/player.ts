import { appendFile, writeFile } from 'node:fs/promises';
import { decodePaymentRequest } from '@cashu/cashu-ts';
import { decryptSegment, sha256Hex } from './crypto.ts';
import { verifyManifest, type SignedManifest } from './manifest.ts';
import type { ViewerWallet } from './viewer-wallet.ts';
import { spendFromPurse, type PrepaidPurse } from './locked.ts';
import type { ChannelPayer } from './channel-payer.ts';
import { ChannelRefused } from './channel-payer.ts';
import { bundleAt, channelStart, startCapacity } from './min-buy.ts';

export interface PlayOptions {
  manifestUrl: string;
  wallet: ViewerWallet;
  /** Hard cap on what this viewing may spend. */
  budget: number;
  /** Refuse any single key priced above this, even if the 402 asks for more. */
  maxPricePerSegment?: number;
  /** Pin the creator's public key; otherwise any self-consistent manifest is accepted. */
  expectedCreator?: string;
  /** Write the decrypted MPEG-TS stream here. */
  outFile?: string;
  /** Proofs prepaid (locked) to this creator; used when the key server advertises the lock. */
  prepaid?: PrepaidPurse;
  /** Pay through a payment channel when the key server offers them (one signature per key, no mint call). */
  channels?: { payer: ChannelPayer; capacity: number; lifetime: number };
  log?: (msg: string) => void;
}

export interface SegmentTiming {
  index: number;
  fetchMs: number;
  payMs: number;
  keyMs: number;
  totalMs: number;
}

export interface PlayReport {
  title: string;
  contentId: string;
  played: number;
  totalSegments: number;
  /** Sum of key prices paid to the creator. */
  spent: number;
  /** What actually left the wallet: prices plus mint fees. */
  cost: number;
  stopped?: string;
  timings: SegmentTiming[];
}

/**
 * Viewer side. All work happens locally: fetch encrypted segments from any
 * mirror, buy each segment's key with an anonymous ecash token, decrypt and
 * check it. Paying per segment bounds the loss from a dishonest creator or key
 * server to a single segment's price.
 */
export async function play(opts: PlayOptions): Promise<PlayReport> {
  const log = opts.log ?? (() => {});
  const signed = (await (await fetch(opts.manifestUrl)).json()) as SignedManifest;
  const check = verifyManifest(signed, opts.expectedCreator);
  if (!check.ok) throw new Error(`manifest rejected: ${check.reason}`);
  const m = check.manifest;
  if (!m.mints.includes(opts.wallet.mintUrl)) throw new Error('creator does not accept our mint');
  const base = new URL('.', opts.manifestUrl);

  const startBalance = opts.wallet.balance;
  const report: PlayReport = { title: m.title, contentId: m.contentId, played: 0, totalSegments: m.segments.length, spent: 0, cost: 0, timings: [] };
  if (opts.outFile) await writeFile(opts.outFile, Buffer.alloc(0));

  /** Keys that came with another one (a bundle: lib/min-buy.ts). */
  const paidFor = new Map<number, Buffer>();
  if (m.minBuy) log(`its minimum to start is ${bundleAt(m, 0)?.price} ${m.unit}, which does not come back`);
  for (const seg of m.segments) {
    const t0 = performance.now();
    // 1. Fetch the encrypted segment from any mirror and check it before paying.
    const cipher = Buffer.from(await (await fetch(new URL(seg.uri, base))).arrayBuffer());
    if (sha256Hex(cipher) !== seg.cipherSha256) {
      report.stopped = `segment ${seg.index}: mirror served tampered data (nothing paid)`;
      break;
    }
    const t1 = performance.now();

    const had = paidFor.get(seg.index);
    const start = channelStart(m, seg.index);
    const bundle = had ? undefined : bundleAt(m, seg.index);
    let [key, price, how, t2, t3] = [had, 0, had ? ' (paid with the keys before it)' : '', t1, t1];
    if (!key) {
      // 2. Ask for the key; expect HTTP 402 with a NUT-18 payment request (NUT-24).
      const keyUrl = `${m.keyServer}/content/${m.contentId}/key/${seg.index}`;
      const challenge = await fetch(keyUrl);
      if (challenge.status !== 402) {
        report.stopped = `segment ${seg.index}: expected 402, got ${challenge.status}`;
        break;
      }
      const pr = decodePaymentRequest(challenge.headers.get('X-Cashu') ?? '');
      /** With a minimum: of the whole bundle. */
      const [asked, most, keys] = [pr.amount?.toNumber() ?? NaN, start?.need ?? seg.price, bundle ? bundle.to - bundle.from : 1];
      price = asked;
      if (!(price >= 0) || price > most || (opts.maxPricePerSegment !== undefined && price > opts.maxPricePerSegment * keys)) {
        report.stopped = `segment ${seg.index}: key server asked ${price}, manifest says ${most}`;
        break;
      }
      if (pr.unit !== m.unit || (pr.mints && !pr.mints.includes(opts.wallet.mintUrl))) {
        report.stopped = `segment ${seg.index}: payment request for another mint or unit`;
        break;
      }
      const byChannel = !!opts.channels && !!challenge.headers.get('X-PPK-Channels');
      const capacity = opts.channels ? (start ? startCapacity(m, start, opts.channels.capacity) : opts.channels.capacity) : 0;
      const want = { capacity, lifetime: opts.channels?.lifetime ?? 0, ...(start && { start, most: opts.budget - report.spent }) };
      const each = start && byChannel ? seg.price : price;
      if (report.spent + (byChannel ? opts.channels!.payer.costOf(m.keyServer, each, want) : price) > opts.budget) {
        report.stopped = `budget of ${opts.budget} reached`;
        break;
      }

      // 3. Pay and retry. A channel (if the key server offers one) costs a
      //    signature and no mint call. Otherwise: a prepaid proof locked to the
      //    creator if we have one (no mint call), else a fresh bearer token.
      let res: Response;
      let refund = async () => false;
      t2 = performance.now();
      const bought =
        byChannel
          ? await opts.channels!.payer.buy(m.keyServer, keyUrl, each, want).catch((e) => {
              if (!(e instanceof ChannelRefused)) throw e; // (else nothing was paid: key by key, then)
            })
          : undefined;
      if (bought) {
        res = bought.res;
        price = start ? bought.cost : each;
        how = ' by channel signature';
      } else {
        if (report.spent + price > opts.budget) {
          report.stopped = `budget of ${opts.budget} reached`;
          break;
        }
        const purse = opts.prepaid;
        const lockedToken =
          purse && !bundle && pr.nut10?.kind === 'P2PK' && pr.nut10.data === purse.creatorPubkey ? spendFromPurse(purse, price) : undefined;
        const paid = lockedToken ? { token: lockedToken, refund } : await opts.wallet.pay(price);
        refund = paid.refund;
        t2 = performance.now();
        res = await fetch(keyUrl, { headers: { 'X-Cashu': paid.token } });
      }
      if (res.status !== 200) {
        // A signed channel balance cannot be taken back; a bearer token can if unspent.
        const reclaimed = await refund();
        report.stopped = `segment ${seg.index}: key server refused payment (${res.status})${how ? '' : `; token ${reclaimed ? 'reclaimed' : 'LOST'}`}`;
        if (!reclaimed) report.spent += price;
        break;
      }
      report.spent += price;
      const got = Buffer.from(await res.arrayBuffer());
      key = got;
      if (bundle && !bought && keys > 1) {
        key = got.length === 16 * keys ? got.subarray((seg.index - bundle.from) * 16, (seg.index - bundle.from + 1) * 16) : Buffer.alloc(16);
        for (let i = seg.index + 1; i < bundle.to; i++) paidFor.set(i, got.subarray((i - bundle.from) * 16, (i - bundle.from + 1) * 16));
        how += ` for ${keys} keys`;
      }
      t3 = performance.now();
    }

    // 4. Decrypt locally and verify against the signed manifest.
    let plain: Buffer;
    try {
      plain = decryptSegment(cipher, key, Buffer.from(seg.iv, 'hex'));
    } catch {
      plain = Buffer.alloc(0);
    }
    if (sha256Hex(plain) !== seg.plainSha256) {
      report.stopped = `segment ${seg.index}: key server sold a wrong key; stopped after losing ${price} ${m.unit}`;
      break;
    }
    if (opts.outFile) await appendFile(opts.outFile, plain);
    report.played++;
    const t4 = performance.now();
    report.timings.push({ index: seg.index, fetchMs: t1 - t0, payMs: t2 - t1, keyMs: t3 - t2, totalMs: t4 - t0 });
    log(`segment ${seg.index}: paid ${price} ${m.unit}${how}, ${(t4 - t0).toFixed(0)} ms`);
  }
  report.cost = startBalance - opts.wallet.balance;
  return report;
}
