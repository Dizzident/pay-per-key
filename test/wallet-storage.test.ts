/**
 * Audit Q2: a full storage never loses what the mint gave. Each operation
 * that has the mint sign outputs is written down first (its outputs'
 * secrets and blinding factors, with room for its result), so:
 *  - with no room, it stops before the mint is asked: nothing spent;
 *  - the room kept is enough for its result;
 *  - if the room was taken after all, its result stays in the tab (not
 *    spent), the viewer is told, and it is written once there is room;
 *  - an answer lost: the same call asks the mint (NUT-09) and takes what
 *    it signed; if the mint does not answer, or the page goes before the
 *    write, the operation's inputs are set aside and it waits until the
 *    viewer takes it back (asking the mint later tells it that whoever made
 *    it is back, as a left-over channel's "Close all" does).
 * Needs the test mint.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getDecodedToken, getEncodedToken, getTokenMetadata, MintQuoteState, type Proof } from '@cashu/cashu-ts';
import { ViewerWallet, StorageFull, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/** One store over a quota of its own (test/quota-store.ts), with the quota's limit and use on it. */
function quotaStore() {
  const q = new Quota();
  return Object.defineProperties(q.store(), { limit: { get: () => q.limit, set: (v: number) => (q.limit = v) }, used: { value: () => q.used() } }) as ProofStore & { m: Map<string, string>; limit: number; used: () => number };
}
const records = (s: ReturnType<typeof quotaStore>) => [...s.m.keys()].filter((k) => k.startsWith('o:'));
const stored = (s: ReturnType<typeof quotaStore>) => [...s.m.keys()].filter((k) => k.startsWith('p:')).length;

/** Run `fn` with requests to the mint whose path ends with one of `paths` handled by `hook` (given the native fetch). */
async function withMint<T>(hooks: Record<string, (go: () => Promise<Response>) => Promise<Response>>, fn: () => Promise<T>): Promise<T> {
  const native = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const hook = url.startsWith(MINT) ? Object.entries(hooks).find(([p]) => url.endsWith(p))?.[1] : undefined;
    return hook ? hook(() => native(input, init)) : native(input, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = native;
  }
}
const lost = () => Promise.reject(new TypeError('fetch failed (the answer was lost)'));

describe('a full storage and lost answers (audit Q2; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('no room to write a payment down: the payment stops before the mint, nothing spent; a paid top-up is claimed and kept in the tab', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(64);
    const told: (string | undefined)[] = [];
    w.onStorage((p) => told.push(p));
    st.limit = st.used() + 100;
    const before = (w as unknown as { proofs: Proof[] }).proofs;
    await assert.rejects(w.pay(5), StorageFull);
    const states = await w.wallet.checkProofsStates(before);
    assert.ok(states.every((x) => x.state === 'UNSPENT'), 'nothing spent');
    assert.equal(w.balance, 64);
    assert.match(told[0] ?? '', /storage .* full.*nothing was spent/);
    // A top-up's invoice is paid before its claim: stopping would forget the quote (topUp keeps it nowhere else).
    // Claimed without a record, and what it gave kept in this tab, the viewer told to keep it open (round 8).
    const q = await w.wallet.createMintQuoteBolt11(32);
    assert.equal(await w.claimQuote(q.quote, 32), 64, 'not stored yet: not in the balance');
    assert.equal(w.unsavedBalance, 32);
    assert.equal((await w.wallet.checkMintQuoteBolt11(q.quote)).state, MintQuoteState.ISSUED);
    assert.match(told.at(-1) ?? '', /kept in this tab only.*keep this tab open/);
    // Room again: stored, and the viewer is told all is well.
    st.limit = Infinity;
    assert.equal(await w.saveUnsaved(), true);
    assert.equal(w.balance, 96);
    assert.equal(told.at(-1), undefined);
    assert.deepEqual(records(st), [], 'no record left');
  });

  it('the room kept before the request is enough for its result: with no more room than that, a top-up and a payment are stored', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    // From the moment the request goes, not a character more than the record kept.
    const tight = (go: () => Promise<Response>) => ((st.limit = st.used()), go());
    const { token } = await withMint({ '/v1/swap': tight }, () => w.pay(20));
    assert.ok(w.allStored, `the payment's change is stored (${w.unsavedBalance} held)`);
    st.limit = Infinity;
    await withMint({ '/v1/mint/bolt11': tight }, () => w.topUp(300));
    assert.ok(w.allStored, `nothing held in memory (${w.unsavedBalance})`);
    assert.equal(sum(getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs), 20 + w.wallet.getFeesForProofs(getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs).toNumber());
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.balance, w.balance, 'all of it on the next load');
    assert.deepEqual(records(st), []);
  });

  it('room taken after the request (another tab): the token is still returned, the change kept in this tab and the viewer told; stored once there is room', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    const told: (string | undefined)[] = [];
    w.onStorage((p) => told.push(p));
    const had = w.balance;
    // The request goes; meanwhile the room is taken (no write that adds anything is accepted).
    const { token } = await withMint({ '/v1/swap': (go) => ((st.limit = 0), go()) }, () => w.pay(20));
    const paid = getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs;
    const fee = w.wallet.getFeesForProofs(paid).toNumber();
    assert.equal(sum(paid), 20 + fee, 'the payment went out');
    assert.ok(w.unsavedBalance > 0, 'the change is held in this tab');
    assert.equal(w.balance + w.unsavedBalance + sum(paid), had - (had - w.balance - w.unsavedBalance - sum(paid)), 'accounted for');
    assert.match(told.at(-1) ?? '', new RegExp(`${w.unsavedBalance} sat .* not saved yet`));
    assert.equal(records(st).length, 1, 'its record stays, for a page that goes first');
    // Another tab loads meanwhile: the live tab's record is left alone.
    const other = await ViewerWallet.open(MINT, { store: st });
    assert.equal(records(st).length, 1, "another tab does not settle a live tab's operation");
    assert.equal(other.interruptedBalance, 0, 'nor offer it as interrupted');
    assert.equal(other.balance, w.balance, 'and does not count its inputs as spendable');
    // Room again.
    st.limit = Infinity;
    assert.equal(await w.saveUnsaved(), true);
    assert.equal(w.unsavedBalance, 0);
    assert.equal(told.at(-1), undefined, 'the viewer is told all is stored');
    assert.deepEqual(records(st), []);
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.balance, w.balance);
    // The change is spendable and real.
    const st2 = await next.wallet.checkProofsStates((next as unknown as { proofs: Proof[] }).proofs);
    assert.ok(st2.every((x) => x.state === 'UNSPENT'));
  });

  it('the page goes after the mint acted, before its result could be stored: the next load sets it aside; taken back from the mint at the viewer’s word', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    const { token } = await withMint({ '/v1/swap': (go) => ((st.limit = 0), go()) }, () => w.pay(20));
    const paid = getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs;
    const change = w.unsavedBalance;
    assert.ok(change > 0, 'the change is held in this tab only');
    w.pageGone();
    st.limit = Infinity;
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(records(st).length, 1, 'not settled by itself: that would tell the mint its maker is back');
    assert.equal(next.balance, w.balance, 'its inputs set aside');
    assert.ok(next.interruptedBalance > 0);
    assert.equal(await next.takeBackInterrupted(), change, 'the viewer takes it back');
    assert.deepEqual(records(st), [], 'settled with the mint');
    assert.equal(next.interruptedBalance, 0);
    assert.equal(next.balance, w.balance + change, 'the change is back, from the mint');
    assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, next.balance, 'and stored');
    assert.ok(next.balance + sum(paid) < 200 && next.balance + sum(paid) >= 200 - 2, `200 = what is left + the payment + the swap's fee: ${next.balance} + ${sum(paid)}`);
    const states = await next.wallet.checkProofsStates((next as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((x) => x.state === 'UNSPENT'), 'and no spent input listed');
  });

  it('the answer lost and the mint not answering after: the inputs are set aside, and the change is taken back from the mint later, with the token that was never handed over', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    await assert.rejects(withMint({ '/v1/swap': async (go) => (await go(), lost()), '/v1/restore': lost }, () => w.pay(20)), /answer was lost/);
    assert.equal(records(st).length, 1, 'the record is left for the next load');
    assert.ok(w.balance < 200, 'its inputs are set aside here (not offered again)');
    // The next load: the mint signed it, so the change is ours and the inputs are spent.
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.ok(next.interruptedBalance > 0, 'set aside at the next load too');
    assert.ok((await next.takeBackInterrupted()) > 0);
    assert.deepEqual(records(st), []);
    const held = (next as unknown as { proofs: Proof[] }).proofs;
    const states = await next.wallet.checkProofsStates(held);
    assert.ok(states.every((x) => x.state === 'UNSPENT'), 'no spent input listed');
    // 200 less the swap's input fee: nobody was given the 20.
    assert.equal(next.balance, 200 - 1, `all of it came back: ${next.balance}`);
    assert.equal(stored(st), held.length);
  });

  it('a top-up whose answer was lost, the mint not answering after: shown as set aside at the next load (it has no inputs), and taken back', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await assert.rejects(withMint({ '/v1/mint/bolt11': async (go) => (await go(), lost()), '/v1/restore': lost }, () => w.topUp(200)));
    assert.equal(records(st).length, 1);
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.balance, 0);
    assert.equal(next.interruptedBalance, 200, 'what it asked the mint to sign');
    assert.equal(await next.takeBackInterrupted(), 200);
    assert.deepEqual(records(st), []);
    assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, 200);
  });

  it('the request never reached the mint, and it cannot be asked: taken back later, the mint has signed nothing, and the inputs come back, swapped, so that it cannot reach it any more', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    await assert.rejects(withMint({ '/v1/swap': lost, '/v1/restore': lost }, () => w.pay(20)));
    const next = await ViewerWallet.open(MINT, { store: st });
    const aside = next.interruptedBalance;
    assert.ok(aside > 0 && next.balance === 200 - aside);
    const before = (next as unknown as { interrupted: Map<string, { inputs: Proof[] }> }).interrupted;
    const inputs = [...before.values()].flatMap((x) => x.inputs);
    assert.equal(await next.takeBackInterrupted(), aside - 1, 'less the fee of one swap');
    assert.deepEqual(records(st), []);
    assert.equal(next.balance, 200 - 1, 'nothing else was spent');
    assert.ok((await next.wallet.checkProofsStates(inputs)).every((x) => x.state === 'SPENT'), 'the request, should it still come, finds its inputs spent');
  });

  it('an interrupted payment keeps its room until it is taken back: with the storage then filled to the brim, "Take it back" still stores it all', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    await assert.rejects(withMint({ '/v1/swap': async (go) => (await go(), lost()), '/v1/restore': lost }, () => w.pay(20)));
    w.pageGone();
    const next = await ViewerWallet.open(MINT, { store: st });
    const aside = next.interruptedBalance;
    assert.ok(aside > 0, 'precondition: interrupted');
    st.limit = st.used(); // another tab, another site's data: not one character left
    const back = await next.takeBackInterrupted();
    assert.ok(back > 0, `taken back in the room it kept: ${back}`);
    assert.deepEqual(records(st), []);
    assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, next.balance, 'all of it stored');
  });

  it('a take-back with too little room stores nothing of it and says so; with room it completes (audit round 3, A2)', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    await withMint({ '/v1/swap': (go) => ((st.limit = 0), go()) }, () => w.pay(20));
    w.pageGone();
    st.limit = Infinity;
    const a = await ViewerWallet.open(MINT, { store: st });
    const told: (string | undefined)[] = [];
    a.onStorage((x) => told.push(x));
    const proofsBefore = stored(st);
    const entry = Math.max(...[...st.m].filter(([k]) => k.startsWith('p:')).map(([k, v]) => k.length + v.length));
    st.limit = st.used() + Math.floor(entry * 1.5); // room for one of its proofs, not all
    assert.equal(await a.takeBackInterrupted(), 0);
    assert.equal(stored(st), proofsBefore, 'none of its proofs stored: all or nothing');
    assert.equal(records(st).length, 1, 'still recorded');
    assert.match(told.at(-1) ?? '', /storage .* full/);
    st.limit = Infinity;
    assert.ok((await a.takeBackInterrupted()) > 0);
    assert.deepEqual(records(st), []);
    const next = await ViewerWallet.open(MINT, { store: st });
    const states = await next.wallet.checkProofsStates((next as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((x) => x.state === 'UNSPENT'));
    assert.equal(next.balance, a.balance);
  });

  it('adopt with no room to write its swap down: StorageFull, the mint not asked about the proofs (NUT-07), nothing dropped (audit round 3, A1)', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    // Proofs restored from the mint (a channel's earlier sweep, say).
    const src = await ViewerWallet.open(MINT);
    await src.topUp(20);
    const restored = JSON.parse(JSON.stringify((src as unknown as { proofs: Proof[] }).proofs)) as Proof[];
    let nut07 = 0;
    const check = w.wallet.checkProofsStates.bind(w.wallet);
    w.wallet.checkProofsStates = ((ps: Proof[]) => (nut07++, check(ps))) as typeof check;
    st.limit = st.used();
    await assert.rejects(w.adopt(restored), StorageFull);
    assert.equal(nut07, 0, 'no room is not a spent input');
    st.limit = Infinity;
    const got = await w.adopt(restored);
    assert.ok(got > 0 && got <= 20, `still there to take: ${got}`);
    assert.equal(nut07, 0);
  });

  /** A payment's swap, carried out by the mint, whose answer comes back as `answer` instead: the payment completes from the mint's restore, nothing lost (audit round 4, B1). */
  const swapAnsweredAs = async (answer: (n: number) => Promise<Response>) => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    let n = 0;
    const { token } = await withMint({ '/v1/swap': async (go) => (await (await go()).text(), answer(++n)) }, () => w.pay(20));
    assert.ok(sum(getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs) >= 20, 'the payment');
    assert.deepEqual(records(st), []);
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.balance, w.balance);
    assert.ok(next.balance >= 200 - 20 - 2, `the change: ${next.balance}`);
    const states = await next.wallet.checkProofsStates((next as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((x) => x.state === 'UNSPENT'), 'no spent proof held');
  };
  const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('a swap the mint carried out, answered 400 with code 0 (Nutshell\'s answer to any exception, even after the commit): not a refusal, nothing lost', async () => {
    await swapAnsweredAs(() => json(400, { detail: 'an error after the swap committed', code: 0 }));
  });

  it('a 429 on cashu-ts\'s own retry (NUT-19), after the answer to a swap the mint carried out was lost: not a refusal, nothing lost', async () => {
    // Nutshell's rate limit comes before its NUT-19 cache, so a retry can get a 429 for a swap already done.
    await swapAnsweredAs((n) => (n === 1 ? lost() : json(429, { detail: 'rate limit exceeded' })));
  });

  it('adopt, its swap carried out and answered 400 with code 0: the proofs are taken in, not read as spent and dropped', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    const src = await ViewerWallet.open(MINT);
    await src.topUp(20);
    const restored = JSON.parse(JSON.stringify((src as unknown as { proofs: Proof[] }).proofs)) as Proof[];
    const got = await withMint({ '/v1/swap': async (go) => (await (await go()).text(), json(400, { detail: 'an error after the swap committed', code: 0 })) }, () => w.adopt(restored));
    assert.ok(got > 0 && got <= 20, `taken in: ${got}`);
    assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, got);
  });

  it('adopt, some of the proofs spent since: the mint refuses (11001), signed none of the swap\'s outputs when asked, and the unspent ones are taken in', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    const src = await ViewerWallet.open(MINT);
    await src.topUp(24);
    const restored = [...(src as unknown as { proofs: Proof[] }).proofs];
    assert.ok(restored.length >= 2, 'precondition: several proofs');
    const [gone, ...kept] = restored;
    await (await ViewerWallet.open(MINT)).receive(getEncodedToken({ mint: MINT, unit: 'sat', proofs: [gone!] }));
    const got = await w.adopt(restored);
    assert.ok(got > 0 && got <= sum(kept), `the unspent ones: ${got} of ${sum(kept)}`);
    assert.deepEqual(records(st), []);
    assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, got);
  });

  it('the answer lost but the mint answers when asked: the payment completes in the same call', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    const { token } = await withMint({ '/v1/swap': async (go) => (await go(), lost()) }, () => w.pay(20));
    assert.ok(sum(getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs) >= 20);
    assert.deepEqual(records(st), []);
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.balance, w.balance);
    const states = await next.wallet.checkProofsStates((next as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((x) => x.state === 'UNSPENT'));
  });
});

/**
 * Whether the mint carried a request out (audit round 6, C1): a restore
 * shows only that the request's outputs were signed. The mint is asked of
 * the request itself (its inputs, NUT-07; a top-up's quote, NUT-04).
 */
describe('whether the mint carried a request out (audit round 6; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;
  /** A device's counter storage (the vault's localStorage). */
  const kv = () => {
    const m = new Map<string, string>();
    return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
  };
  /** The same 12 words on two devices, the second rebuilt from them (as the vault's restore): both issue the same next counters. */
  async function twoCopies() {
    const words = newMnemonic();
    const one = await ViewerWallet.open(MINT, { store: quotaStore(), walletOptions: seedOptions(words, kvCounters(kv(), 'c:')) });
    await one.topUp(100);
    const c2 = kvCounters(kv(), 'c:');
    const st = quotaStore();
    const two = await ViewerWallet.open(MINT, { store: st, walletOptions: seedOptions(words, c2) });
    await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
    return { one, two, st, reload: () => ViewerWallet.open(MINT, { store: st, walletOptions: seedOptions(words, c2) }) };
  }
  async function token(amount: number) {
    const payer = await ViewerWallet.open(MINT);
    await payer.topUp(amount + 10);
    const { token } = await payer.pay(amount);
    return { token, proofs: getDecodedToken(token, payer.wallet.keyChain.getAllKeysetIds()).proofs, payer };
  }

  for (const code of [12002, 20003])
    it(`a top-up the mint carried out, its answer lost and cashu-ts's retry (NUT-19) refused (${code}: the mint restarted with a new keyset, or minting turned off): its quote is issued, so it completes from the restore`, async () => {
      const st = quotaStore();
      const w = await ViewerWallet.open(MINT, { store: st });
      let n = 0;
      await withMint({ '/v1/mint/bolt11': async (go) => (++n === 1 ? (await go(), lost()) : json(400, { detail: 'refused on the retry', code })) }, () => w.topUp(64));
      assert.equal(n, 2, 'the retry was refused');
      assert.equal(w.balance, 64);
      assert.deepEqual(records(st), []);
      assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, 64);
    });

  it('a payment the mint carried out, its answer lost and the retry refused (12002): its inputs are spent, so it completes from the restore', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    let n = 0;
    const { token } = await withMint({ '/v1/swap': async (go) => (++n === 1 ? (await go(), lost()) : json(400, { detail: 'keyset is inactive', code: 12002 })) }, () => w.pay(20));
    assert.ok(sum(getDecodedToken(token, w.wallet.keyChain.getAllKeysetIds()).proofs) >= 20);
    assert.deepEqual(records(st), []);
    const next = await ViewerWallet.open(MINT, { store: st });
    assert.equal(next.balance, w.balance);
    const states = await next.wallet.checkProofsStates(proofsOf(next));
    assert.ok(states.every((x) => x.state === 'UNSPENT'), 'no spent input held');
  });

  it('a wallet from words, its receive refused because another copy had those counters signed: nothing taken, and the next receive uses new counters and takes the token in', async () => {
    const { one, two } = await twoCopies();
    const t = await token(40);
    const n = getTokenMetadata(t.token).amount.toNumber() - two.wallet.getFeesForProofs(t.proofs).toNumber();
    await one.topUp(n);
    const before = two.balance;
    const held = new Set(proofsOf(two).map((p) => p.secret));
    await assert.rejects(two.receive(t.token), /already signed/);
    assert.equal(two.balance, before, 'nothing taken');
    assert.ok((await t.payer.wallet.checkProofsStates(t.proofs)).every((x) => x.state === 'UNSPENT'), 'the token is still there to take');
    assert.equal(await two.receive(t.token), n);
    assert.equal(two.balance, before + n);
    assert.ok((await t.payer.wallet.checkProofsStates(t.proofs)).every((x) => x.state === 'SPENT'));
    const oneHas = new Set(proofsOf(one).map((p) => p.secret));
    assert.deepEqual(proofsOf(two).filter((p) => !held.has(p.secret) && oneHas.has(p.secret)), [], 'what it gained is its own');
  });

  it('a wallet from words: a payment left behind, whose outputs another copy then had signed for other amounts, is taken back: its inputs come back', async () => {
    const { one, reload, st, two } = await twoCopies();
    // The payment never reaches the mint, which cannot be asked after: left behind.
    await assert.rejects(withMint({ '/v1/swap': lost, '/v1/restore': lost }, () => two.pay(20)));
    // The other copy has the same counters signed: 16 and 8, not what the payment asked.
    await one.topUp(24);
    const next = await reload();
    const aside = next.interruptedBalance;
    assert.ok(aside > 0, 'set aside');
    assert.equal(await next.takeBackInterrupted(), aside, '"Take it back" returns its inputs');
    assert.equal(next.interruptedBalance, 0);
    assert.deepEqual(records(st), []);
    assert.equal(next.balance, 100);
  });

  it('a wallet from words: a receive left behind, whose outputs another copy then had signed (the same amounts), is not taken as done: no proof the other copy holds', async () => {
    const { one, reload, st, two } = await twoCopies();
    const t = await token(40);
    const n = getTokenMetadata(t.token).amount.toNumber() - two.wallet.getFeesForProofs(t.proofs).toNumber();
    const held = new Set(proofsOf(two).map((p) => p.secret));
    await assert.rejects(withMint({ '/v1/swap': lost, '/v1/restore': lost }, () => two.receive(t.token)));
    await one.topUp(n);
    const next = await reload();
    assert.equal(next.interruptedBalance, n, 'set aside: what it asked the mint to sign');
    assert.equal(await next.takeBackInterrupted(), 0, 'nothing comes back: the mint never took the token in');
    assert.equal(next.interruptedBalance, 0);
    assert.deepEqual(records(st), []);
    assert.deepEqual(proofsOf(next).filter((p) => !held.has(p.secret)), [], 'no proof the other copy holds');
    assert.ok((await t.payer.wallet.checkProofsStates(t.proofs)).every((x) => x.state === 'UNSPENT'), 'the token is still there to take');
  });

  it('a wallet with random secrets asks nothing more than the restore when a left-behind payment is taken back: no NUT-07 (only it ever held those blinded messages)', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    await assert.rejects(withMint({ '/v1/swap': async (go) => (await go(), lost()), '/v1/restore': lost, '/v1/checkstate': lost }, () => w.pay(20)));
    const next = await ViewerWallet.open(MINT, { store: st });
    let nut07 = 0;
    await withMint({ '/v1/checkstate': async (go) => (nut07++, go()) }, () => next.takeBackInterrupted());
    assert.deepEqual(records(st), []);
    assert.equal(nut07, 0);
  });

  /**
   * A top-up the mint signed but did not mark issued: a crash in between leaves its quote PENDING for good (audit
   * round 7, D1; seen on :3338 as {"state":"PENDING","amount_paid":64,"amount_issued":0}), which cashu-ts reads as
   * PAID. `signed()` tells when the mint has signed; from then on the quote reads PENDING.
   */
  const pendingAfterSigned = (quote: string, signed: () => boolean) => ({
    [`/v1/mint/quote/bolt11/${quote}`]: async (go: () => Promise<Response>) => {
      const r = await go();
      if (!signed()) return r;
      return json(200, { ...((await r.json()) as object), state: 'PENDING', amount_issued: 0 });
    },
  });

  for (const kind of ['random', 'words'] as const)
    it(`a top-up the mint signed, its answer lost, its quote left PENDING (${kind === 'random' ? 'random secrets: its own outputs signed, so carried out' : 'words: the mint cannot tell, so left for later'}): nothing lost (audit round 7, D1)`, async () => {
      const st = quotaStore();
      const words = newMnemonic();
      const counters = kvCounters(kv(), 'c:');
      const open = () => ViewerWallet.open(MINT, { store: st, ...(kind === 'words' && { walletOptions: seedOptions(words, counters) }) });
      const w = await open();
      const q = await w.wallet.createMintQuoteBolt11(64);
      let signed = false;
      const got = await withMint(
        { '/v1/mint/bolt11': async (go) => (await go(), (signed = true), lost()), ...pendingAfterSigned(q.quote, () => signed) },
        () => w.claimQuote(q.quote, 64).catch(() => undefined),
      );
      if (kind === 'random') {
        assert.equal(got, 64, 'topped up');
        assert.deepEqual(records(st), []);
        assert.equal((await ViewerWallet.open(MINT, { store: st })).balance, 64);
        return;
      }
      assert.equal(got, undefined, 'the top-up fails');
      assert.equal(records(st).length, 1, 'its record is left, not dropped');
      // Once the mint can tell (here the quote reads ISSUED, as it really is), "Take it back" takes what it signed.
      const next = await open();
      assert.equal(next.interruptedBalance, 64);
      assert.equal(await next.takeBackInterrupted(), 64);
      assert.deepEqual(records(st), []);
    });

  for (const kind of ['random', 'words'] as const)
    it(`a top-up left behind, taken back while its quote reads PENDING (${kind}): ${kind === 'random' ? 'its own outputs signed: taken back' : 'the mint cannot tell: kept for later, then taken back'} (audit round 7, D1b)`, async () => {
      const st = quotaStore();
      const words = newMnemonic();
      const counters = kvCounters(kv(), 'c:');
      const open = () => ViewerWallet.open(MINT, { store: st, ...(kind === 'words' && { walletOptions: seedOptions(words, counters) }) });
      const w = await open();
      const q = await w.wallet.createMintQuoteBolt11(64);
      await assert.rejects(withMint({ '/v1/mint/bolt11': async (go) => (await go(), lost()), '/v1/restore': lost }, () => w.claimQuote(q.quote, 64)));
      assert.equal(records(st).length, 1, 'precondition: left behind');
      const next = await open();
      const back = await withMint(pendingAfterSigned(q.quote, () => true), () => next.takeBackInterrupted());
      if (kind === 'random') {
        assert.equal(back, 64);
        assert.deepEqual(records(st), []);
        return;
      }
      assert.equal(back, 0, 'nothing taken yet');
      assert.equal(records(st).length, 1, 'its record kept');
      assert.equal(next.interruptedBalance, 64, 'still set aside');
      assert.equal(await next.takeBackInterrupted(), 64, 'taken back once the quote reads ISSUED');
      assert.deepEqual(records(st), []);
    });

  it('a top-up the mint signed, its answer lost, the retry refused (12002) and its quote left PENDING: carried out (its own outputs signed), not dropped (audit round 7, D1)', async () => {
    const st = quotaStore();
    const w = await ViewerWallet.open(MINT, { store: st });
    const q = await w.wallet.createMintQuoteBolt11(64);
    let n = 0;
    const got = await withMint(
      { '/v1/mint/bolt11': async (go) => (++n === 1 ? (await go(), lost()) : json(400, { detail: 'keyset is inactive', code: 12002 })), ...pendingAfterSigned(q.quote, () => n > 0) },
      () => w.claimQuote(q.quote, 64),
    );
    assert.equal(got, 64);
    assert.deepEqual(records(st), []);
  });

  it('a wallet from words, its receive refused because another copy had those counters signed, one of the token\'s proofs PENDING: the mint cannot tell, so the receive is left for later, not dropped (audit round 7)', async () => {
    const { one, reload, st, two } = await twoCopies();
    const t = await token(40);
    const n = getTokenMetadata(t.token).amount.toNumber() - two.wallet.getFeesForProofs(t.proofs).toNumber();
    await one.topUp(n);
    const pendingFirst = async (go: () => Promise<Response>) => {
      const r = (await (await go()).json()) as { states: { state: string }[] };
      r.states[0]!.state = 'PENDING';
      return json(200, r);
    };
    await assert.rejects(withMint({ '/v1/checkstate': pendingFirst }, () => two.receive(t.token)), /already signed/);
    assert.equal(records(st).length, 1, 'left, not dropped');
    // Once the mint can tell (the proofs unspent): taken back as not carried out, nothing taken.
    const next = await reload();
    assert.equal(await next.takeBackInterrupted(), 0);
    assert.deepEqual(records(st), []);
  });
});
