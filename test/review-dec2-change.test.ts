/**
 * Review round 2 of item 6 (f639f59): the viewer sweeps its change 10 min to
 * 12 h after the close (ChannelPayer state 'change'; the app's scheduler runs
 * the sweeps, sweepsBy 'caller'). Each test asserts what should hold, so it
 * fails on the finding it is named after.
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { memoryStore } from './linkability-model.ts';
import { scheduleChecks, type CheckCoordination, type CheckState } from '../src/web/give-away.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const MIN = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('review-dec2: the viewer sweeping its change later (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec2-change-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec2-change' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  /** One viewing of 3 keys on a 16-sat channel (scope `scope`), settled at its end: 13 sat of change wait. */
  async function view(payer: ChannelPayer, scope: string) {
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return payer.settle(undefined, { scope });
  }
  async function payerWith(store = memoryStore(), opts: ChannelPayerOptions = { sweepsBy: 'caller' }) {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    return { wallet, store, payer: await ChannelPayer.load(wallet, store, opts) };
  }
  const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;

  it('a change sweep found again after a crash is not counted twice: proofs restored from the mint may have been spent since (adopt, not add)', async () => {
    const { wallet, store, payer } = await payerWith();
    const r = await view(payer, 'v');
    assert.equal(r.later, 13);
    const id = payer.list()[0]!.channelId;
    // The page goes between the wallet storing the swept proofs and the channel record's removal (a crash, a killed
    // renderer, a site server killed between its two file writes): the record's removal is lost.
    const remove = store.entries.remove;
    store.entries.remove = (k: string) => (k === id ? undefined : remove(k));
    const before = wallet.balance;
    const s = await payer.sweepChange(id);
    store.entries.remove = remove;
    assert.equal(s.done, true);
    assert.equal(wallet.balance - before, s.returned, `swept ${s.returned} sat`);
    // The viewer then spends everything (pays keys, returns it to a vault): the swept proofs are spent at the mint.
    const elsewhere = await ViewerWallet.open(MINT);
    await elsewhere.receive(await wallet.withdraw());
    assert.equal(wallet.balance, 0);
    // The next page finds the record still waiting and sweeps it: SpilmanSender.sweep restores its kept outputs
    // (NUT-09) and sweepOne adds them as fresh (w.add), though they were spent above.
    const next = await ChannelPayer.load(wallet, store, { sweepsBy: 'caller' });
    assert.deepEqual(next.list().map((c) => c.state), ['change'], 'the record is back as waiting');
    const again = await next.sweepChange(id);
    const states = proofsOf(wallet).length ? await wallet.wallet.checkProofsStates(proofsOf(wallet)) : [];
    const spentHeld = states.filter((x) => x.state === 'SPENT').length;
    assert.deepEqual(
      { balance: wallet.balance, spentHeld },
      { balance: 0, spentHeld: 0 },
      `after the second sweep (done ${again.done}, returned ${again.returned}) the wallet shows ${wallet.balance} sat in ${proofsOf(wallet).length} proofs, ${spentHeld} of them already spent at the mint: change counted twice`,
    );
  });

  it('a return visit sweeps at most one viewing’s overdue change (two in one sitting let the key server with the mint tie those viewings together)', async () => {
    // Visit 1: two viewings finish; the page goes before either change is due (here 1 s; in the app 10 min to 12 h,
    // and most visits are shorter than that).
    const store = memoryStore();
    const { wallet, payer } = await payerWith(store, { sweepsBy: 'caller', changeDelaySec: [1, 1] });
    await view(payer, 'A');
    await view(payer, 'B');
    await sleep(1500);
    // Visit 2: the app's payer (sweepsBy 'caller') gives overdue change no fresh delay (the Node payer does, "so a
    // restart does not sweep them together"): both are due as the page loads.
    const visit2 = await ChannelPayer.load(wallet, store, { sweepsBy: 'caller' });
    const dueAtLoad = visit2.changeDue();
    const node = await ChannelPayer.load(wallet, memoryStoreCopy(store), {});
    const nodeDue = node.changeDue();
    // The page scheduler over two hours of that visit (its gaps are random: 2-15 min, then 10-40 min or more), with no viewing (a fake payer listing what the real one reported).
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const swept: number[] = [];
    try {
      const due = new Set(dueAtLoad);
      const fake = {
        givenDue: () => [],
        changeDue: () => [...due],
        sweepChange: async (id: string) => {
          swept.push(Date.now());
          due.delete(id);
          return { returned: 12, done: true };
        },
      } as unknown as ChannelPayer;
      const t0 = Date.now();
      const stop = scheduleChecks(() => [fake], { busy: () => false, enabled: () => false, shared: memoryShared() });
      for (let t = 0; t < 120 * MIN; t += 10_000) {
        mock.timers.tick(10_000);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      stop();
      const at = swept.map((x) => `${((x - t0) / MIN).toFixed(1)} min`);
      assert.ok(
        swept.length <= 1,
        `due at load: app ${dueAtLoad.length} of 2 (Node payer: ${nodeDue.length}); two hours of an idle return visit swept ${swept.length} viewings' change, at ${at.join(' and ')} after the page loaded, both closed in an earlier visit: the key server with the mint sees A's and B's sweeps in one sitting`,
      );
    } finally {
      mock.timers.reset();
    }
  });

  it('a closed channel kept for its later sweep keeps only what the sweep needs on the device (not whose key server, which viewing, or how much was bought)', async () => {
    const { store, payer } = await payerWith();
    await view(payer, 'v');
    const [json] = [...store.entries.all().values()];
    const rec = JSON.parse(json!) as Record<string, unknown>;
    assert.equal(rec.state, 'change');
    const kept = ['keyServer', 'scope', 'used', 'balance'].filter((k) => k in rec).map((k) => `${k}: ${JSON.stringify(rec[k])}`);
    assert.deepEqual(kept, [], `kept on the device until the sweep (10 min to 12 h, or the next visit): ${kept.join(', ')}`);
  });
});

/** A copy of a memoryStore's channel entries (for a second payer that must not touch the first's store). */
function memoryStoreCopy(src: ReturnType<typeof memoryStore>) {
  const s = memoryStore();
  for (const [k, d] of src.entries.all()) s.entries.set(k, d);
  return s;
}

/** The tabs' check coordination, in memory (one tab; the lock is always free). */
function memoryShared(): CheckCoordination {
  let state: CheckState = { last: 0, inFlight: [] };
  return {
    tryLock: async (fn) => fn(),
    read: () => structuredClone(state),
    write: (s) => void (state = structuredClone(s)),
    clear: () => void (state = { last: 0, inFlight: [] }),
  };
}
