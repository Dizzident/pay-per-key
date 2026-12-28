/**
 * Release agents and a watchtower that work at several mints (docs/KEY_RELEASE.md, docs/CHANNELS.md): a viewer whose
 * ecash is of any of the creator's mints is served by them, and the creator gets its money there. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { buyKeyFromAgents, prepayAgent, splitKeys, termsAt, type AgentPurse, type ReleaseTerms } from '../src/lib/release.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { keyReleaseEvent, parseKeyRelease, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, makeVideo, newSk, noMint, now, sleep, until } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

const dirFor = async (clean: Cleanup) => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-mints-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const funded = async (mint: string, sats: number) => {
  const w = await ViewerWallet.open(mint);
  await w.topUp(sats);
  return w;
};

describe('release agents at two mints', { skip: noMint, timeout: 120_000 }, () => {
  const setUp = async (clean: Cleanup) => {
    const [a, b, c] = [await ownMint(clean, 1), await ownMint(clean, 2), await ownMint(clean, 3)];
    const root = await dirFor(clean);
    const start = async (i: number, mints: string[]) => {
      const g = await startReleaseAgent({ name: `agent ${i}`, dir: join(root, `a${i}`), mintUrl: mints[0]!, mints: mints.slice(1), sk: sks[i]!, fee: 2, flushMs: 3_600_000, ohttp: false });
      clean.add(() => g.close().catch(() => undefined));
      return g;
    };
    const sks = [0, 1, 2].map(() => newSecpKey().sk);
    // (The third takes the first mint alone.)
    const agents = [await start(0, [a.url, b.url]), await start(1, [a.url, b.url]), await start(2, [a.url])];
    const [nostrSk, lock] = [newSk(), newSecpKey()];
    const keys = Array.from({ length: 4 }, () => randomBytes(16).toString('hex'));
    const terms: ReleaseTerms = {
      contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 4, creatorPubkey: lock.pk, mint: a.url, unit: 'sat',
      agents: agents.map((g, i) => ({ url: g.url, pubkey: g.pubkey, fee: 2, ...(i < 2 && { mints: [a.url, b.url] }) })),
    };
    const ev = keyReleaseEvent(terms, nostrSk);
    const shares = await splitKeys(keys, 3, 2);
    for (const [i, g] of agents.entries()) assert.equal((await entrustShares(g.url, ev, shares[i]!, nostrSk)).status, 200);
    const buy = async (mint: string, index: number) => {
      const t = termsAt(parseKeyRelease(ev)!, mint);
      if (!t) return undefined;
      const w = await funded(mint, 60);
      const purses = new Map<string, AgentPurse>();
      const purseFor = async (g: ReleaseTerms['agents'][number]) => {
        if (!purses.has(g.pubkey)) purses.set(g.pubkey, await prepayAgent(w, t, g, 1));
        return purses.get(g.pubkey)!;
      };
      const got = await buyKeyFromAgents({ terms: t, author: pubkeyOf(nostrSk), bad: new Set(), purseFor }, index, async (k) => Buffer.from(k).toString('hex') === keys[index]);
      return Buffer.from(got.key).toString('hex') === keys[index];
    };
    return { a, b, c, root, start, agents, terms, lock, buy };
  };

  it('sell a key for the ecash of either, and the creator’s key server collects both', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setUp(clean);
    assert.equal(await s.buy(s.a.url, 0), true);
    assert.equal(await s.buy(s.b.url, 1), true, 'a viewer whose ecash is of the second mint');
    assert.equal(await s.buy(s.c.url, 2), undefined, 'at a mint that nobody takes, nothing is tried or paid');
    assert.deepEqual(termsAt(s.terms, s.b.url)!.agents.map((x) => x.url), s.agents.slice(0, 2).map((x) => x.url), 'only those that take it are asked');
    const ks = await startKeyServer({ outDir: s.root, mintUrl: s.a.url, mints: [s.b.url], stateFile: ':memory:', locked: { privkey: s.lock.sk }, releaseAgents: { urls: () => s.agents.map((x) => x.url), everyMs: 300 }, log: () => undefined });
    clean.add(() => ks.close());
    // (4 sat from each of two agents, less a sat of the mint's fee for each swap.)
    assert.ok(await until(() => ks.balances()[s.a.url]!.balance >= 6 && ks.balances()[s.b.url]!.balance >= 6, 15_000), JSON.stringify(ks.balances()));
    for (const g of s.agents) await g.flush();
    assert.equal(s.agents.reduce((x, g) => x + g.stats.owedNow, 0), 0, 'collected, so no longer held');
  });

  it('go on at one while the other is away, and refuse terms that name a mint they do not take', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setUp(clean);
    s.a.instead = () => [502, 'Bad gateway'];
    assert.equal(await s.buy(s.b.url, 0), true);
    // Restarted meanwhile, and with the other named first: still there, with what each holds at its own mint.
    await s.agents[0]!.flush();
    await s.agents[0]!.close();
    const again = await s.start(0, [s.b.url, s.a.url]);
    const info = (await (await fetch(`${again.url}/release/info`)).json()) as { mint: string; mints: string[] };
    assert.deepEqual(info.mints, [s.b.url]);
    s.a.instead = undefined;
    await again.flush();
    assert.ok(await until(async () => ((await (await fetch(`${again.url}/release/info`)).json()) as { mints: string[] }).mints.length === 2), 'the other mint is back');

    const sk = newSk();
    const wrong: ReleaseTerms = { ...s.terms, agents: s.terms.agents.map((x, i) => (i === 1 ? { ...x, mints: [s.a.url, s.c.url] } : x)) };
    const r = await entrustShares(s.agents[1]!.url, keyReleaseEvent(wrong, sk), ['aa'], sk);
    assert.equal(r.status, 400);
    assert.match(await r.text(), /takes sat from/);
  });
});

describe('a watchtower at two mints', { skip: noMint, timeout: 120_000 }, () => {
  for (const which of ['both', 'both, checked', 'the first alone'] as const)
    it(`watches at ${which}: ${which === 'both' ? 'closes a channel at the second while its key server is down' : which === 'both, checked' ? 'if the key server looked just before it went down, it collects by the time the channel ends' : 'is told nothing, and paid nothing, for channels at the second'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
      const out = await dirFor(clean);
      const tower = await startWatchtower({ name: 'T', dir: join(out, 'tower'), mintUrl: a.url, mints: which !== 'the first alone' ? [b.url] : [], fee: 1, checkMs: 300 });
      clean.add(() => tower.close());
      const v = makeVideo({ segments: 16, bytes: 16, price: 8 });
      await putVideo(out, v);
      const [sk, accountSk] = [newSecpKey().sk, newSecpKey().sk];
      const log: string[] = [];
      // (How often it asks the mint about channels paid since: one it has asked about is asked about again when it is about to end.)
      const start = (checkMs = 3_600_000, checkOutputsMs = 3_600_000) => startKeyServer({ outDir: out, mintUrl: a.url, mints: [b.url], stateFile: join(out, 'ks.db'), log: (m) => void log.push(m), channels: { privkey: sk, checkMs, sweepDelaySec: [0, 0], checkOutputsMs, watchtower: { url: tower.url, accountSk, idleSec: 0, everyMs: 3_600_000, leadSec: 1790 } } });
      const ks = await start();
      let closed = false;
      clean.add(() => (closed ? undefined : ks.close()));
      const w = await funded(b.url, 600);
      // (Its fee is paid from what the key server holds at that mint.)
      for (let i = 0; i < 3; i++) assert.equal((await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': (await w.pay(8)).token } })).status, 200);
      const before = ks.balances()[b.url]!.balance;
      const payer = await ChannelPayer.load(w);
      for (let i = 3; i < 11; i++) assert.equal((await payer.buy(ks.url, `${ks.url}/content/${v.manifest.contentId}/key/${i}`, 8, { capacity: 128, lifetime: 1800 })).res.status, 200);
      await ks.uploadToTower();
      if (which === 'the first alone') {
        assert.equal(tower.stats.watching, 0);
        assert.equal(ks.balances()[b.url]!.balance, before, 'nothing paid');
        assert.ok(log.some((m) => /does not watch channels at/.test(m)), log.join('\n'));
        return;
      }
      assert.equal(tower.stats.watching, 1, log.join('\n'));
      if (which === 'both, checked') await ks.checkChannelOutputs();
      await ks.close();
      closed = true;
      const until0 = now() + 30;
      while (!tower.stats.submitted && now() < until0) await sleep(200);
      assert.equal(tower.stats.submitted, 1, 'closed at its own mint');
      const back = await start(500, 1000);
      clean.add(() => back.close());
      if (which === 'both, checked') {
        await sleep(3000);
        assert.ok(back.balances()[b.url]!.balance < before, 'control: not asked about yet');
        const real = Date.now;
        clean.add(() => void (Date.now = real));
        Date.now = () => real() + 1_740_000; // (less than a minute before the end)
      }
      assert.ok(await until(() => back.balances()[b.url]!.balance >= before + 55, 20_000), `64 sat were paid by channel: ${before} before, ${back.balances()[b.url]!.balance} now\n${log.slice(-5).join('\n')}`);
    });
});
