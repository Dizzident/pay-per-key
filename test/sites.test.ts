import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { newSecpKey, secpPublicKey } from '../src/lib/locked.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KIND, RelayPool, parseVideo, pubkeyOf, sign, videoEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { commissionTerms, judgeVideo, relayWritePolicy, sponsors, type SitePolicy } from '../src/tube/site.ts';

const newSk = () => bytesToHex(generateSecretKey());
const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const site = (over: Partial<SitePolicy> = {}): SitePolicy => ({
  name: 'GameHub',
  tagline: '',
  accent: '#000',
  pubkey: 'a'.repeat(64),
  topics: { anyOf: ['gaming'], noneOf: ['politics'] },
  creators: { mode: 'open' },
  commission: { percent: 10 },
  ...over,
});

function video(sk: string, tags: string[], commission?: { max: number; sites?: string[] }, d = 'x'): VideoInfo {
  const ev = sign(
    videoEvent({
      contentId: d, title: 't', summary: '', hashtags: tags, duration: 8, manifestSha256: 'f'.repeat(64),
      manifestUrls: ['http://m/x.json'], thumbnailUrls: [], dim: '1x1', price: { amount: 2, unit: 'sat', perSeconds: 4 },
      keyServer: 'http://k', mint: MINT, commission,
    }),
    sk,
  );
  return parseVideo(ev)!;
}

test('site policy: topics, creators and per-video decisions', () => {
  const pete = newSk();
  const g = video(pete, ['Gaming', 'speedrun']);
  assert.deepEqual(judgeVideo(site(), g), { ok: true });
  assert.match((judgeVideo(site(), video(pete, ['gaming', 'politics'])) as { reason: string }).reason, /does not carry #politics/);
  assert.match((judgeVideo(site(), video(pete, ['math'])) as { reason: string }).reason, /only carries #gaming/);
  assert.equal(judgeVideo(site({ creators: { mode: 'open', block: [pubkeyOf(pete)] } }), g).ok, false);
  assert.equal(judgeVideo(site({ creators: { mode: 'invite-only', allow: [] } }), g).ok, false);
  assert.equal(judgeVideo(site({ creators: { mode: 'invite-only', allow: [pubkeyOf(pete)] } }), g).ok, true);
  assert.equal(judgeVideo(site({ videos: { reject: [g.address] } }), g).ok, false);
  assert.equal(judgeVideo(site({ videos: { accept: [video(pete, ['math']).address] } }), video(pete, ['math'])).ok, true, 'a site can take an off-topic video individually');
  assert.equal(sponsors(site({ sponsor: { enabled: true, maxPerView: 10, dailyBudget: 100 } }), g), true);
  assert.equal(sponsors(site({ sponsor: { enabled: true, maxPerView: 10, dailyBudget: 100, except: [g.address] } }), g), false);
});

test('commission: both the creator (per video) and the site (per video) must agree', () => {
  const pete = newSk();
  const s = site();
  assert.equal(commissionTerms(s, video(pete, ['gaming'], { max: 10 })).percent, 10);
  assert.equal(commissionTerms(s, video(pete, ['gaming'], { max: 4 })).percent, 4, 'capped by the creator');
  assert.equal(commissionTerms(site({ commission: { percent: 3 } }), video(pete, ['gaming'], { max: 10 })).percent, 3, 'capped by what the site asks');
  assert.equal(commissionTerms(s, video(pete, ['gaming'])).percent, 0, 'creator allows none');
  assert.equal(commissionTerms(s, video(pete, ['gaming'], { max: 10, sites: ['b'.repeat(64)] })).percent, 0, 'creator allows other sites only');
  assert.equal(commissionTerms(s, video(pete, ['gaming'], { max: 10, sites: [s.pubkey] })).percent, 10);
  const v = video(pete, ['gaming'], { max: 10 });
  assert.equal(commissionTerms(site({ commission: { percent: 10, waive: [v.address] } }), v).percent, 0, 'site waives on this video');
});

test("a site's relay accepts or refuses announcements by its policy, and says why", async () => {
  const pete = newSk();
  const policy = site();
  const relay = await startRelay({ name: 'GameHub relay', accept: (ev, ctx) => relayWritePolicy(policy, ctx.hasAddress)(ev) });
  const pool = new RelayPool([relay.url]);
  try {
    const ok = sign(videoEvent({ contentId: 'a', title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 8, manifestSha256: 'f'.repeat(64), manifestUrls: ['http://m/a.json'], thumbnailUrls: [], dim: '1x1', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://k', mint: MINT }), pete);
    const no = sign(videoEvent({ contentId: 'b', title: 'Vote', summary: '', hashtags: ['gaming', 'politics'], duration: 8, manifestSha256: 'f'.repeat(64), manifestUrls: ['http://m/b.json'], thumbnailUrls: [], dim: '1x1', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://k', mint: MINT }), pete);
    assert.equal((await pool.publish(ok)).get(relay.url)!.ok, true);
    const r = (await pool.publish(no)).get(relay.url)!;
    assert.equal(r.ok, false);
    assert.equal(r.message, 'blocked: GameHub does not carry #politics');
    const commentOn = (address: string) => sign({ kind: KIND.comment, content: 'gg', tags: [['A', address]] }, newSk());
    assert.equal((await pool.publish(commentOn(parseVideo(ok)!.address))).get(relay.url)!.ok, true);
    assert.equal((await pool.publish(commentOn(parseVideo(no)!.address))).get(relay.url)!.ok, false, 'no comments on videos the site does not carry');
    assert.equal((await pool.query([{ kinds: [KIND.video] }])).events.length, 1);
    // A policy change applies to what the relay already holds.
    policy.videos = { reject: [parseVideo(ok)!.address] };
    assert.equal((await pool.query([{ kinds: [KIND.video] }])).events.length, 0);
  } finally {
    pool.close();
    await relay.close();
  }
});

test('key server: credits commission only within the creator’s terms, pays out locked to the site', { skip: mintUp ? false : `no mint at ${MINT}` }, async () => {
  const out = await mkdtemp(join(tmpdir(), 'ppk-commission-'));
  // Credits show only at 4-second boundaries here (an hour by default): a referrer can't time each viewing.
  const ks = await startKeyServer({ outDir: out, mintUrl: MINT, referralEpochSec: 4 });
  try {
    const pkg = await packageContent({ generateSeconds: 8, title: 'c', segmentSeconds: 4, pricePerSegment: 5, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: out });
    const viewer = await ViewerWallet.open(MINT);
    await viewer.topUp(100);
    const buy = async (i: number, headers: Record<string, string>) => {
      const { token } = await viewer.pay(5);
      return fetch(`${ks.url}/content/${pkg.contentId}/key/${i}`, { headers: { 'X-Cashu': token, ...headers } });
    };
    const EPOCH_MS = 4000;
    const epochOf = (ms: number) => Math.floor(ms / EPOCH_MS);
    // The three buys and the look at what is owed must all fall in one epoch. Under load
    // (each buy is a mint swap) they can straddle a boundary: then try again, with a new
    // site, so nothing credited in the failed attempt counts. Every attempt asserts the same.
    let siteSk = '';
    let sitePk = '';
    for (let attempt = 1; ; attempt++) {
      siteSk = newSk();
      sitePk = pubkeyOf(siteSk);
      await writeFile(join(pkg.privateDir, 'terms.json'), JSON.stringify({ commission: { max: 10, sites: [sitePk] } }));
      // Start just after an epoch boundary.
      await new Promise((r) => setTimeout(r, EPOCH_MS - (Date.now() % EPOCH_MS) + 50));
      const epoch = epochOf(Date.now());
      // Asks 50%: gets the creator's maximum, 10% of 5 sat = 500 msat.
      let res = await buy(0, { 'X-PPK-Referrer': sitePk, 'X-PPK-Commission': '50' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('X-PPK-Commission-Credited'), '500');
      // A site the creator did not list gets nothing.
      res = await buy(1, { 'X-PPK-Referrer': pubkeyOf(newSk()), 'X-PPK-Commission': '10' });
      assert.equal(res.headers.get('X-PPK-Commission-Credited'), null);
      // Again for the listed site: 1000 msat owed in total.
      res = await buy(0, { 'X-PPK-Referrer': sitePk, 'X-PPK-Commission': '10' });
      assert.equal(res.headers.get('X-PPK-Commission-Credited'), '500');
      const seen = await (await fetch(`${ks.url}/referrals/${sitePk}`)).json();
      // Answered within the epoch the credits were earned in (same machine, same clock): the check is valid.
      if (epochOf(Date.now()) === epoch) {
        assert.deepEqual(seen, { owedMsat: 0, paid: 0 }, 'not visible during the epoch it was earned in');
        break;
      }
      assert.ok(attempt < 5, `the buys straddled an epoch boundary ${attempt} times in a row`);
    }
    await new Promise((r) => setTimeout(r, EPOCH_MS - (Date.now() % EPOCH_MS) + 50));
    assert.deepEqual(await (await fetch(`${ks.url}/referrals/${sitePk}`)).json(), { owedMsat: 1000, paid: 0 }, 'visible from the next epoch');

    const payout = newSecpKey();
    const claim = (sk: string) => {
      const url = `${ks.url}/referrals/claim`;
      const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', payout.pk]] }, sk);
      return fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } });
    };
    const imposter = (await (await claim(newSk())).json()) as { paid: number };
    assert.equal(imposter.paid, 0, 'only the site itself can claim what it is owed');
    const r = (await (await claim(siteSk)).json()) as { paid: number; token: string; owedMsat: number };
    assert.equal(r.paid, 1);
    assert.equal(r.owedMsat, 0);
    const siteWallet = await ViewerWallet.open(MINT);
    await assert.rejects(siteWallet.receive(r.token), 'locked: useless without the payout key');
    assert.equal(await siteWallet.receive(r.token, payout.sk), 1, 'the creator paid the fees, the site receives the full 1 sat');
    assert.equal(secpPublicKey(payout.sk), payout.pk);
  } finally {
    await ks.close();
    await rm(out, { recursive: true, force: true });
  }
});
