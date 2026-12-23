/**
 * Audit 2026-12-22, check of round 3 (integrate at fd1d712):
 * docs/AUDIT-2026-12-22.md, "Round 3 check (fd1d712)".
 *
 * THESE TESTS FAIL ON PURPOSE on fd1d712: each one states what should hold
 * and shows, in its failure message, what happens instead. They change
 * nothing in src/.
 *
 * - A1: a channel whose change the mint already swept (the page went while
 *   the sweep was in flight) is settled again with the storage full: the
 *   wallet's adopt() meets StorageFull, drops the change, and the channel
 *   is forgotten (Q1's retire sees nothing held), so the change is lost.
 * - A2: a take-back that runs out of room part-way (storage full) leaves
 *   some of the operation's proofs stored and the operation still
 *   recorded; at the next load those proofs are spendable while the
 *   operation still sets its inputs aside, and a later take-back writes
 *   every proof of the operation again, also one spent in between: a spent
 *   proof comes back, for good.
 * - A3: a tab that loads while another tab's payment is at the mint, and
 *   checks an older interrupted operation first, takes the other tab's
 *   operation (finished meanwhile) for one left behind: from its snapshot
 *   of the records it writes that record back. The finished payment then
 *   shows as set aside, and "Take it back" writes its change again, spent
 *   or not.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

describe('audit: round 3 check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-audit-round3-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'round 3' });
  });
  after(async () => {
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });
  const keyUrl = (i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;

  it('A1: change the mint swept before the page went is not lost when the channel is settled again with the storage full', async () => {
    // A wallet and its channels over one quota, as one origin's localStorage (test/quota-store.ts).
    const q = new Quota();
    const ws = q.store();
    const cs = q.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(64);
    const p = await ChannelPayer.load(w, cs);
    assert.equal((await p.buy(ks.url, keyUrl(0), 1, { capacity: 16, lifetime: 3600 })).res.status, 200);

    // The viewer closes the channel; the page goes while the sweep of its change is at the mint: the
    // mint sweeps, but the wallet never gets the answer (modelled: the wallet's add never runs).
    let swept: Proof[] = [];
    (w as unknown as { add: (ps: Proof[]) => Promise<void> }).add = async (ps) => {
      swept = ps;
      throw new Error('the page went');
    };
    await p.settle();
    w.pageGone();
    p.pageGone();
    assert.ok(sum(swept) > 0, 'precondition: the mint swept the change');
    const rec = JSON.parse([...cs.m.values()][0]!) as { status: string; sweep_outputs?: unknown[] };
    assert.ok(rec.status === 'closed' && rec.sweep_outputs?.length, 'precondition: the channel is stored, closed by the key server, its sweep written down');

    // The next visit, with the origin's storage full (Q2's case). "Close all".
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs);
    const before = w2.balance + w2.unsavedBalance;
    let nut07 = 0;
    const check = w2.wallet.checkProofsStates.bind(w2.wallet);
    w2.wallet.checkProofsStates = ((ps: Proof[]) => (nut07++, check(ps))) as typeof check;
    q.full(300);
    await p2.settle();
    w2.wallet.checkProofsStates = check;
    const gained = w2.balance + w2.unsavedBalance - before;
    const channelKept = cs.m.size > 0 && [...cs.m.keys()].some((k) => k !== '!moved');
    const states = await w2.wallet.checkProofsStates(swept);
    const unspentAtMint = sum(swept.filter((_, i) => states[i]?.state === 'UNSPENT'));
    assert.deepEqual(
      { changeLost: channelKept ? 0 : unspentAtMint - gained },
      { changeLost: 0 },
      `change swept by the mint: ${sum(swept)} sat, unspent there: ${unspentAtMint}; back in the wallet (stored or held): ${gained}; channel kept: ${channelKept}; NUT-07 state checks during the settle: ${nut07}. settleNow takes an earlier sweep's proofs through adopt(), whose swap meets StorageFull (no room for its record); adopt() catches it, asks the mint about the proofs (NUT-07), meets StorageFull again, and drops them; then retire() finds nothing held and forgets the channel, the only record of the sweep's outputs`,
    );
  });

  it('A2: a take-back that ran out of room part-way does not, once completed, bring back a proof spent in between', async () => {
    // One store over a quota of its own (test/quota-store.ts).
    const q = new Quota();
    const st = q.store();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    // A payment whose result the page could not store before it went (Q2's case): the record stays.
    const native = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(MINT) && url.endsWith('/v1/swap')) q.limit = 0; // the room is taken while the swap is at the mint
      return native(input, init);
    }) as typeof fetch;
    try {
      await w.pay(20);
    } finally {
      globalThis.fetch = native;
    }
    assert.ok(w.unsavedBalance > 0, 'precondition: the change is held in the tab only');
    w.pageGone();
    q.limit = Infinity;

    // The next visit: the viewer takes it back, but the storage is nearly full (room for one proof's entry, not two).
    const a = await ViewerWallet.open(MINT, { store: st });
    assert.ok(a.interruptedBalance > 0, 'precondition: interrupted');
    const entry = Math.max(...[...st.m].filter(([k]) => k.startsWith('p:')).map(([k, v]) => k.length + v.length));
    q.full(Math.floor(entry * 1.5));
    await a.takeBackInterrupted();
    const partial = [...st.m.keys()].filter((k) => k.startsWith('p:')).length;
    assert.ok([...st.m.keys()].some((k) => k.startsWith('o:')), 'precondition: the operation is still recorded');

    // The visit after: the change proofs written part-way are spendable, the operation still set aside.
    q.limit = Infinity;
    const b = await ViewerWallet.open(MINT, { store: st });
    const shown = b.balance + b.interruptedBalance;
    // The viewer spends everything spendable (a withdrawal, redeemed by someone else).
    const token = await b.withdraw();
    const other = await ViewerWallet.open(MINT);
    await other.receive(token);
    // Then takes the payment back again, with room now.
    await b.takeBackInterrupted();

    // The next load.
    const c = await ViewerWallet.open(MINT, { store: st });
    const held = (c as unknown as { proofs: Proof[] }).proofs;
    const states = await c.wallet.checkProofsStates(held);
    const spent = held.filter((_, i) => states[i]?.state === 'SPENT');
    assert.deepEqual(
      { spentProofsInWallet: spent.length, balanceOverstatedBy: sum(spent) },
      { spentProofsInWallet: 0, balanceOverstatedBy: 0 },
      `the first take-back stored ${partial} proof entries before the quota stopped it, and left the operation recorded; the next load counted them spendable (balance + set aside shown: ${shown}) while the operation still set its inputs aside; once they were spent, the second take-back (settleOp) wrote every proof the mint signed for the operation whose entry was missing, the spent ones too`,
    );
  });

  it('A3: a tab that loads while another tab finishes a payment does not take that payment for one left behind', async () => {
    const q = new Quota();
    const st = q.store();
    const ops = () => [...st.m.keys()].filter((k) => k.startsWith('o:'));
    const native = globalThis.fetch;
    const onSwap = (hook: () => Promise<void> | void) =>
      (globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith(MINT) && url.endsWith('/v1/swap')) await hook();
        return native(input, init);
      }) as typeof fetch);
    // An earlier page left a payment unfinished (Q2's case): one interrupted operation, waiting for "Take it back".
    const w0 = await ViewerWallet.open(MINT, { store: st });
    await w0.topUp(200);
    onSwap(() => void (q.limit = 0));
    try {
      await w0.pay(20);
    } finally {
      globalThis.fetch = native;
    }
    w0.pageGone();
    q.limit = Infinity;
    const [older] = ops();
    assert.ok(older, 'precondition: an interrupted operation');

    // Tab A pays per key; its swap is at the mint when tab B loads.
    const a = await ViewerWallet.open(MINT, { store: st });
    let release!: () => void;
    const atMint = new Promise<void>((r) => (release = r));
    let arrived!: () => void;
    const reached = new Promise<void>((r) => (arrived = r));
    onSwap(async () => (arrived(), await atMint));
    const paying = a.pay(10);
    await reached;
    globalThis.fetch = native;
    const live = ops().find((k) => k !== older)!;
    assert.ok(live, "precondition: A's payment is written down");
    // B checks the older record first (Web Locks, one request each); A's answer arrives meanwhile.
    const locks = navigator.locks;
    const request = locks.request.bind(locks);
    (locks as unknown as { request: unknown }).request = (async (name: string, ...rest: unknown[]) => {
      if (name === `ppk-op:${older.slice(2)}`) {
        release();
        await paying;
      }
      return (request as (...x: unknown[]) => Promise<unknown>)(name, ...rest);
    }) as unknown;
    let b: ViewerWallet;
    try {
      b = await ViewerWallet.open(MINT, { store: st });
    } finally {
      (locks as unknown as { request: unknown }).request = request;
    }
    const afterLoad = ops();

    // A goes on paying from its change (here: all of it, redeemed by someone else); later the viewer
    // takes back what is shown as set aside.
    await (await ViewerWallet.open(MINT)).receive(await a.withdraw());
    const c = await ViewerWallet.open(MINT, { store: st });
    const shownAside = c.interruptedBalance;
    await c.takeBackInterrupted();
    const d = await ViewerWallet.open(MINT, { store: st });
    const held = (d as unknown as { proofs: Proof[] }).proofs;
    const states = await d.wallet.checkProofsStates(held);
    const spent = held.filter((_, i) => states[i]?.state === 'SPENT');
    assert.deepEqual(
      { aFinishedRecordBack: afterLoad.includes(live), spentProofsInWallet: spent.length },
      { aFinishedRecordBack: false, spentProofsInWallet: 0 },
      `${sum(spent)} sat of spent proofs in the wallet. Records after B's load: ${afterLoad.length} (the older one, and A's: ${afterLoad.includes(live)}); B took A's finished payment for interrupted: ${b.interruptedBalance} sat set aside there; the next load showed ${shownAside} sat set aside. ViewerWallet.open reads every record once (readOps), then asks each one's lock in turn; A's payment finished between the two, its lock was free, and B wrote its stale copy back ("its room is let go of"). "Take it back" then wrote that payment's change again, which A had spent`,
    );
  });
});
