/**
 * Audit 2026-12-22, check of round 9 (integrate at f31c5fc):
 * docs/AUDIT-2026-12-22.md, "Round 9 check (f31c5fc)".
 *
 * THESE TESTS FAIL ON PURPOSE on f31c5fc: each one states what should
 * hold and shows, in its failure message, what happens instead. They
 * change nothing in src/. Each passes on 615fe95 (round 8): round 9's.
 *
 * - F1, F1b (money: paid, never claimed): a top-up the mint did not carry
 *   out is now sent again as the same request (E2's fix: `reuse` in
 *   atMint, and the take-back's own `mintBolt11`), with the same outputs,
 *   for good. Outputs on a keyset the mint has since rotated out can never
 *   be signed: Nutshell 0.22.1 refuses them (KeysetInactiveError, 12002,
 *   "keyset is inactive, cannot sign messages"), and the quote stays PAID.
 *   Round 9 sends the same refused request 3 times, then leaves it, and
 *   every "Take it back" after sends it once more: the paid top-up is
 *   never claimed, its amount shown set aside for good. Round 8 claimed it
 *   on new outputs, on the mint's active keyset (cashu-ts refreshes its
 *   keysets on a 12xxx refusal).
 *   - F1: the mint rotates its keyset while the page is open, then the
 *     viewer tops up.
 *   - F1b: a top-up left behind (the network failed), the mint rotates its
 *     keyset, then "Take it back" (at the next load: days later, say).
 *   The tests make the rotation at the 2-keyset test mint (:3342): from
 *   then on, the keyset the wallet used is listed inactive, and outputs on
 *   it are refused as Nutshell refuses them. The mint's other keyset, real
 *   and active, signs whatever is claimed on it.
 * - F2 (money lost): E1's fix claims, after a collision, on random outputs
 *   in a wallet from words (the vault). The words cannot rebuild those
 *   proofs (the accepted cost), but the vault's "Restore from words"
 *   (src/web/vault/vault.ts, restore()) first removes everything stored
 *   (clearLocalStore) and then adds only what the words rebuild
 *   (restoreFromSeed). The top-up's random proofs are deleted, unspent:
 *   nobody holds them any more. The balance shown does not even drop: the
 *   restore brings in the other copy's proofs from the same counters.
 *   The test runs restore()'s four steps on the wallet's store.
 * - F3 (minor: a balance counted twice across two devices; B4 with C1):
 *   round 9's vault page shows what is set aside and has "Take it back".
 *   A second vault window whose copy of storage is behind by more than
 *   lateWrites' 1 s (B4's precondition) still shows the record a collision
 *   replaced (E1's fix) after its quote was claimed on random outputs. Its
 *   "Take it back" finds that record's outputs signed (by the other copy)
 *   and the quote ISSUED (by the claim on random outputs), and takes the
 *   other copy's proofs in: the "128" of the round 7 check. The library
 *   does the same on 615fe95, where this test fails too; what is new is
 *   the vault page's button, which makes it reachable. The two renderers
 *   are test/renderers.ts's: the second window gets none of the first's
 *   writes after its record, as if more than 1 s late.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';
import { Origin } from './renderers.ts';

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
const quoteRead = async (mint: string, quote: string) => ((await (await fetch(`${mint}/v1/mint/quote/bolt11/${quote}`)).json()) as { state: string }).state;
const quoteOf = (store: { m: Map<string, string> }) => [...store.m].filter(([id]) => id.startsWith('o:')).map(([, d]) => (JSON.parse(d) as { quote?: string }).quote)[0];

/**
 * The mint rotates keyset `old` out: it lists it inactive, and refuses outputs on it as Nutshell 0.22.1 does
 * (`_verify_outputs`: KeysetInactiveError). Returns the refusals counted, and the undo.
 */
function rotateOut(old: string) {
  const native = globalThis.fetch;
  const refused = { n: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const method = methodOf(input, init);
    if (method === 'GET' && url.endsWith('/v1/keysets')) {
      const j = (await (await native(input, init)).json()) as { keysets: { id: string; active: boolean }[] };
      for (const k of j.keysets) if (k.id === old) k.active = false;
      return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && (url.endsWith('/v1/mint/bolt11') || url.endsWith('/v1/swap')) && (JSON.parse(String(init?.body)) as { outputs: { id: string }[] }).outputs.some((o) => o.id === old)) {
      refused.n++;
      return new Response(JSON.stringify({ detail: 'keyset is inactive, cannot sign messages', code: 12002 }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    return native(input, init);
  }) as typeof fetch;
  return { refused, undo: () => void (globalThis.fetch = native) };
}

describe('audit: round 9 check, a keyset rotated out (needs the 2-keyset test mint)', { skip: !mint2Up && `no mint at ${MINT_2KS}` }, () => {
  it('F1: the mint rotates its keyset while the page is open; a top-up then still ends up in the wallet', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT_2KS, { store });
    const rot = rotateOut(w.wallet.getKeyset().id);
    let error = '';
    let back = 0;
    let later: ViewerWallet | undefined;
    let backLater = 0;
    try {
      await w.topUp(64).catch((e: Error) => void (error = `${e.name}: ${e.message}`));
      back = await w.takeBackInterrupted();
      later = await ViewerWallet.open(MINT_2KS, { store });
      backLater = await later.takeBackInterrupted();
    } finally {
      rot.undo();
    }
    const quote = quoteOf(store);
    assert.deepEqual(
      { balance: later!.balance, setAside: later!.interruptedBalance },
      { balance: 64, setAside: 0 },
      `topUp(64) threw ${error || 'nothing'}; "Take it back" returned ${back} in the page and ${backLater} at the next load; the mint refused ${rot.refused.n} requests on the rotated keyset; the quote is ${quote ? await quoteRead(MINT_2KS, quote) : '(not recorded)'}; the wallet holds ${later!.balance}, with ${later!.interruptedBalance} set aside`,
    );
  });

  it('F1b: a top-up left behind, then the mint rotates its keyset: "Take it back" still claims it', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT_2KS, { store });
    const old = w.wallet.getKeyset().id;
    // The top-up's request and the restore get no answer: its record is left (round8.test.ts, the first test).
    const native = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      if (methodOf(input, init) === 'POST' && (url.endsWith('/v1/mint/bolt11') || url.endsWith('/v1/restore'))) throw new TypeError('the network failed');
      return native(input, init);
    }) as typeof fetch;
    let error = '';
    try {
      await w.topUp(64).catch((e: Error) => void (error = `${e.name}`));
    } finally {
      globalThis.fetch = native;
    }
    w.pageGone();
    // Then the mint rotates the keyset out; the viewer comes back and takes it back, twice.
    const rot = rotateOut(old);
    let later: ViewerWallet | undefined;
    const backs: number[] = [];
    try {
      later = await ViewerWallet.open(MINT_2KS, { store });
      backs.push(await later.takeBackInterrupted(), await later.takeBackInterrupted());
    } finally {
      rot.undo();
    }
    const quote = quoteOf(store);
    assert.deepEqual(
      { balance: later!.balance, setAside: later!.interruptedBalance },
      { balance: 64, setAside: 0 },
      `topUp(64) threw ${error || 'nothing'}, its record left; after the rotation "Take it back" returned ${backs.join(', then ')}, and the mint refused ${rot.refused.n} requests on the rotated keyset (the record's own request, sent again); the quote is ${quote ? await quoteRead(MINT_2KS, quote) : '(not recorded)'}; the wallet holds ${later!.balance}, with ${later!.interruptedBalance} set aside`,
    );
  });
});

describe('audit: round 9 check, the vault (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('F2: after a collision, "Restore from words" keeps the top-up it claimed', { timeout: 60_000 }, async () => {
    // The vault on two devices, as in audit-round7 D2: the second rebuilt from the words.
    const words = newMnemonic();
    const one = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    await one.topUp(100);
    const c2 = kvCounters(kv(), 'vault:counter:');
    const store = new Quota().store();
    const two = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, c2) });
    await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
    // The first device tops up 64 on the next counter; the second then tops up 64 on the same one: a collision, and
    // the claim sent again on random outputs (E1's fix).
    await one.topUp(64);
    const before = new Set(proofsOf(two).map((p) => p.secret));
    let error = '';
    await two.topUp(64).catch((e: Error) => void (error = `${e.name}: ${e.message}`));
    const topUp = proofsOf(two).filter((p) => !before.has(p.secret));
    const shownBefore = two.balance;
    // The vault's "Restore from words", with the same words (src/web/vault/vault.ts, restore()). Round 10 changed its
    // steps (team-lead, with the fix): it no longer clears the store, and rebuilds only what the words derive. On
    // f31c5fc they were clearLocalStore(`${P}proofs`), open(words), restoreFromSeed, add.
    const restored = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, c2) }); // open(words)
    await restored.restoreFromWords(c2);
    const has = new Set(proofsOf(restored).map((p) => p.secret));
    const kept = topUp.filter((p) => has.has(p.secret));
    const states = topUp.length ? await restored.wallet.checkProofsStates(topUp) : [];
    assert.deepEqual(
      { topUpProofsKept: kept.length },
      { topUpProofsKept: topUp.length },
      `topUp(64) threw ${error || 'nothing'} and added ${topUp.length} proof(s) (${topUp.reduce((t, p) => t + p.amount.toNumber(), 0)} sat). "Restore from words" deleted ${topUp.length - kept.length} of them, ${states.map((s) => s.state).join(', ')} at the mint, held nowhere now. The balance was ${shownBefore} before the restore and is ${restored.balance} after it: the restore brought in the other copy's proofs on the same counters instead`,
    );
  });
});

describe('audit: round 9 check, two vault windows (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('F3: a vault window whose copy of storage is behind does not take back, as its own, the other copy\'s proofs', { timeout: 60_000, todo: 'B4 with C1: open until op records move to IndexedDB (marked todo by team-lead, round 10)' }, async () => {
    const words = newMnemonic();
    const one = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    await one.topUp(100);
    // The second device: two vault windows in two renderers (one storage, a copy each), one set of counters.
    const KEY = 'vault:proofs';
    const c2 = kvCounters(kv(), 'vault:counter:');
    const o = new Origin();
    const a = o.tab();
    const b = o.tab();
    const wa = await ViewerWallet.open(MINT, { store: a.store(KEY), walletOptions: seedOptions(words, c2) });
    await wa.add(await restoreFromSeed(wa.wallet, c2, 'sat'));
    o.settle();
    const restored = wa.balance;
    // The first device tops up 64 on the next counter; window A then tops up 64 on the same one: a collision, then
    // the claim on random outputs, under a new record that replaces the first.
    await one.topUp(64);
    const waiting = b.inbox.length;
    let error = '';
    await wa.topUp(64).catch((e: Error) => void (error = `${e.name}: ${e.message}`));
    // Window B has A's first record (and its room), and none of A's writes after them.
    b.deliver(waiting + 2);
    const wb = await ViewerWallet.open(MINT, { store: b.store(KEY), walletOptions: seedOptions(words, c2) });
    const shown = wb.interruptedBalance;
    const back = await wb.takeBackInterrupted();
    o.settle();
    const later = await ViewerWallet.open(MINT, { store: o.tab().store(KEY), walletOptions: seedOptions(words, c2) });
    const oneHas = new Set(proofsOf(one).map((p) => p.secret));
    const shared = proofsOf(later).filter((p) => oneHas.has(p.secret)).reduce((t, p) => t + p.amount.toNumber(), 0);
    assert.deepEqual(
      { gainedFromTheTopUp: later.balance - restored },
      { gainedFromTheTopUp: 64 },
      `topUp(64) in window A threw ${error || 'nothing'}; window B showed ${shown} set aside, and its "Take it back" returned ${back}. A load now holds ${later.balance}: ${later.balance - restored} more than the ${restored} restored from the words, for one top-up of 64; ${shared} of what it holds the other device holds too (the ${restored} restored, and ${shared - restored} more)`,
    );
  });
});
