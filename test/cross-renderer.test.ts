/**
 * Audit 2026-12-22, round 3 (A3, and two take-backs at once), across
 * renderers: tabs in two renderer processes share the browser's Web Locks,
 * but each reads its own copy of localStorage, which another tab's writes
 * reach only later (test/renderers.ts). A lock gives a tab the record's
 * operation to itself, not a fresh copy of storage: what it reads under the
 * lock may still be from before the last holder's writes. So:
 *
 * - a load that decides an operation was left behind writes nothing that
 *   could bring a finished one back (its room is a separate entry, and is
 *   only removed);
 * - a take-back waits, under the lock, for the writes already on their way
 *   before it reads, so it neither asks the mint about an operation another
 *   tab finished nor writes back what that tab spent since.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Proof } from '@cashu/cashu-ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { Origin, type Tab } from './renderers.ts';
import { holdLock } from '../src/lib/viewing-lock.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const KEY = 'ppk-wallet';
/** How long after a write another renderer's copy gets it, here (Chromium: about a millisecond, more if that tab is busy). */
const LATE_MS = 100;

const records = (o: Origin) => [...o.shared.keys()].filter((k) => k.startsWith(`${KEY}#o:`));
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch to the mint through hooks (by path end), and a count of restores (NUT-09). */
function mintHooks(hooks: Record<string, (go: () => Promise<Response>) => Promise<Response>> = {}) {
  const native = globalThis.fetch;
  const count = { restores: 0 };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(MINT) && url.endsWith('/v1/restore')) count.restores++;
    const hook = url.startsWith(MINT) ? Object.entries(hooks).find(([p]) => url.endsWith(p))?.[1] : undefined;
    return hook ? hook(() => native(input, init)) : native(input, init);
  }) as typeof fetch;
  return { count, restore: () => void (globalThis.fetch = native) };
}

/** The other renderers get every write waiting for them, LATE_MS from now. */
const lateFor = (...tabs: Tab[]) => setTimeout(() => tabs.forEach((t) => t.deliver(Infinity)), LATE_MS);

/** A fresh load (a new tab, once every write has arrived) that takes back what it finds: records found, restores asked, spent proofs held after. */
async function nextLoad(o: Origin) {
  o.settle();
  const found = records(o).length;
  const w = await ViewerWallet.open(MINT, { store: o.tab().store(KEY) });
  const n = mintHooks();
  try {
    await w.takeBackInterrupted();
  } finally {
    n.restore();
  }
  const states = await w.wallet.checkProofsStates(proofsOf(w));
  return { recordsNextLoad: found, restoresNextLoad: n.count.restores, spentProofs: states.filter((s) => s.state === 'SPENT').length };
}

/** A store over a tab's copy with only the first `n` of the writes waiting for it applied (a load at that point). */
function storeAt(t: Tab, n: number): ProofStore {
  const m = new Map(t.copy);
  for (const [k, v] of t.inbox.slice(0, n)) v === null ? m.delete(k) : m.set(k, v);
  const prefix = `${KEY}#`;
  return {
    load: async () => m.get(KEY) ?? null,
    save: async (d) => void (d ? m.set(KEY, d) : m.delete(KEY)),
    entries: {
      all: () => new Map([...m].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])),
      get: (id) => m.get(prefix + id) ?? null,
      set: (id, d) => void m.set(prefix + id, d),
      remove: (id) => void m.delete(prefix + id),
    },
  };
}

describe('two renderers, one lock manager (audit round 3, A3 and take-backs; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a tab whose copy does not have a finished payment\'s writes yet, loading as it finishes: it brings nothing of it back, and asks the mint nothing', async () => {
    const o = new Origin();
    const tA = o.tab();
    const a = await ViewerWallet.open(MINT, { store: tA.store(KEY) });
    await a.topUp(100);
    // A's payment is at the mint; B's renderer starts now (its copy has A's record), A's writes reach it late.
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const m = mintHooks({ '/v1/swap': async (go) => (await held, go()) });
    let tB: Tab;
    try {
      const paying = a.pay(10);
      while (!records(o).length) await sleep(5);
      tB = o.tab();
      answer();
      await paying;
    } finally {
      m.restore();
    }
    assert.equal(records(o).length, 0, 'precondition: A finished, its record gone');
    assert.ok(tB.inbox.length > 0, 'precondition: B has not got A\'s writes yet');
    const n = mintHooks();
    let b: ViewerWallet;
    try {
      b = await ViewerWallet.open(MINT, { store: tB.store(KEY) }); // its lock is free: A is done
      tB.deliver(Infinity);
      await a.withdraw().then((t) => ViewerWallet.open(MINT).then((x) => x.receive(t))); // A spends everything, its change too
      tB.deliver(Infinity);
      await b.takeBackInterrupted();
    } finally {
      n.restore();
    }
    assert.deepEqual(
      { ...(await nextLoad(o)), restoresAtTheMint: n.count.restores, setAsideInB: b.interruptedBalance },
      { recordsNextLoad: 0, restoresNextLoad: 0, spentProofs: 0, restoresAtTheMint: 0, setAsideInB: 0 },
    );
  });

  it('two take-backs of one interrupted payment in two renderers: the second, whose copy does not have the first\'s writes yet, asks the mint nothing and writes nothing back', async () => {
    const o = new Origin();
    const tA = o.tab();
    const a = await ViewerWallet.open(MINT, { store: tA.store(KEY) });
    await a.topUp(100);
    // A payment whose answer is lost, the mint not answering after: left recorded; the page goes.
    const m = mintHooks({
      '/v1/swap': async (go) => (await go(), Promise.reject(new TypeError('fetch failed (the answer was lost)'))),
      '/v1/restore': () => Promise.reject(new TypeError('fetch failed')),
    });
    try {
      await assert.rejects(a.pay(20));
    } finally {
      m.restore();
    }
    a.pageGone();
    assert.equal(records(o).length, 1, 'precondition: left behind');
    o.settle();
    const tB = o.tab();
    const tC = o.tab();
    const b = await ViewerWallet.open(MINT, { store: tB.store(KEY) });
    const c = await ViewerWallet.open(MINT, { store: tC.store(KEY) });
    assert.ok(b.interruptedBalance > 0 && c.interruptedBalance > 0, 'precondition: both show it');
    o.settle();
    // B takes it back, then spends everything; C's copy gets those writes late.
    assert.ok((await b.takeBackInterrupted()) > 0);
    await b.withdraw().then((t) => ViewerWallet.open(MINT).then((x) => x.receive(t)));
    const n = mintHooks();
    try {
      lateFor(tC);
      await c.takeBackInterrupted();
    } finally {
      n.restore();
    }
    assert.deepEqual({ ...(await nextLoad(o)), restoresAtTheMint: n.count.restores }, { recordsNextLoad: 0, restoresNextLoad: 0, spentProofs: 0, restoresAtTheMint: 0 });
  });

  it('a tab whose copy has only part of another renderer\'s finished payment, from its record on: at no point does it count a spent proof as spendable', async () => {
    const o = new Origin();
    const tA = o.tab();
    const a = await ViewerWallet.open(MINT, { store: tA.store(KEY) });
    await a.topUp(100);
    o.settle();
    const tB = o.tab();
    await a.pay(10);
    // A's writes, in order, as they reach B: the record, then what finishing the payment writes and removes.
    const writes = tB.inbox.map(([k, v]) => `${v === null ? '-' : '+'}${k.slice(KEY.length + 1, KEY.length + 3)}`);
    const first = tB.inbox.findIndex(([k, v]) => k.startsWith(`${KEY}#o:`) && v !== null);
    assert.ok(first >= 0, 'precondition: the payment was written down');
    const stale: number[] = [];
    for (let k = first + 1; k <= tB.inbox.length; k++) {
      const b = await ViewerWallet.open(MINT, { store: storeAt(tB, k) });
      const states = await b.wallet.checkProofsStates(proofsOf(b));
      if (states.some((x) => x.state === 'SPENT')) stale.push(k);
    }
    assert.deepEqual(stale, [], `loads after which B counts a spent proof as spendable, of A's writes ${writes.join(' ')}`);
  });

  /** A store over a tab's copy whose proof writes fail while `full.on` (no room for them). */
  const fullFor = (t: Tab, full: { on: boolean }): ProofStore => {
    const st = t.store(KEY);
    const e = st.entries!;
    return {
      ...st,
      entries: {
        ...e,
        set: (id, d) => {
          if (full.on && id.startsWith('p:')) throw Object.assign(new Error('the quota has been exceeded'), { name: 'QuotaExceededError' });
          e.set(id, d);
        },
      },
    };
  };
  /** A payment whose answer is lost, the mint not answering after: left recorded, and the page goes. */
  const leftBehind = async (a: ViewerWallet) => {
    const m = mintHooks({
      '/v1/swap': async (go) => (await go(), Promise.reject(new TypeError('fetch failed (the answer was lost)'))),
      '/v1/restore': () => Promise.reject(new TypeError('fetch failed')),
    });
    try {
      await assert.rejects(a.pay(20));
    } finally {
      m.restore();
    }
    a.pageGone();
  };
  /** Rooms (r:) without their record (o:) in a copy of storage. */
  const orphans = (m: Map<string, string>) => [...m.keys()].filter((k) => k.startsWith(`${KEY}#r:`) && !m.has(`${KEY}#o:${k.slice(KEY.length + 3)}`));

  it('no copy of storage, at any point of the writes, shows a room without its record: a payment finished, one left behind and taken back in another renderer, a take-back whose writes fail (item 8)', async () => {
    const o = new Origin();
    const seen = o.tab(); // gets every write, in the order the browser applied them
    const tA = o.tab();
    const a = await ViewerWallet.open(MINT, { store: tA.store(KEY) });
    await a.topUp(100);
    await a.pay(10);
    await leftBehind(a);
    const tB = o.tab();
    const full = { on: true };
    const b = await ViewerWallet.open(MINT, { store: fullFor(tB, full) });
    assert.ok(b.interruptedBalance > 0, 'precondition: left behind');
    assert.equal(await b.takeBackInterrupted(), 0, 'precondition: no room for its proofs');
    full.on = false;
    assert.ok((await b.takeBackInterrupted()) > 0);
    const writes = seen.inbox.map(([k, v]) => `${v === null ? '-' : '+'}${k.slice(KEY.length + 1, KEY.length + 3)}`);
    assert.ok(writes.join(' ').includes('-r: +r:'), `precondition: a take-back put its room back, of ${writes.join(' ')}`);
    const bad: number[] = [];
    const m = new Map(seen.copy);
    seen.inbox.forEach(([k, v], i) => {
      v === null ? m.delete(k) : m.set(k, v);
      if (orphans(m).length) bad.push(i + 1);
    });
    assert.deepEqual(bad, [], `points at which a copy shows a room without its record, of the writes ${writes.join(' ')}`);
  });

  it('a take-back acting on a copy behind another renderer\'s, whose writes then fail, puts back a room whose record is gone: the next load frees it (item 8)', async () => {
    const o = new Origin();
    const tA = o.tab();
    const a = await ViewerWallet.open(MINT, { store: tA.store(KEY) });
    await a.topUp(100);
    await leftBehind(a);
    o.settle();
    const tB = o.tab();
    const tC = o.tab();
    tC.noFinished = true; // (a browser whose IndexedDB fails: with it, C knows that B is done and writes nothing)
    const full = { on: true };
    const b = await ViewerWallet.open(MINT, { store: tB.store(KEY) });
    const c = await ViewerWallet.open(MINT, { store: fullFor(tC, full) });
    o.settle();
    // B takes it back; C's copy does not get B's writes (B4), and C has no room for the proofs.
    assert.ok((await b.takeBackInterrupted()) > 0);
    await c.takeBackInterrupted();
    assert.equal(orphans(o.shared).length, 1, 'precondition: a room without its record, as the auditor suspected');
    o.settle();
    await ViewerWallet.open(MINT, { store: o.tab().store(KEY) });
    assert.deepEqual(orphans(o.shared), [], 'freed by the next load');
  });

  it('a room without its record is freed at load only when no tab holds its operation\'s lock (item 8)', async () => {
    const o = new Origin();
    const op = 'ab'.repeat(12);
    o.shared.set(`${KEY}#r:${op}`, '.'.repeat(700));
    const release = await holdLock(`ppk-op:${op}`);
    await ViewerWallet.open(MINT, { store: o.tab().store(KEY) });
    assert.equal(orphans(o.shared).length, 1, 'kept: its tab may still free it itself');
    release?.();
    await ViewerWallet.open(MINT, { store: o.tab().store(KEY) });
    assert.deepEqual(orphans(o.shared), [], 'freed');
  });
});
