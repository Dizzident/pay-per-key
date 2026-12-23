/**
 * Audit 2026-12-22, check of round 10 (integrate at 0070e82):
 * docs/AUDIT-2026-12-22.md, "Round 10 check (0070e82)".
 *
 * THESE TESTS FAIL ON PURPOSE on 0070e82: each one states what should
 * hold and shows, in its failure message, what happens instead. They
 * change nothing in src/. Each passes on f31c5fc (round 9): round 10's.
 *
 * - G1, G1b, G1c (money lost): F1's fix claims a paid quote on new outputs,
 *   under a record that replaces the old one, once a request is refused
 *   for its keyset (12001, 12002, StaleKeysetError) and nothing is signed.
 *   It rests on "a request held on its way meets the same refusal". That
 *   does not hold when the refusal is not the whole mint's:
 *   - Nutshell 0.22.1 rotates a keyset at runtime (management RPC,
 *     rotate_next_keyset) in the memory of the instance that runs it
 *     (`self.keysets`). Another instance on the same database keeps
 *     signing on the old keyset until it restarts.
 *   - A mint that answers 12001 ("keyset not known") while it is still
 *     loading a keyset signs on it a moment later.
 *   A copy of the first request that one instance carries out late (its
 *   answer lost, as in E2) then signs the old outputs and the quote reads
 *   ISSUED. Their record is gone, so nothing ever restores them. The new
 *   claim is refused (20002), its record is dropped at "Take it back" (the
 *   quote ISSUED, nothing of it signed), and the top-up is gone: nothing is
 *   set aside, and nothing comes back. Round 9 kept the record (it sent
 *   the same request again), and its take-back found the outputs signed.
 *   - G1: the top-up itself (atMint, ClaimAgain kind `keyset`), 12002.
 *   - G1b: "Take it back" of a top-up left behind (settleOp's re-send,
 *     `again` with `refresh`), 12002.
 *   - G1c: the top-up itself, 12001, the keyset still listed active.
 *   The tests model the two instances with fetch hooks in front of the
 *   2-keyset test mint (:3342). Instance B is the real mint: both its
 *   keysets are active. The first request's answer is lost; the request
 *   reached B and is carried out there later, just before the next request
 *   that differs from it. Instance A has the wallet's keyset rotated out
 *   (12002: it lists it inactive) or not loaded (12001). It answers every
 *   later copy of the first request with the refusal, and the GETs of
 *   /v1/keysets.
 * - G2 (a balance shown that is not there, and payments that fail): F2's
 *   fix keeps the records of operations left unfinished through "Restore
 *   from words" (restoreFromWords), and the scan adds what the words derive
 *   and the mint shows unspent. That includes a kept record's own outputs
 *   (or its inputs), which the record still sets aside:
 *   - right after the restore, one top-up of 64 shows as 64 in the balance
 *     and 64 set aside;
 *   - the 64 can be spent (the vault gives it to a site: withdraw, an
 *     exact match, no swap), and "Take it back" then adds the same proofs
 *     again, spent;
 *   - they stay listed: a payment that picks them is refused (11001), and
 *     nothing drops them.
 *   The test runs the vault's restore() as it is at the commit under test:
 *   restoreFromWords since round 10; before, clearLocalStore, open,
 *   restoreFromSeed, add.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CounterSource, Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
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
const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/**
 * Two instances of one mint, behind one address (see the header). Instance B: the real mint, which gets the first
 * top-up request and carries it out late (`deliver`: just before the first request that differs from it, or when
 * called). Instance A: refuses every later copy of that request, and (12002) every request on keyset `K`, with
 * `code`; with 12002 it lists `K` inactive.
 */
function twoInstances(K: string, code: 12001 | 12002) {
  const native = globalThis.fetch;
  const seen: string[] = [];
  let first: { url: string; body: string } | undefined;
  let delivered = false;
  const deliver = async () => {
    if (!first || delivered) return;
    delivered = true;
    const r = await native(first.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: first.body });
    seen.push(`the first request carried out at B, late: ${r.status}`);
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const method = methodOf(input, init);
    if (code === 12002 && method === 'GET' && url.endsWith('/v1/keysets')) {
      const j = (await (await native(input, init)).json()) as { keysets: { id: string; active: boolean }[] };
      for (const k of j.keysets) if (k.id === K) k.active = false;
      return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && url.endsWith('/v1/mint/bolt11')) {
      const body = String(init?.body);
      const onK = (JSON.parse(body) as { outputs: { id: string }[] }).outputs.some((o) => o.id === K);
      if (!first) {
        first = { url, body };
        seen.push('the first request: reaches B, its answer lost');
        throw new TypeError('fetch failed');
      }
      if (body === first.body || (onK && code === 12002)) {
        seen.push(`refused at A: ${code}`);
        const detail = code === 12002 ? 'keyset is inactive, cannot sign messages' : 'keyset not found';
        return new Response(JSON.stringify({ detail, code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      await deliver();
      const r = await native(input, init);
      seen.push(`a claim on new outputs: ${r.status}${r.ok ? '' : ` ${((await r.clone().json()) as { detail?: string }).detail}`}`);
      return r;
    }
    return native(input, init);
  }) as typeof fetch;
  return { seen, deliver, undo: () => void (globalThis.fetch = native) };
}

/** A top-up whose request and restore get no answer (the mint never got them): its record is left (round8.test.ts). */
async function leftBehind(w: ViewerWallet, amount: number) {
  const native = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (methodOf(input, init) === 'POST' && (url.endsWith('/v1/mint/bolt11') || url.endsWith('/v1/restore'))) throw new TypeError('the network failed');
    return native(input, init);
  }) as typeof fetch;
  try {
    await w.topUp(amount).catch(() => undefined);
  } finally {
    globalThis.fetch = native;
  }
  w.pageGone();
}

describe('audit: round 10 check, a keyset refusal from part of the mint (needs the 2-keyset test mint)', { skip: !mint2Up && `no mint at ${MINT_2KS}` }, () => {
  for (const [name, code] of [
    ['G1', 12002],
    ['G1c', 12001],
  ] as const)
    it(`${name}: a top-up refused for its keyset (${code}) by one instance, its first request carried out late by another: the top-up is not lost`, { timeout: 60_000 }, async () => {
      const store = new Quota().store();
      const w = await ViewerWallet.open(MINT_2KS, { store });
      const h = twoInstances(w.wallet.getKeyset().id, code);
      let error = '';
      let back = 0;
      let later: ViewerWallet | undefined;
      let backLater = 0;
      try {
        await w.topUp(64).catch((e: Error) => void (error = `${e.name}: ${e.message.split(' (')[0]}`));
        await h.deliver();
        back = await w.takeBackInterrupted();
        later = await ViewerWallet.open(MINT_2KS, { store });
        backLater = await later.takeBackInterrupted();
      } finally {
        h.undo();
      }
      assert.deepEqual(
        { balance: later!.balance, setAside: later!.interruptedBalance },
        { balance: 64, setAside: 0 },
        `${h.seen.join('; ')}. topUp(64) threw ${error || 'nothing'}; "Take it back" returned ${back} in the page and ${backLater} at the next load. A load now holds ${later!.balance}, with ${later!.interruptedBalance} set aside: the quote was claimed on outputs whose record was gone`,
      );
    });

  it('G1b: "Take it back" of a top-up left behind, refused for its keyset by one instance, its re-sent request carried out late by another: the top-up is not lost', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT_2KS, { store });
    const K = w.wallet.getKeyset().id;
    await leftBehind(w, 64);
    const later = await ViewerWallet.open(MINT_2KS, { store });
    const shown = later.interruptedBalance;
    const h = twoInstances(K, 12002);
    const backs: number[] = [];
    try {
      backs.push(await later.takeBackInterrupted(), await later.takeBackInterrupted());
      await h.deliver();
      backs.push(await later.takeBackInterrupted());
    } finally {
      h.undo();
    }
    const next = await ViewerWallet.open(MINT_2KS, { store });
    const last = await next.takeBackInterrupted();
    assert.deepEqual(
      { balance: next.balance, setAside: next.interruptedBalance },
      { balance: 64, setAside: 0 },
      `${shown} set aside; ${h.seen.join('; ')}. "Take it back" returned ${backs.join(', then ')}, and ${last} at the next load. The wallet holds ${next.balance}, with ${next.interruptedBalance} set aside`,
    );
  });
});

/** The vault's "Restore from words" (src/web/vault/vault.ts, restore()) as it is at the commit under test. */
async function vaultRestore(w: ViewerWallet, store: ReturnType<Quota['store']>, words: string, counters: CounterSource): Promise<ViewerWallet> {
  const open = () => ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
  const since10 = (w as unknown as { restoreFromWords?: (c: CounterSource) => Promise<number> }).restoreFromWords;
  if (since10) {
    const v = await open(); // open(words), on the same store
    await (v as unknown as { restoreFromWords: (c: CounterSource) => Promise<number> }).restoreFromWords(counters);
    return v;
  }
  store.m.clear(); // clearLocalStore(`${P}proofs`)
  await store.save('');
  const v = await open();
  await v.add(await restoreFromSeed(v.wallet, counters, 'sat'));
  return v;
}

describe('audit: round 10 check, "Restore from words" and a record kept (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('G2: after "Restore from words", a top-up left unfinished is counted once, and "Take it back" adds nothing already spent', { timeout: 60_000 }, async () => {
    const words = newMnemonic();
    const counters = kvCounters(kv(), 'vault:counter:');
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
    // A top-up carried out by the mint, its answer lost and the restore not answered: its record is left, its
    // outputs signed.
    const native = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      if (methodOf(input, init) === 'POST' && url.endsWith('/v1/mint/bolt11')) {
        await native(input, init);
        throw new TypeError('fetch failed');
      }
      if (methodOf(input, init) === 'POST' && url.endsWith('/v1/restore')) throw new TypeError('fetch failed');
      return native(input, init);
    }) as typeof fetch;
    try {
      await w.topUp(64).catch(() => undefined);
    } finally {
      globalThis.fetch = native;
    }
    w.pageGone();
    // The next visit: 64 set aside. The viewer restores from the words, then the vault gives 64 to a site (grant:
    // withdraw), which redeems it; then "Take it back".
    const loaded = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
    const setAsideBefore = loaded.interruptedBalance;
    const v = await vaultRestore(loaded, store, words, counters);
    const shown = { balance: v.balance, setAside: v.interruptedBalance };
    const site = await ViewerWallet.open(MINT, { store: new Quota().store() });
    // Since round 11 the 64 are set aside only, not in the balance, so the vault has nothing to give: withdraw throws
    // "insufficient balance" (team-lead, with the fix; on 0070e82 it gave the 64 the record also set aside).
    const redeemed = await v.withdraw(64).then(
      (t) => site.receive(t),
      () => 0,
    );
    const back = await v.takeBackInterrupted();
    const held = proofsOf(v);
    const states = await v.wallet.checkProofsStates(held);
    const spent = held.filter((_, i) => states[i]?.state === 'SPENT');
    assert.deepEqual(
      { shownAfterRestore: shown.balance + shown.setAside, spentListed: sum(spent) },
      { shownAfterRestore: 64, spentListed: 0 },
      `${setAsideBefore} set aside; after "Restore from words" the balance is ${shown.balance} and ${shown.setAside} is still set aside, for one top-up of 64. The vault gave 64 to a site, which redeemed ${redeemed}; "Take it back" then returned ${back}: the wallet now lists ${sum(spent)} sat the mint shows spent (balance ${v.balance})`,
    );
  });
});
