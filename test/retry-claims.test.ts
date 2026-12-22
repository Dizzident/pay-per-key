/**
 * Fixes for the audit of 2026-12-22 (docs/AUDIT-2026-12-22.md), beyond the
 * audit's own tests: what counts as a retry of a channel payment (F1, F2),
 * and referral claims (F3, F4).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { parsePaymentHeader, encodePaymentHeader } from '../src/lib/channel-wire.ts';
import { pubkeyOf, sign } from '../src/tube/nostr.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

describe('retries and referral claims (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-retry-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'retry' });
    await writeFile(join(root, 'private', video.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });
  const keyUrl = (i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;
  const get = (i: number, header: string, more: Record<string, string> = {}) => fetch(keyUrl(i), { headers: { 'X-PPK-Channel': header, ...more } });
  const payer = async (sats: number) => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(sats);
    return ChannelPayer.load(wallet, memoryStore());
  };

  it('a retry is the latest payment repeated exactly, with its request code: not an older one, not the signature alone', async () => {
    const p = await payer(20);
    const want = { capacity: 4, lifetime: 3600, scope: 'v' };
    const first = await p.pay(ks.url, 1, want, new URL(keyUrl(0)).pathname);
    assert.equal((await get(0, first.header)).status, 200);
    const second = await p.pay(ks.url, 1, want, new URL(keyUrl(1)).pathname);
    assert.equal((await get(1, second.header)).status, 200);
    const sold = ks.stats.keysSold;
    // The latest, repeated: served, not sold again.
    assert.equal((await get(1, second.header)).status, 200, 'the exact retry is served');
    assert.equal(ks.stats.keysSold, sold, 'and not counted as a sale');
    // The earlier payment, repeated: no longer the latest.
    assert.equal((await get(0, first.header)).status, 400, 'an older payment is not a retry');
    // The latest signature without its code: what a watchtower holds after an idle channel's close is uploaded.
    const h = parsePaymentHeader(second.header)!;
    assert.ok(h.code, 'the app sends a code with every payment');
    const { code: _, ...bare } = h;
    assert.equal((await get(1, encodePaymentHeader(bare))).status, 400, 'the signature alone is not enough');
    // The latest signature and code, for another key: the code binds the path.
    assert.equal((await get(0, second.header)).status, 400, 'the code is for another key');
    // A header nobody signed, at the latest balance.
    assert.equal((await get(1, encodePaymentHeader({ ...h, signature: '0'.repeat(128) }))).status, 400, 'a made-up signature');
    assert.equal(ks.stats.keysSold, sold);
  });

  it('a retry of a key paid from credit signed ahead needs its code too', async () => {
    const p = await payer(20);
    const want = { capacity: 2, lifetime: 3600, ahead: 2, scope: 'v' };
    const a = await p.pay(ks.url, 1, want, new URL(keyUrl(0)).pathname);
    assert.equal((await get(0, a.header)).status, 200);
    const b = await p.pay(ks.url, 1, want, new URL(keyUrl(1)).pathname);
    assert.equal(parsePaymentHeader(b.header)!.balance, 2, 'paid from the credit signed with the first key');
    assert.equal((await get(1, b.header)).status, 200);
    const sold = ks.stats.keysSold;
    assert.equal((await get(1, b.header)).status, 200, 'its exact retry');
    const { code: _, ...bare } = parsePaymentHeader(b.header)!;
    assert.equal((await get(1, encodePaymentHeader(bare))).status, 400, 'without the code');
    assert.equal(ks.stats.keysSold, sold);
  });
});
