/**
 * Round 9 (audit round 8 check: E1, E2, E3; test/audit-round8.test.ts has
 * the auditor's three). These cover the paths around them:
 * - the take-back of a top-up left behind, whose outputs another copy of
 *   the words then had signed (D2 at the take-back), claims on random
 *   outputs: it shows the mint none of the other copy's operations next to
 *   the quote, however far ahead that copy is (on 615fe95 it claimed on
 *   the next counters, which the other copy had used too);
 * - a paid top-up with room for its record but not for the room its
 *   proofs need: the record is kept, so a tab closed before there is room
 *   loses nothing; the next load claims it (on 615fe95 the record was
 *   removed and the claim went on unrecorded).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const kv = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));
const methodOf = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

describe('round 9 (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a top-up left behind, whose counters another copy of the words then used: the take-back shows the mint none of that copy\'s operations', { timeout: 120_000 }, async () => {
    const words = newMnemonic();
    const c1 = kvCounters(kv(), 'vault:counter:');
    const one = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, c1) });
    await one.topUp(100);
    const c2 = kvCounters(kv(), 'vault:counter:');
    const store = new Quota().store();
    const open = () => ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, c2) });
    const two = await open();
    await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
    const before = two.balance;
    // The second device's top-up never reaches the mint, and the restore gets no answer either: its record is left.
    const native = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      if (methodOf(input, init) === 'POST' && (url.endsWith('/v1/mint/bolt11') || url.endsWith('/v1/restore'))) throw new TypeError('the network failed');
      return native(input, init);
    }) as typeof fetch;
    try {
      await two.topUp(64).catch(() => undefined);
    } finally {
      globalThis.fetch = native;
    }
    two.pageGone();
    // Meanwhile the first device tops up 4 times, on the same counters and past them.
    for (let i = 0; i < 4; i++) await one.topUp(64);
    // The next load, and "Take it back": every mint request it sends, and the mint's answer.
    const later = await open();
    assert.equal(later.interruptedBalance, 64, 'left behind, set aside');
    const claims: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await native(input, init);
      if (methodOf(input, init) === 'POST' && urlOf(input).endsWith('/v1/mint/bolt11')) claims.push(res.ok ? 'minted' : (((await res.clone().json()) as { code?: number }).code === 11003 ? 'other copy' : `${res.status}`));
      return res;
    }) as typeof fetch;
    let back = 0;
    try {
      back = await later.takeBackInterrupted();
    } finally {
      globalThis.fetch = native;
    }
    const oneHas = new Set((one as unknown as { proofs: { secret: string }[] }).proofs.map((p) => p.secret));
    const shared = (later as unknown as { proofs: { secret: string }[] }).proofs.filter((p) => oneHas.has(p.secret)).length;
    assert.deepEqual(
      { linked: claims.filter((c) => c === 'other copy').length, back, gained: later.balance - before, setAside: later.interruptedBalance },
      { linked: 0, back: 64, gained: 64, setAside: 0 },
      `the take-back sent ${claims.length} mint requests: ${claims.join(', ') || 'none'}`,
    );
    assert.ok(shared <= 3, `holds ${shared} proofs the other copy holds (only the 100 both restored from the words: 3 proofs)`);
  });

  it('a paid top-up with room for its record but not its proofs: the record is kept, and a tab closed first loses nothing', { timeout: 60_000 }, async () => {
    const q = new Quota();
    const store = q.store();
    const w = await ViewerWallet.open(MINT, { store });
    // Records fit; nothing else does (the room kept beside a record, the proofs).
    const set = store.entries!.set;
    let full = true;
    store.entries!.set = (id: string, v: string) => {
      if (full && !id.startsWith('o:')) throw Object.assign(new Error('the quota has been exceeded'), { name: 'QuotaExceededError' });
      set(id, v);
    };
    const mq = await w.wallet.createMintQuoteBolt11(64);
    await w.claimQuote(mq.quote, 64);
    assert.equal(w.unsavedBalance, 64, 'held in the tab: no room for the proofs');
    // The tab closes before there is room.
    w.pageGone();
    full = false;
    const later = await ViewerWallet.open(MINT, { store });
    const shown = later.interruptedBalance;
    const back = await later.takeBackInterrupted();
    assert.deepEqual({ shown, back, balance: later.balance }, { shown: 64, back: 64, balance: 64 });
  });
});
