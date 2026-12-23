/**
 * Audit 2026-12-22, check of round 8 (integrate at 615fe95):
 * docs/AUDIT-2026-12-22.md, "Round 8 check (615fe95)".
 *
 * THESE TESTS FAIL ON PURPOSE on 615fe95: each one states what should
 * hold and shows, in its failure message, what happens instead. They
 * change nothing in src/.
 *
 * - E1 (privacy; round 8's): a wallet from words (the vault) whose top-up
 *   met counters another copy of the words has used is claimed again
 *   (D2's fix) on the wallet's next counters. When the other copy is more
 *   than one operation ahead, those are the other copy's too: each claim
 *   sent again is refused (11003) and shows the mint, with the quote, the
 *   outputs it signed for another of the other copy's operations. The
 *   mint can then link this top-up (its Lightning payment) to each of
 *   them. Up to 3 per top-up, and up to 3 more per "Take it back".
 *   On 7018cbf: one such request (the first claim), then nothing more.
 * - E2 (money lost; before round 8, narrowed by it): a top-up's mint
 *   request held on its way (a relay, a gateway) longer than cashu-ts's
 *   retries reaches the mint just before the claim sent again. The mint
 *   carries out the first: its outputs are signed and the quote reads
 *   ISSUED. But the first claim's record, the only copy of those outputs'
 *   secrets, was removed when the new claim's was written (`replaces`).
 *   The new claim is refused (20002), its record is left and the viewer is
 *   told the top-up is paid and kept ("Take it back" claims it); "Take it
 *   back" finds the new outputs unsigned and the quote ISSUED, drops that
 *   record too, and returns 0. On 7018cbf the first claim's record went at
 *   the first restore (D3), so any later delivery lost it too.
 * - E3 (money lost; the no-room path, new in round 8; before it the same
 *   top-up was never claimed): a paid top-up with no room to be written
 *   down is claimed without a record. One lost answer, with the restore
 *   failing too, is enough to lose what the mint signed: the outputs were
 *   in memory only, nothing is retried, and the viewer, told just before
 *   that what the mint gives "is kept in this tab", is then told the
 *   top-up failed. GAPS P14 has "lost answers on all 3 tries".
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SerializedBlindedMessage } from '@cashu/cashu-ts';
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
const quoteRead = async (quote: string) => ((await (await fetch(`${MINT}/v1/mint/quote/bolt11/${quote}`)).json()) as { state: string }).state;
/** How many of these blinded messages the mint has signed (NUT-09). */
const signedOf = async (outputs: SerializedBlindedMessage[]) =>
  !outputs.length ? 0 : ((await (await fetch(`${MINT}/v1/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outputs }) })).json()) as { signatures: unknown[] }).signatures.length;
const recordsOf = (store: { m: Map<string, string> }, quote: string) => [...store.m].filter(([id, data]) => id.startsWith('o:') && (JSON.parse(data) as { quote?: string }).quote === quote).length;

describe('audit: round 8 check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('E1: a top-up of a wallet from words, on counters another copy used, shows the mint at most one of the other copy\'s operations', { timeout: 60_000 }, async () => {
    // The vault on two devices, as in audit-round7 D2: the second rebuilt from the words, then both in use.
    const words = newMnemonic();
    const one = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    await one.topUp(100);
    const c2 = kvCounters(kv(), 'vault:counter:');
    const store = new Quota().store();
    const two = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, c2) });
    await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
    const before = two.balance;
    // The first device tops up 5 times (one output each, on its next counters) before the second tops up once.
    const AHEAD = 5;
    for (let i = 0; i < AHEAD; i++) await one.topUp(64);
    // Every mint request of the second device, and the mint's answer.
    const native = globalThis.fetch;
    const claims: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await native(input, init);
      if (methodOf(input, init) === 'POST' && urlOf(input).endsWith('/v1/mint/bolt11')) claims.push(res.ok ? 'minted' : (((await res.clone().json()) as { code?: number }).code === 11003 ? 'other copy' : `${res.status}`));
      return res;
    }) as typeof fetch;
    let error = '';
    let back = 0;
    try {
      await two.topUp(64, () => undefined).catch((e: Error) => void (error = `${e.name}: ${e.message}`));
      // "Take it back" once, in the same page (the vault page has none; the tube page does).
      back = await two.takeBackInterrupted();
    } finally {
      globalThis.fetch = native;
    }
    const linked = claims.filter((c) => c === 'other copy').length;
    assert.ok(
      linked <= 1,
      `the first device was ${AHEAD} top-ups ahead. The second device's top-up sent ${claims.length} mint requests for its one quote: ${claims.join(', ')}. ` +
        `${linked} of them carried, with the quote, outputs the mint had signed for ${linked} different top-ups of the other copy, so the mint can link this top-up's payment to each. ` +
        `topUp(64) threw ${error || 'nothing'}; "Take it back" returned ${back}; the wallet gained ${two.balance - before}, ${two.interruptedBalance} still set aside. On 7018cbf: 1 such request.`,
    );
  });

  it('E2: a top-up request held on its way and delivered just before the claim sent again: what the mint signed for it is kept', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store });
    // The first mint request (and cashu-ts's retries of it) is held on its way: the wallet sees the network fail. It reaches
    // the mint just before the next mint request for the quote, which follows it (a relay delivers them in that order).
    const native = globalThis.fetch;
    let first: { input: RequestInfo | URL; init?: RequestInit; body: string; delivered?: number } | undefined;
    const deliver = async () => {
      if (first && first.delivered === undefined) first.delivered = (await native(first.input, first.init)).status;
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (methodOf(input, init) === 'POST' && urlOf(input).endsWith('/v1/mint/bolt11')) {
        const body = String(init?.body);
        if (!first || first.body === body) {
          first ??= { input, init, body };
          throw new TypeError('the network failed (the request is held on its way)');
        }
        await deliver();
      }
      return native(input, init);
    }) as typeof fetch;
    let quote = '';
    let error = '';
    try {
      const q = await w.wallet.createMintQuoteBolt11(64);
      quote = q.quote;
      await w.claimQuote(q.quote, 64);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    } finally {
      // Delivered by now on 615fe95; on 7018cbf there was no second request, so it arrives now.
      await deliver();
      globalThis.fetch = native;
    }
    const shown = w.interruptedBalance;
    const back = await w.takeBackInterrupted();
    const later = await ViewerWallet.open(MINT, { store });
    const backLater = await later.takeBackInterrupted();
    const outputs = (JSON.parse(first!.body) as { outputs: SerializedBlindedMessage[] }).outputs;
    const signedForIt = await signedOf(outputs);
    const state = await quoteRead(quote);
    const records = recordsOf(store, quote);
    assert.deepEqual(
      { lost: signedForIt > 0 && later.balance === 0 && records === 0 },
      { lost: false },
      `the held request reached the mint (${first?.delivered}) and the mint signed ${signedForIt} of its ${outputs.length} outputs; the quote is ${state}. ` +
        `claimQuote threw ${error || 'nothing'}, with ${shown} sat shown set aside; "Take it back" returned ${back}, and at the next load ${backLater}. ` +
        `The wallet holds ${later.balance}, and ${records} record keeps the quote or those outputs.`,
    );
  });

  it('E3: a paid top-up claimed with no room: one lost answer (the restore failing too) does not lose what the mint signed', { timeout: 60_000 }, async () => {
    const q = new Quota();
    const store = q.store();
    const w = await ViewerWallet.open(MINT, { store });
    const told: (string | undefined)[] = [];
    w.onStorage((p) => told.push(p));
    q.full();
    // The mint request is carried out and its answer lost (cashu-ts's retries too); the restore gets no answer.
    const native = globalThis.fetch;
    let outputs: SerializedBlindedMessage[] = [];
    let carried = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      const method = methodOf(input, init);
      if (method === 'POST' && url.endsWith('/v1/mint/bolt11')) {
        if (!carried) {
          outputs = (JSON.parse(String(init?.body)) as { outputs: SerializedBlindedMessage[] }).outputs;
          carried = (await native(input, init)).ok;
        }
        throw new TypeError('the answer was lost');
      }
      if (method === 'POST' && url.endsWith('/v1/restore')) throw new TypeError('the restore got no answer');
      return native(input, init);
    }) as typeof fetch;
    let quote = '';
    let error = '';
    try {
      const mq = await w.wallet.createMintQuoteBolt11(64);
      quote = mq.quote;
      await w.claimQuote(mq.quote, 64);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    } finally {
      globalThis.fetch = native;
    }
    // The mint answers again and there is room: whatever the wallet can do, in this page or at the next load.
    q.limit = Infinity;
    await w.saveUnsaved();
    const back = await w.takeBackInterrupted();
    const later = await ViewerWallet.open(MINT, { store });
    const backLater = await later.takeBackInterrupted();
    const signed = await signedOf(outputs);
    const got = w.balance + w.unsavedBalance;
    assert.deepEqual(
      { lost: signed > 0 && got === 0 && later.balance === 0 },
      { lost: false },
      `the mint signed ${signed} of the claim's ${outputs.length} outputs; the quote is ${await quoteRead(quote)}. The viewer was told "${told[0]?.slice(0, 150)}…", then claimQuote threw ${error || 'nothing'}. ` +
        `With room again: this page holds ${got} (stored or not), "Take it back" returned ${back}, and the next load holds ${later.balance} ("Take it back": ${backLater}). ${recordsOf(store, quote)} record keeps the quote.`,
    );
  });
});
