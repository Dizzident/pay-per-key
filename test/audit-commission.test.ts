/**
 * Audit 2026-12-22 (docs/AUDIT-2026-12-22.md): commission credited to a
 * referring site, through the paths the give-away change touches (the key
 * server's commission on each paid key, the new per-channel referral record
 * `channelReferral`, `onClosed` and `creditReferrer`, and the claim that
 * pays it out).
 *
 * THESE TESTS FAIL ON PURPOSE on b9aa5a3: each one states what should hold
 * and shows, in its failure message, what happens instead. They change
 * nothing in src/.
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
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { GiveAway, directPrepare } from '../src/web/give-away.ts';
import { pubkeyOf, sign } from '../src/tube/nostr.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

describe('audit: commission (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  const servers: Awaited<ReturnType<typeof startKeyServer>>[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-audit-commission-'));
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
  });
  after(async () => {
    for (const s of servers) await s.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  /** A key server (commission visible at once: epochs off) and a 4-segment video at `price`, commission up to 10% for any site. */
  async function setup(price: number, channels: Record<string, unknown> = {}) {
    const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, ...channels } });
    servers.push(ks);
    const video: PackageResult = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: price, title: 'audit' });
    await writeFile(join(root, 'private', video.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
    const keyUrl = (i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;
    const owed = (site: string) => fetch(`${ks.url}/referrals/${site}`).then(async (r) => {
      const { owedMsat, paid } = (await r.json()) as { owedMsat: number; paid: number };
      return { owedMsat, paid };
    });
    return { ks, video, keyUrl, owed };
  }
  const viewer = async (sats: number) => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(sats);
    return { wallet, payer: await ChannelPayer.load(wallet, memoryStore()) };
  };

  it('F1: a retried channel payment (served free) must not credit the referring site again', async () => {
    const { ks, keyUrl, owed } = await setup(1);
    const site = pubkeyOf(newSk()); // a site, or the viewer naming itself (GAPS P10: allowed when the creator lists no sites)
    const { payer } = await viewer(20);
    const p = await payer.pay(ks.url, 1, { capacity: 4, lifetime: 3600, scope: 'v' }, new URL(keyUrl(0)).pathname);
    const headers = { 'X-PPK-Channel': p.header, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' };
    const first = await fetch(keyUrl(0), { headers });
    assert.equal(first.status, 200, 'the paid key');
    assert.equal(first.headers.get('X-PPK-Commission-Credited'), '100', '10% of 1 sat');
    // The same request again, as a "lost response" retry would send it (any party holding the header can).
    const replays = 30;
    const statuses: number[] = [];
    for (let i = 0; i < replays; i++) statuses.push((await fetch(keyUrl(0), { headers })).status);
    const got = { replaysServed: statuses.filter((s) => s === 200).length, owedMsat: (await owed(site)).owedMsat, keysSoldStat: ks.stats.keysSold };
    // One key paid (1 sat): the site is owed 100 msat, whatever the retries.
    assert.deepEqual(got, { replaysServed: replays, owedMsat: 100, keysSoldStat: 1 }, `one 1-sat key paid, but after ${replays} replays the site is owed ${got.owedMsat} msat, more than the key cost`);
  });

  it('F2: a "retry" header with no valid signature, naming another referrer, is refused (it is not the payer)', async () => {
    const { ks, video, keyUrl, owed } = await setup(1);
    const attacker = pubkeyOf(newSk());
    const { wallet, payer } = await viewer(20);
    // An honest viewing with no referring site: one key, then the tab closes (the give-away).
    const m = { ...video.signed.manifest, keyServer: ks.url };
    const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    await s.buyKey(0);
    const id = payer.list()[0]!.channelId;
    // Someone who knows the channel id (not its keys) sends a made-up header within two minutes.
    const forged = JSON.stringify({ channel_id: id, balance: 0, signature: '0'.repeat(128) });
    const res = await fetch(keyUrl(0), { headers: { 'X-PPK-Channel': forged, 'X-PPK-Referrer': attacker, 'X-PPK-Commission': '10' } });
    const status = res.status;
    const credited = res.headers.get('X-PPK-Commission-Credited');
    // The viewer's give-away at pagehide: the rest of the channel (3 sat) goes to the creator.
    const ga = new GiveAway(s, directPrepare);
    await ga.arm();
    ga.fire();
    for (let i = 0; i < 50 && (await fetch(`${ks.url}/channel/${id}`).then((r) => r.json() as Promise<{ closed: unknown }>)).closed === null; i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 200));
    const got = { status, credited, attackerOwedMsat: (await owed(attacker)).owedMsat };
    assert.deepEqual(got, { status: 400, credited: null, attackerOwedMsat: 0 }, 'an unsigned header must neither be served nor make anyone the channel’s referrer');
  });

  it('F3: two claims sent together pay the same commission once', async () => {
    const price = 10;
    const { ks, keyUrl, owed } = await setup(price);
    const siteSk = newSk();
    const site = pubkeyOf(siteSk);
    const { wallet } = await viewer(40);
    // One key paid with a token (the purse gets the cash at once): 10% of 10 sat, 1 sat owed.
    const { token } = await wallet.pay(price);
    const res = await fetch(keyUrl(0), { headers: { 'X-Cashu': token, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } });
    assert.equal(res.status, 200);
    assert.equal((await owed(site)).owedMsat, 1000);
    const url = `${ks.url}/referrals/claim`;
    const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk]] }, siteSk);
    const header = { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` };
    const answers = await Promise.all([1, 2, 3].map(() => fetch(url, { method: 'POST', headers: header }).then((r) => r.json() as Promise<{ paid: number }>)));
    const got = { paidInAnswers: answers.reduce((t, a) => t + (a.paid ?? 0), 0), commissionPaidStat: ks.stats.commissionPaid, record: await owed(site) };
    assert.deepEqual(got, { paidInAnswers: 1, commissionPaidStat: 1, record: { owedMsat: 0, paid: 1 } }, 'owed 1 sat, paid once');
  });

  it('F4: a claim does not erase commission credited while it runs (here: by the close it triggers itself)', async () => {
    const price = 10;
    // Channels idle for 0 s may be closed to raise cash for a payout (closeIdle).
    const { ks, keyUrl, owed } = await setup(price, { idleSec: 0 });
    const siteSk = newSk();
    const site = pubkeyOf(siteSk);
    const { payer } = await viewer(80);
    // A viewer who prepays the whole channel (opt-in "signing ahead"): 4 keys signed, 1 bought.
    const p = await payer.pay(ks.url, price, { capacity: 4 * price, lifetime: 3600, ahead: 4 * price, scope: 'v' }, new URL(keyUrl(0)).pathname);
    const res = await fetch(keyUrl(0), { headers: { 'X-PPK-Channel': p.header, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } });
    assert.equal(res.status, 200);
    assert.equal((await owed(site)).owedMsat, 1000, '10% of the key sold');
    // The site claims its 1 sat; the purse is empty, so the key server closes the idle channel
    // (at the 40 sat signed): 30 sat beyond the key sold, 3000 msat more for the site.
    const url = `${ks.url}/referrals/claim`;
    const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk]] }, siteSk);
    const r = (await (await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } })).json()) as { paid: number };
    assert.equal(r.paid, 1);
    const got = { creditedInAll: ks.stats.commissionCreditedMsat, record: await owed(site) };
    assert.deepEqual(got, { creditedInAll: 4000, record: { owedMsat: 3000, paid: 1 } }, '4000 msat credited, 1000 paid: 3000 still owed');
  });
});
