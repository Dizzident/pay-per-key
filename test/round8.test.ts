/**
 * Round 8: a paid quote is never forgotten (audit round 7 check, D2, D3;
 * test/audit-round7.test.ts has the auditor's two). These cover the paths
 * around them:
 * - the restore fails too, so the record is left; the take-back finds
 *   nothing signed and the quote PAID, and claims it (on 7018cbf it dropped
 *   the record, quote and all);
 * - the viewer is told "paid, not received yet" (PaidNotReceived), and the
 *   amount is shown set aside at once, for "Take it back" in the same page;
 * - nothing signed and an answer about the quote that cannot be read: the
 *   record is left, not dropped (on 7018cbf it was dropped without asking).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));
const methodOf = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

/** Run `f` with fetch failing (a network error) for the requests `fails` picks; the quote of the first mint request is returned. */
async function withFailing<T>(fails: (method: string, url: string) => boolean, f: () => Promise<T>, answer?: (method: string, url: string) => Response | undefined): Promise<{ quote: string; result?: T; error?: Error }> {
  const native = globalThis.fetch;
  let quote = '';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const method = methodOf(input, init);
    if (method === 'POST' && url.endsWith('/v1/mint/bolt11') && !quote) quote = (JSON.parse(String(init?.body)) as { quote: string }).quote;
    if (fails(method, url)) throw new TypeError('the network failed');
    const a = answer?.(method, url);
    if (a) return a;
    return native(input, init);
  }) as typeof fetch;
  try {
    return { quote, result: await f() };
  } catch (e) {
    return { quote, error: e as Error };
  } finally {
    globalThis.fetch = native;
  }
}

const quoteRead = async (quote: string) => ((await (await fetch(`${MINT}/v1/mint/quote/bolt11/${quote}`)).json()) as { state: string }).state;
const recordsOf = (store: ReturnType<Quota['store']>, quote: string) => [...store.m].filter(([id, data]) => id.startsWith('o:') && (JSON.parse(data) as { quote?: string }).quote === quote).length;

describe('round 8: a paid quote is never forgotten (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('the mint request and the restore both fail: the record is left, and the take-back claims the paid quote', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store });
    let quote = '';
    const r = await withFailing(
      (m, u) => m === 'POST' && (u.endsWith('/v1/mint/bolt11') || u.endsWith('/v1/restore')),
      async () => {
        const q = await w.wallet.createMintQuoteBolt11(64);
        quote = q.quote;
        return w.claimQuote(q.quote, 64);
      },
    );
    assert.ok(r.error, 'the claim failed');
    assert.equal(await quoteRead(quote), 'PAID', 'not claimed at the mint');
    assert.equal(recordsOf(store, quote), 1, 'the quote is recorded');
    const later = await ViewerWallet.open(MINT, { store });
    assert.equal(later.interruptedBalance, 64, 'shown set aside at the next load');
    const back = await later.takeBackInterrupted();
    assert.deepEqual(
      { back, balance: later.balance, setAside: later.interruptedBalance, records: recordsOf(store, quote), quote: await quoteRead(quote) },
      { back: 64, balance: 64, setAside: 0, records: 0, quote: 'ISSUED' },
    );
    const again = await ViewerWallet.open(MINT, { store });
    assert.equal(again.balance, 64, 'stored');
  });

  it('a claim that cannot reach the mint tells the viewer it is paid and kept, and "Take it back" in the same page claims it', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store });
    let quote = '';
    const r = await withFailing(
      (m, u) => m === 'POST' && u.endsWith('/v1/mint/bolt11'),
      async () => {
        const q = await w.wallet.createMintQuoteBolt11(64);
        quote = q.quote;
        return w.claimQuote(q.quote, 64);
      },
    );
    assert.equal(r.error?.name, 'PaidNotReceived', `told: ${r.error?.name}: ${r.error?.message}`);
    assert.match(r.error!.message, /paid/);
    assert.equal(w.interruptedBalance, 64, 'shown set aside at once');
    assert.equal(recordsOf(store, quote), 1, 'one record keeps the quote (each try replaced the one before)');
    assert.equal(await w.takeBackInterrupted(), 64);
    assert.deepEqual({ balance: w.balance, setAside: w.interruptedBalance, records: recordsOf(store, quote) }, { balance: 64, setAside: 0, records: 0 });
  });

  it('nothing signed, and the answer about the quote cannot be read: the record is left, not dropped', { timeout: 60_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store });
    let quote = '';
    let polled = false;
    const r = await withFailing(
      (m, u) => (polled ||= m === 'POST' && u.endsWith('/v1/mint/bolt11')) && m === 'POST' && u.endsWith('/v1/mint/bolt11'),
      async () => {
        const q = await w.wallet.createMintQuoteBolt11(64);
        quote = q.quote;
        return w.claimQuote(q.quote, 64);
      },
      // The claim's own polling is answered; once the mint request has been tried, a 400 with code 0 for the quote.
      (m, u) => {
        return polled && m === 'GET' && u.includes('/v1/mint/quote/bolt11/') ? new Response(JSON.stringify({ detail: 'oops', code: 0 }), { status: 400, headers: { 'content-type': 'application/json' } }) : undefined;
      },
    );
    assert.ok(r.error, 'the claim failed');
    assert.equal(recordsOf(store, quote), 1, `the quote is recorded (told: ${r.error?.name}: ${r.error?.message})`);
    const later = await ViewerWallet.open(MINT, { store });
    assert.equal(await later.takeBackInterrupted(), 64, 'claimed once the mint answers');
  });
});

describe('round 8: a paid top-up with no room to write it down (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('is claimed anyway and held in the tab until there is room, not forgotten', { timeout: 60_000 }, async () => {
    const q = new Quota();
    const store = q.store();
    const w = await ViewerWallet.open(MINT, { store });
    q.full();
    let quote = '';
    let error = '';
    try {
      const mq = await w.wallet.createMintQuoteBolt11(64);
      quote = mq.quote;
      await w.claimQuote(mq.quote, 64);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    }
    const state = await quoteRead(quote);
    assert.deepEqual({ error, quote: state, held: w.unsavedBalance }, { error: '', quote: 'ISSUED', held: 64 }, `claimed with no room: ${error}`);
    q.limit = Infinity;
    assert.equal(await w.saveUnsaved(), true, 'stored once there is room');
    assert.equal((await ViewerWallet.open(MINT, { store })).balance, 64);
  });
});
