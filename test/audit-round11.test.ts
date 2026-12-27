/**
 * Audit 2026-12-22, check of round 11 (integrate at 68002a9):
 * docs/AUDIT-2026-12-22.md, "Round 11 check (68002a9)".
 *
 * THESE TESTS FAIL ON PURPOSE on 68002a9: each one states what should
 * hold and shows, in its failure message, what happens instead. They
 * change nothing in src/. Each passes on 0070e82 (round 10): round 11's.
 *
 * - H1, H1b (money: gone from the wallet; only another "Restore from
 *   words" finds it): G2's fix leaves what records set aside out of what
 *   restoreFromWords takes in, but not out of what it takes away. The proofs
 *   of a top-up that could not be stored (storage full: held in the tab,
 *   their record stored, or kept in the tab too, E3) are the record's own
 *   outputs. The scan finds them signed, so they are taken out of `held`;
 *   they are set aside, so they are not put back. The save that follows
 *   then has nothing left to write for that operation, so it ends it and
 *   removes its record. The 40 sat are no longer held, stored or recorded,
 *   and nothing says so: the storage warning goes, and the vault shows
 *   "Restored 30 sat". Since round 11 the vault's restore with the same
 *   words runs on the wallet it has, these proofs included. On 0070e82 the
 *   scan put them back (unspent), and they were written once there was
 *   room.
 *   - H1: room for the record, not for the proofs.
 *   - H1b: no room at all (the record kept in the tab, `unwritten`).
 *   Another "Restore from words" finds them again (derived, unspent, no
 *   record now). Nothing tells the viewer to do that.
 * - H2 (minor, C1's class: one top-up counted twice): the case 68002a9's
 *   docs leave open, demonstrated. A claim refused for its keyset by part
 *   of the mint is kept (`supersedes`). The new claim is carried out, but
 *   its answer and the restore are lost, so both records are left. The
 *   other device (the same words, its counters behind) then has the first
 *   record's counters signed on that keyset, at an instance that still
 *   signs on it. "Take it back" takes in both: 128 for one top-up of 64,
 *   64 of them the other device's too. On 0070e82 the first record was
 *   replaced, so 64 came back (and G1 lost the top-up instead).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** The test mint with two keysets, both active (package.json, mint:start:2ks). */
const MINT_2KS = process.env.PPK_MINT_2KS ?? 'http://127.0.0.1:3342';
const up = (url: string) => fetch(`${url}/v1/info`).then((r) => r.ok, () => false);
const mintUp = await up(MINT);
const mint2Up = await up(MINT_2KS);

const kv = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));
const methodOf = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;

describe('audit: round 11 check, "Restore from words" with storage full (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  for (const [name, room, where] of [
    ['H1', 1500, 'room for its record, not for its proofs'],
    ['H1b', 0, 'no room at all: its record kept in the tab'],
  ] as const)
    it(`${name}: a top-up held in the tab (${where}) is still the wallet's after "Restore from words"`, { timeout: 60_000 }, async () => {
      const words = newMnemonic();
      const counters = kvCounters(kv(), 'vault:counter:');
      const q = new Quota();
      const store = q.store();
      const w = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
      await w.topUp(30);
      q.full(room);
      await w.topUp(40);
      const held = w.unsavedBalance;
      // "Restore from words" with the same words: since round 11 the vault runs it on the wallet it has.
      const found = await w.restoreFromWords(counters);
      const heldAfter = w.unsavedBalance;
      const records = [...store.m.keys()].filter((k) => k.startsWith('o:')).length;
      // Then there is room; the tab closes; the next load takes back whatever is left.
      q.limit = Infinity;
      await w.saveUnsaved();
      w.pageGone();
      const next = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
      const back = await next.takeBackInterrupted();
      assert.deepEqual(
        { balance: next.balance, setAside: next.interruptedBalance },
        { balance: 70, setAside: 0 },
        `topUp(40) with storage full: ${held} held in the tab. "Restore from words" took in ${found}; then ${heldAfter} were held, and ${records} record of the top-up stored. Once there was room, a load holds ${next.balance}, with ${next.interruptedBalance} set aside ("Take it back" returned ${back}): ${70 - next.balance - next.interruptedBalance} sat neither held nor recorded`,
      );
    });
});

describe('audit: round 11 check, the case left open (needs the 2-keyset test mint)', { skip: !mint2Up && `no mint at ${MINT_2KS}` }, () => {
  it('H2: a claim kept after a keyset refusal, then the other device has its counters signed: "Take it back" takes in one top-up once', { timeout: 60_000 }, async () => {
    const words = newMnemonic();
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT_2KS, { store, walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    const K = w.wallet.getKeyset().id;
    // Instance A: keyset K rotated out (listed inactive, outputs on it refused 12002). The new claim, on the other
    // keyset, is carried out; its answer is lost, and so is the restore after it.
    const native = globalThis.fetch;
    const seen: string[] = [];
    let claimed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      const method = methodOf(input, init);
      if (method === 'GET' && url.endsWith('/v1/keysets')) {
        const j = (await (await native(input, init)).json()) as { keysets: { id: string; active: boolean }[] };
        for (const k of j.keysets) if (k.id === K) k.active = false;
        return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST' && url.endsWith('/v1/mint/bolt11')) {
        if ((JSON.parse(String(init?.body)) as { outputs: { id: string }[] }).outputs.some((o) => o.id === K)) {
          seen.push('refused for its keyset');
          return new Response(JSON.stringify({ detail: 'keyset is inactive, cannot sign messages', code: 12002 }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        await native(input, init);
        if (!claimed) seen.push('the new claim carried out, its answer lost');
        claimed = true;
        throw new TypeError('fetch failed');
      }
      if (method === 'POST' && url.endsWith('/v1/restore') && claimed) throw new TypeError('fetch failed');
      return native(input, init);
    }) as typeof fetch;
    let error = '';
    try {
      await w.topUp(64).catch((e: Error) => void (error = e.name));
    } finally {
      globalThis.fetch = native;
    }
    w.pageGone();
    // The other device (the same words, its counters behind), at an instance still signing on K: a top-up of its own.
    const other = await ViewerWallet.open(MINT_2KS, { store: new Quota().store(), walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    await other.topUp(64);
    // The next visit: "Take it back".
    const later = await ViewerWallet.open(MINT_2KS, { store, walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    const shown = later.interruptedBalance;
    const back = await later.takeBackInterrupted();
    const theirs = new Set(proofsOf(other).map((p) => p.secret));
    const shared = proofsOf(later).filter((p) => theirs.has(p.secret)).reduce((t, p) => t + p.amount.toNumber(), 0);
    assert.deepEqual(
      { back, shared },
      { back: 64, shared: 0 },
      `${seen.join('; ')}; topUp(64) threw ${error || 'nothing'}, ${shown} shown set aside. The other device topped up 64 on keyset ${other.wallet.getKeyset().id === K ? 'K' : 'the other one'}. "Take it back" returned ${back}: the wallet holds ${later.balance}, ${shared} of it the other device's too`,
    );
    // Left out, not lost: whichever device's it is, the words find it.
    await later.restoreFromWords(kvCounters(kv(), 'vault:counter:'));
    assert.equal(later.balance, 128, 'both top-ups, after "Restore from words"');
  });
});
