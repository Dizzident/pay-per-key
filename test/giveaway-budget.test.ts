/**
 * Fix for the audit of 2026-12-22, F5 (docs/AUDIT-2026-12-22.md): at
 * pagehide, only channels with something left in them are given away,
 * newest first, and the bodies sent stay within the page's keepalive budget
 * (second copies dropped before any channel). Full channels are forgotten
 * with nothing sent.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { GiveAway, KEEPALIVE_BUDGET, directPrepare, type Prepare } from '../src/web/give-away.ts';
import { memoryStore } from './linkability-model.ts';

/** A viewing with `n` channels (oldest first), `left` of each, and copies of `size` bytes; `add` opens more. */
function viewing(n: number, size: number, left: (i: number) => number = () => 1) {
  const ids: string[] = [];
  const add = (k: number) => {
    for (let i = 0; i < k; i++) ids.push(ids.length.toString(16).padStart(64, '0'));
  };
  add(n);
  const sent: string[] = [];
  const gone = new Map<string, boolean>();
  const payer = {
    giveAwayRequest: (id: string) => [`http://ks/channel/${id}/close`, { method: 'POST', body: id }],
    giveUp: (id: string, keep = false) => void gone.set(id, keep),
  };
  const session = { viewingChannels: () => ids.filter((id) => !gone.has(id)).map((channelId) => ({ channelId, payer, left: left(ids.indexOf(channelId)) })) };
  const prepare: Prepare = async (_url, init) => ({ size, send: () => void sent.push(String(init.body)) });
  return { ids, sent, gone, add, ga: new GiveAway(session as never, prepare) };
}

describe('give-aways at pagehide: what goes, within the keepalive budget', () => {
  it('two copies each while they fit', async () => {
    const v = viewing(3, 1079);
    await v.ga.arm();
    assert.equal(v.ga.fire(), 3);
    assert.equal(v.sent.length, 6);
    assert.deepEqual([...v.gone.keys()].sort(), [...v.ids].sort(), 'all forgotten');
  });

  it('second copies are dropped before any channel, newest channels keep theirs', async () => {
    const v = viewing(40, 1079);
    await v.ga.arm();
    assert.equal(v.ga.fire(), 40, 'every channel goes');
    const fit = Math.floor(KEEPALIVE_BUDGET / 1079);
    assert.equal(v.sent.length, fit, `as many copies as the budget holds (${fit})`);
    assert.ok(v.sent.length * 1079 <= 64 * 1024);
    const twice = v.ids.filter((id) => v.sent.filter((s) => s === id).length === 2);
    assert.deepEqual(twice, v.ids.slice(40 - (fit - 40)), 'the newest have two copies');
  });

  it('a channel that does not fit at all stays on the device (for "Close all"), the oldest first', async () => {
    const v = viewing(60, 1079);
    await v.ga.arm();
    const fit = Math.floor(KEEPALIVE_BUDGET / 1079);
    assert.equal(v.ga.fire(), fit);
    assert.equal(v.sent.length, fit, 'one copy each');
    assert.deepEqual(v.ids.filter((id) => !v.gone.has(id)), v.ids.slice(0, 60 - fit), 'the oldest stay');
  });

  it('full channels are forgotten with nothing sent; only those with something left go', async () => {
    const v = viewing(5, 1079, (i) => (i === 4 ? 3 : 0));
    await v.ga.arm();
    assert.equal(v.ga.fire(), 1);
    assert.deepEqual(v.sent, [v.ids[4], v.ids[4]], 'two copies of the one with something left');
    assert.equal(v.gone.size, 5, 'all forgotten');
    assert.ok([...v.gone.values()].every((keep) => !keep));
  });

  it('a second fire() (freeze, then pagehide) counts what the first may still have in flight', async () => {
    const v = viewing(40, 1079);
    await v.ga.arm();
    assert.equal(v.ga.fire(), 40);
    const first = v.sent.length;
    v.add(1); // the page was thawed and opened one more channel
    await v.ga.arm();
    assert.equal(v.ga.fire(), 0, 'no room left: the first fire is still in flight');
    assert.equal(v.sent.length, first);
    assert.equal(v.gone.has(v.ids[40]!), false, 'the new channel stays on the device');
  });
});

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('full channels at pagehide (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-giveaway-full-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    // 40 one-second segments at 1 sat: 37 keys take three channels of 16 keys each (every channel holds 16 keys, CHANNELS.md "Amounts and denominations").
    video = await packageContent({ generateSeconds: 40, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'full channels' });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const keep of [false, true])
    it(`a long viewing cut short gives away only its last channel; the full ones are forgotten${keep ? ' (opt-in check: only the last is kept for it)' : ''}`, async () => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(80);
      const payer = await ChannelPayer.load(wallet, memoryStore());
      const s = new KeySession({ ...video.signed.manifest, keyServer: ks.url }, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 1000, mode: 'channel', channels: payer, onEvent: () => undefined });
      for (let i = 0; i < 37; i++) await s.buyKey(i);
      const listed = s.viewingChannels();
      assert.deepEqual(listed.map((c) => c.left), [0, 0, 11]);
      const sent: string[] = [];
      const counting: Prepare = async (url, init) => {
        const p = (await directPrepare(url, init))!;
        return { size: p.size, send: () => (sent.push(url), p.send()) };
      };
      const ga = new GiveAway(s, counting, { keep: () => keep });
      await ga.arm();
      assert.equal(ga.fire(), 1);
      const last = listed[2]!.channelId;
      assert.deepEqual(sent, [`${ks.url}/channel/${last}/close`, `${ks.url}/channel/${last}/close`], 'two copies, of the last channel only');
      assert.deepEqual(
        payer.list().map((c) => [c.channelId, c.state]),
        keep ? [[last, 'given']] : [],
        keep ? 'only the channel with change in it is kept for the check' : 'nothing kept',
      );
      let st: { closed: { balance: number } | null } = { closed: null };
      for (let i = 0; i < 50 && !st.closed; i++) {
        st = (await (await fetch(`${ks.url}/channel/${last}`)).json()) as typeof st;
        if (!st.closed) await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(st.closed?.balance, 16, 'closed at its whole capacity');
      for (const c of listed.slice(0, 2)) {
        const full = (await (await fetch(`${ks.url}/channel/${c.channelId}`)).json()) as { closed: unknown; balance: number; capacity: number };
        assert.deepEqual([full.closed, full.balance], [null, full.capacity], 'a full channel: left for the key server to close, at its capacity');
      }
    });
  it('RS4: a full channel whose last payment got no answer is given away, not forgotten (the receiver may not have that payment)', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, memoryStore());
    const want = { capacity: 2, lifetime: 3600, scope: 'rs4' };
    await payer.pay(ks.url, 1, want); // the first key's payment (its answer does not matter here)
    // The last key: its request fails on the way (no answer). The channel is full by the payer's count.
    await assert.rejects(payer.buy(ks.url, 'http://127.0.0.1:1/key', 1, want));
    const id = payer.openIn('rs4')[0]!;
    assert.equal(payer.list()[0]!.used, 2, 'full by the payer’s count');
    assert.equal(payer.valueLeft(id), 1, 'but the last payment may not have arrived');
    const sent: string[] = [];
    const counting: Prepare = async (url, init) => {
      const p = (await directPrepare(url, init))!;
      return { size: p.size, send: () => (sent.push(url), p.send()) };
    };
    const ga = new GiveAway({ viewingChannels: () => [{ channelId: id, payer, left: payer.valueLeft(id) }] } as never, counting);
    await ga.arm();
    assert.equal(ga.fire(), 1, 'given away');
    let st: { closed: { balance: number } | null } = { closed: null };
    for (let i = 0; i < 50 && !st.closed; i++) {
      st = (await (await fetch(`${ks.url}/channel/${id}`)).json()) as typeof st;
      if (!st.closed) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(st.closed?.balance, 2, 'the key server closed it at its capacity: the creator is paid the key whose payment got no answer');
  });
});
