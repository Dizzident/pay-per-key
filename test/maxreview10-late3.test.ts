/**
 * Max-effort review, round four (MAXREVIEW3.md, finding 32): a swap of a viewer's or a program's own wallet that the mint
 * carries out long after the wallet has given up on it (src/lib/viewer-wallet.ts). Says what should hold: until the mint
 * has decided, the money is shown as set aside, neither spendable nor gone; afterwards all of it is there again, less the
 * mint's fees, also after a restart, also what the payment itself was to be. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { getDecodedToken, type Proof } from '@cashu/cashu-ts';
import { fileWallet } from '../src/lib/file-store.ts';
import { kvCounters, newMnemonic, seedOptions } from '../src/lib/seed-wallet.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';
import { LIMITED, LOCKED_DB, PENDING, good, slowMint } from './maxreview10-lib.ts';
import { Quota } from './quota-store.ts';

type Mint = Awaited<ReturnType<typeof slowMint>>;
/** A wallet that can be closed and opened again, as a page is, or a program. */
type Reopen = () => Promise<ViewerWallet>;

const inBrowser = async (_: Cleanup, mint: Mint): Promise<Reopen> => {
  const store = new Quota().store();
  let w: ViewerWallet | undefined;
  return async () => (w?.pageGone(), (w = await ViewerWallet.open(mint.url, { store })));
};
const fromWords = async (_: Cleanup, mint: Mint): Promise<Reopen> => {
  const [store, m, words] = [new Quota().store(), new Map<string, string>(), newMnemonic()];
  const counters = kvCounters({ get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) }, 'vault:counter:');
  let w: ViewerWallet | undefined;
  return async () => (w?.pageGone(), (w = await ViewerWallet.open(mint.url, { store, walletOptions: seedOptions(words, counters) })));
};
const inProgram = async (clean: Cleanup, mint: Mint): Promise<Reopen> => {
  const path = join(await dirFor(clean), 'wallet.json');
  let store: (ProofStore & { close(): void }) | undefined;
  clean.add(() => store?.close());
  return async () => (store?.close(), (store = await fileWallet(path)), ViewerWallet.open(mint.url, { store }));
};
const kinds = [['a viewer’s wallet', inBrowser], ['a wallet from words', fromWords], ['a program’s wallet', inProgram]] as const;

const said = (e: Error) => e.message;
/** What a program does by itself, and a viewer at "Take it back". */
const settled = async (w: ViewerWallet) => {
  for (let i = 0; i < 40 && w.interruptedBalance; i++) (await w.takeBackInterrupted(), w.interruptedBalance && (await sleep(200)));
  return w;
};

describe('a wallet pays, and the mint carries it out long after the wallet has given up', { skip: noMint, timeout: 180_000 }, () => {
  for (const [who, kind] of kinds)
    for (const [what, pay] of [['pays 10', (w: ViewerWallet) => w.pay(10)], ['hands over 10', (w: ViewerWallet) => w.withdraw(10)]] as const) {
      if (who !== 'a viewer’s wallet' && what === 'hands over 10') continue;
      it(`${who} of 64 sat ${what}: set aside meanwhile, also after it is opened anew, and all of it back in the end`, async (t) => {
        const clean = new Cleanup();
        t.after(clean.run);
        const mint = await slowMint(clean);
        const open = await kind(clean, mint);
        let w = await open();
        await w.topUp(64);
        mint.next = 'at work';
        const first = await pay(w).then(() => 'paid', said);
        const seen = [w.balance, w.interruptedBalance];
        const more = await w.pay(20).then(() => 'paid', said); // (the money is not offered again)
        w = await open();
        const then = [w.balance, w.interruptedBalance];
        await w.takeBackInterrupted(); // (too early: nothing is decided)
        const early = [w.balance, w.interruptedBalance];
        await mint.go();
        const back = await good(await settled(w));
        t.diagnostic(`"${first}": ${seen[0]} sat in the wallet, ${seen[1]} set aside; 20 more: "${more}"; opened anew: ${then[0]} and ${then[1]}, asked too early: ${early[0]} and ${early[1]}; the mint carried out ${mint.done}; in the end ${w.balance} sat, ${back} of them good`);
        assert.equal(mint.done, 1, 'the mint did carry it out');
        assert.notEqual(first, 'paid', 'precondition: the wallet had given up');
        for (const x of [seen, then, early]) assert.deepEqual(x, [0, 64], 'under way: set aside, not spendable');
        assert.match(more, /insufficient balance/, 'not offered to the mint again');
        assert.ok(back >= 64 - 2 && back === w.balance, 'all of it is back, less the mint’s fee');
        assert.equal((await good(await open())), back, 'and stored');
      });
    }

  for (const [who, kind] of kinds)
    it(`${who} of 64 sat pays 10, and takes them back before the mint has begun: then it never can`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const open = await kind(clean, mint);
      let w = await open();
      await w.topUp(64);
      mint.silent = true; // (a gateway that has given up on this request, each time it is sent)
      mint.next = 'on its way';
      const first = await w.pay(10).then(() => 'paid', said);
      const seen = [w.balance, w.interruptedBalance];
      w = await open();
      const before = await good(await settled(w));
      await mint.go();
      const after = await good(w);
      t.diagnostic(`"${first}": ${seen[0]} sat in the wallet, ${seen[1]} set aside; taken back: ${before} good; then the mint carried out ${mint.done} of what came late: ${after} good`);
      assert.notEqual(first, 'paid', 'precondition: the wallet had given up');
      assert.deepEqual(seen, [0, 64], 'under way: set aside, not spendable');
      assert.equal(mint.done, 0, 'what came late is refused');
      assert.ok(after >= 64 - 2 && after === w.balance, 'all of it is there, less the mint’s fee');
    });

  for (const [what, meanwhile] of [['“database is locked”', LOCKED_DB], ['“too many requests”', LIMITED]] as const)
    for (const nut19 of [true, false])
      it(`the line breaks, and to the next try the mint says ${what} (${nut19 ? 'sent again by cashu-ts' : 'by the wallet'}): of the first, that says nothing`, async (t) => {
        const clean = new Cleanup();
        t.after(clean.run);
        const mint = await slowMint(clean, { nut19 });
        const w = await (await inBrowser(clean, mint))();
        await w.topUp(64);
        mint.meanwhile = meanwhile;
        mint.next = 'at work';
        const first = await w.pay(10).then(() => 'paid', said);
        const seen = [w.balance, w.interruptedBalance];
        mint.meanwhile = PENDING;
        await mint.go();
        const back = await good(await settled(w));
        t.diagnostic(`"${first}": ${seen[0]} sat in the wallet, ${seen[1]} set aside; asked again ${mint.turnedAway} time(s); in the end ${w.balance} sat, ${back} of them good`);
        assert.equal(mint.done, 1, 'the mint did carry it out');
        assert.ok(mint.turnedAway > 0, 'precondition: it was sent again');
        assert.deepEqual(seen, [0, 64], 'set aside, not spendable');
        assert.ok(back >= 64 - 2 && back === w.balance, 'all of it is back, less the mint’s fee');
      });

  it('a payment that only a limit on requests turns away, at the first try, changes nothing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await slowMint(clean);
    const w = await (await inBrowser(clean, mint))();
    await w.topUp(64);
    const real = globalThis.fetch;
    t.after(() => void (globalThis.fetch = real));
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => (String(input).endsWith('/v1/swap') ? new Response(LIMITED[1], { status: LIMITED[0] }) : real(input, init))) as typeof fetch;
    const first = await w.pay(10).then(() => 'paid', said);
    globalThis.fetch = real;
    t.diagnostic(`"${first}": ${w.balance} sat in the wallet, ${w.interruptedBalance} set aside`);
    assert.deepEqual([w.balance, w.interruptedBalance], [64, 0]);
    assert.equal(await good(w), 64);
    await w.pay(10);
  });
});

describe('a token that nobody took, taken back, and the mint carries that out long after the wallet has given up', { skip: noMint, timeout: 180_000 }, () => {
  for (const [who, kind] of kinds)
    for (const anew of [false, true])
      it(`${who}${anew ? ', opened anew' : ''}: it is back at the next try, not “spent by someone else”`, async (t) => {
        const clean = new Cleanup();
        t.after(clean.run);
        const mint = await slowMint(clean);
        const open = await kind(clean, mint);
        let w = await open();
        await w.topUp(64);
        const { token } = await w.pay(10);
        const ours = await good(w);
        mint.next = 'at work';
        const first = await w.takeBack(token);
        const meanwhile = await w.takeBack(token);
        await mint.go();
        if (anew) w = await open();
        const second = await w.takeBack(token);
        const now = await good(w);
        t.diagnostic(`first ${JSON.stringify(first)}, then ${JSON.stringify(meanwhile)}, in the end ${JSON.stringify(second)}; ${ours} sat good before, ${now} after, ${w.interruptedBalance} set aside; the mint carried out ${mint.done}`);
        assert.equal(mint.done, 1, 'the mint did carry it out');
        assert.ok('unsure' in first && 'unsure' in meanwhile, 'nothing is known yet');
        assert.ok('back' in second && second.back >= 9 || now >= ours + 9, 'it came back');
        assert.equal(w.balance, now, 'and nothing else is shown');
        assert.equal(w.interruptedBalance, 0, 'nor counted twice');
      });

  it('proofs restored after a crash (a channel’s change): taken in at the next try, not given up as spent', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await slowMint(clean);
    const w = await (await inBrowser(clean, mint))();
    await w.topUp(64);
    const proofs: Proof[] = getDecodedToken((await w.pay(10)).token, w.wallet.keyChain.getAllKeysetIds()).proofs;
    const ours = await good(w);
    mint.next = 'at work';
    const first = await w.adopt(proofs).catch(said);
    await mint.go();
    const second = await w.adopt(proofs).catch(said);
    const now = await good(w);
    t.diagnostic(`first ${JSON.stringify(first)}, then ${JSON.stringify(second)}; ${ours} sat good before, ${now} after; the mint carried out ${mint.done}`);
    assert.equal(mint.done, 1, 'the mint did carry it out');
    assert.equal(typeof first, 'string', 'not known: whoever has a record of them keeps it');
    assert.ok(now >= ours + 9, 'they came in');
  });
});

describe('a payment left unfinished keeps the room it needs', { skip: noMint, timeout: 120_000 }, () => {
  for (const how of ['at work', 'on its way'] as const)
    it(`(the mint: ${how}) with the storage filled to the brim meanwhile, all of it still comes back`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const quota = new Quota();
      const store = quota.store();
      const w = await ViewerWallet.open(mint.url, { store });
      await w.topUp(200);
      mint.silent = true;
      mint.next = how;
      await assert.rejects(w.pay(100));
      const aside = w.interruptedBalance;
      w.pageGone();
      quota.full(); // another tab, another site's data: not one character left
      if (how === 'at work') await mint.go();
      const next = await ViewerWallet.open(mint.url, { store });
      const problem = () => next.storageProblem;
      await next.takeBackInterrupted();
      if (how === 'on its way') await mint.go();
      const all = await good(next);
      t.diagnostic(`${aside} sat set aside; ${next.balance} in the end, ${all} good; ${next.interruptedBalance} still set aside; ${problem() ?? 'no trouble with the storage'}`);
      assert.ok(aside > 0 && all >= 200 - 2 && next.balance === all, 'all of it is back');
      assert.equal(await good(await ViewerWallet.open(mint.url, { store })), all, 'and stored');
      assert.deepEqual([...store.m.keys()].filter((k) => !k.startsWith('p:')), [], 'nothing else is left behind');
    });

  it('a token already handed over is not taken back with its payment’s change, though that could not be stored', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await slowMint(clean);
    const quota = new Quota();
    const store = quota.store();
    const w = await ViewerWallet.open(mint.url, { store });
    await w.topUp(200);
    const real = globalThis.fetch;
    t.after(() => void (globalThis.fetch = real));
    // (The room is gone by the time the mint has answered.)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const r = await real(input, init);
      if (String(input).endsWith('/v1/swap')) quota.limit = 0;
      return r;
    }) as typeof fetch;
    const { token } = await w.pay(20);
    globalThis.fetch = real;
    const unsaved = w.unsavedBalance;
    w.pageGone();
    quota.limit = Infinity;
    const next = await ViewerWallet.open(mint.url, { store });
    const back = await next.takeBackInterrupted();
    const paid = getDecodedToken(token, next.wallet.keyChain.getAllKeysetIds()).proofs;
    const states = await next.wallet.checkProofsStates(paid);
    t.diagnostic(`20 paid; ${unsaved} sat of change not stored; ${back} taken back after a restart; the token is ${states.map((x) => x.state).join(', ')}`);
    assert.ok(unsaved > 0, 'precondition');
    assert.equal(back, unsaved, 'the change, not the token too');
    const have = new Set((next as unknown as { proofs: Proof[] }).proofs.map((p) => p.secret));
    assert.ok(!paid.some((p) => have.has(p.secret)));
    assert.ok(states.every((x) => x.state === 'UNSPENT'), 'whoever was given it can redeem it');
  });
});
