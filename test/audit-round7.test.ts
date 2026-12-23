/**
 * Audit 2026-12-22, check of round 7 (integrate at 7018cbf):
 * docs/AUDIT-2026-12-22.md, "Round 7 check (7018cbf)".
 *
 * THESE TESTS FAIL ON PURPOSE on 7018cbf: each one states what should
 * hold and shows, in its failure message, what happens instead. They
 * change nothing in src/. Neither is round 7's: D2 fails on 408eb68 and on
 * 80b5b8d too, each time another way, and D3 on 408eb68 and 80b5b8d too.
 *
 * - D2: the cost round 7 accepted. A wallet from words (the vault) tops
 *   up on counters another copy of the same words has used: the mint
 *   refuses (11003) and does nothing, and the quote stays PAID. Round 7
 *   leaves the operation, since PAID cannot tell it (564c4e6). Nothing
 *   loses what the mint signed, but nothing claims the paid quote either:
 *   the viewer paid the invoice, the wallet shows the amount set aside for
 *   good, and "Take it back" returns 0 each time. The quote is in the
 *   record, and claiming it again with new counters works.
 *   - On 408eb68 the record was dropped and the quote forgotten.
 *   - On 80b5b8d the top-up "succeeded" with the other copy's proofs, and
 *     the quote stayed PAID.
 *
 * Mind the order in a fix: once the quote is claimed again, it reads
 * ISSUED, and a take-back of the old record would then take it for carried
 * out and add the other copy's proofs. The old record must go before, or
 * as, the quote is claimed again.
 *
 * - D3: the same end by a plain network failure, for any wallet. A
 *   top-up's mint request does not reach the mint (cashu-ts's retries all
 *   fail), and the restore then answers: nothing signed. atMint drops the
 *   record, and with it the only copy of the quote. The invoice was paid
 *   and the quote stays PAID at the mint, but nothing holds or records it.
 *   moveBetween (src/lib/multi-mint.ts) claims a quote the source mint has
 *   just paid, so a move between mints ends the same way.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const kv = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;

describe('audit: round 7 check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('D2: a wallet from words whose top-up met counters another copy used ends up holding what the viewer paid for', { timeout: 60_000 }, async () => {
    // The vault on two devices, as in audit-round5 C1: the second rebuilt from the words, then both in use.
    const words = newMnemonic();
    const one = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    await one.topUp(100);
    const c2 = kvCounters(kv(), 'vault:counter:');
    const store = new Quota().store();
    const open = () => ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, c2) });
    const two = await open();
    await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
    const before = two.balance;
    // Held by both copies from the start (restored from the words): not counted below.
    const restored = new Set(proofsOf(two).map((p) => p.secret));
    // The first device tops up 64 first, on the next counters; then the second does, on the same ones.
    await one.topUp(64);
    let quote = '';
    let error = '';
    try {
      await two.topUp(64, () => undefined);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    }
    for (const [id, data] of store.m) if (id.startsWith('o:')) quote = (JSON.parse(data) as { quote?: string }).quote ?? quote;
    // The next load, and "Take it back".
    const later = await open();
    const shown = later.interruptedBalance;
    const back = await later.takeBackInterrupted();
    const state = quote ? ((await (await fetch(`${MINT}/v1/mint/quote/bolt11/${quote}`)).json()) as { state: string }).state : '(no quote recorded)';
    const oneHas = new Set(proofsOf(one).map((p) => p.secret));
    const shared = proofsOf(later).filter((p) => oneHas.has(p.secret) && !restored.has(p.secret)).length;
    assert.deepEqual(
      { gainedFromTheTopUp: later.balance - before, stillShownSetAside: later.interruptedBalance, heldProofsTheOtherCopyHolds: shared },
      { gainedFromTheTopUp: 64, stillShownSetAside: 0, heldProofsTheOtherCopyHolds: 0 },
      `topUp(64) threw ${error || 'nothing'}; at the next load ${shown} sat shown set aside; "Take it back" returned ${back}; the paid quote is ${state} at the mint; the wallet gained ${later.balance - before} and still shows ${later.interruptedBalance} set aside`,
    );
  });

  it('D3: a top-up whose request never reached the mint leaves its paid quote held or recorded', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store });
    // The network fails before the mint request leaves (cashu-ts's retries too); the restore, a moment later, is answered.
    const native = globalThis.fetch;
    let quote = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if ((init?.method ?? 'GET').toUpperCase() === 'POST' && url.endsWith('/v1/mint/bolt11')) {
        quote = (JSON.parse(String(init?.body)) as { quote: string }).quote;
        throw new TypeError('the network failed before the request left');
      }
      return native(input, init);
    }) as typeof fetch;
    let error = '';
    try {
      await w.topUp(64);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    } finally {
      globalThis.fetch = native;
    }
    const later = await ViewerWallet.open(MINT, { store });
    const back = await later.takeBackInterrupted();
    const recorded = [...store.m].some(([id, data]) => id.startsWith('o:') && (JSON.parse(data) as { quote?: string }).quote === quote);
    const state = ((await (await fetch(`${MINT}/v1/mint/quote/bolt11/${quote}`)).json()) as { state: string }).state;
    assert.deepEqual(
      { paidQuoteNeitherHeldNorRecorded: state === 'PAID' && later.balance === 0 && !recorded },
      { paidQuoteNeitherHeldNorRecorded: false },
      `topUp(64) threw ${error || 'nothing'}; "Take it back" returned ${back}; the quote is ${state} at the mint; the wallet holds ${later.balance}, and ${recorded ? 'a' : 'no'} record keeps the quote`,
    );
  });
});
