/**
 * Round 11 (audit round 10 check: G1, G1b, G1c, G2;
 * test/audit-round10.test.ts has the auditor's). A guard for G1's fix, not
 * a fail-first test (0070e82 never kept two records of one quote): a claim
 * refused for its keyset by part of the mint is kept until a claim of the
 * quote is signed. While both are kept, the viewer is shown one top-up set
 * aside, not two; and their take-backs, one by one, bring it in once.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));
const methodOf = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

describe('round 11 (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a claim refused for its keyset by part of the mint, then the network fails: one top-up shown set aside, brought in once', { timeout: 120_000 }, async () => {
    const store = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store });
    // The first mint request meets an instance that has not loaded the keyset (12002); every later one, a network
    // failure. The keyset stays active at the mint.
    const native = globalThis.fetch;
    let mintRequests = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (methodOf(input, init) === 'POST' && urlOf(input).endsWith('/v1/mint/bolt11')) {
        if (++mintRequests === 1) return new Response(JSON.stringify({ detail: 'keyset is inactive, cannot sign messages', code: 12002 }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        throw new TypeError('the network failed');
      }
      return native(input, init);
    }) as typeof fetch;
    let error = '';
    try {
      await w.topUp(64).catch((e: Error) => void (error = e.name));
    } finally {
      globalThis.fetch = native;
    }
    const records = [...store.m.keys()].filter((k) => k.startsWith('o:')).length;
    assert.deepEqual({ error, records, shown: w.interruptedBalance }, { error: 'PaidNotReceived', records: 2, shown: 64 }, 'both claims kept, shown as one top-up');
    const later = await ViewerWallet.open(MINT, { store });
    assert.equal(later.interruptedBalance, 64, 'at the next load too');
    const back = await later.takeBackInterrupted();
    assert.deepEqual(
      { back, balance: later.balance, setAside: later.interruptedBalance, records: [...store.m.keys()].filter((k) => k.startsWith('o:')).length },
      { back: 64, balance: 64, setAside: 0, records: 0 },
    );
  });
});
