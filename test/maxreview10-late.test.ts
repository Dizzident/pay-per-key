/**
 * Max-effort review, round four (MAXREVIEW3.md, finding 32): the line to the mint breaks while the mint is still at work
 * on a swap. Until that is through it says "proofs are pending" (Nutshell: 11002), and that it has signed nothing. Says what
 * should hold: "not yet" is not taken for "never", and what the swap has made is not lost. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { P2PKBuilder, hashToCurve } from '@cashu/cashu-ts';
import { join } from 'node:path';
import { fileWallet } from '../src/lib/file-store.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { continueEndowment, endowBackup, planEndowment, type EndowmentDraft } from '../src/tube/endowment.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';
import { dirFor, openPurse } from './maxreview3-lib.ts';
import { backedUp } from './maxreview6-lib.ts';
import { Quota } from './quota-store.ts';

const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);
const Y = (secret: string) => hashToCurve(new TextEncoder().encode(secret)).toHex(true);

/**
 * The test mint, reached through a proxy. Once `slow` is set, the next swap takes that long (ms), and the line to whoever
 * asked for it breaks at once. `working`: the mint is at it.
 */
async function slowMint(clean: Cleanup) {
  const s = { slow: 0, working: false, done: 0, refused: 0 };
  const atWork = new Set<string>();
  const h = await listen(async (req, res) => {
    const [path, body] = [req.url ?? '/', (await bodyOf(req)).toString()];
    const json = (status: number, x: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    const real = async () => {
      const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
      return { status: r.status, text: await r.text() };
    };
    if (path === '/v1/swap') {
      const ys = (JSON.parse(body) as { inputs: { secret: string }[] }).inputs.map((p) => Y(p.secret));
      if (ys.some((y) => atWork.has(y))) return s.refused++, json(400, { detail: 'proofs are pending.', code: 11002 });
      if (s.slow) {
        const ms = s.slow;
        s.slow = 0;
        s.working = true;
        ys.forEach((y) => atWork.add(y));
        req.socket.destroy();
        await sleep(ms);
        const { status } = await real();
        if (status === 200) s.done++;
        atWork.clear();
        s.working = false;
        return;
      }
    }
    const { status, text } = await real();
    if (path === '/v1/checkstate' && status === 200 && atWork.size) {
      const x = JSON.parse(text) as { states: { Y: string; state: string }[] };
      return json(200, { ...x, states: x.states.map((y) => (atWork.has(y.Y) ? { ...y, state: 'PENDING' } : y)) });
    }
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(text);
  });
  clean.add(h.close);
  return Object.assign(s, { url: h.url });
}

describe('the line to the mint breaks while the mint is at work on a swap', { skip: noMint, timeout: 120_000 }, () => {
  for (const [title, slow] of [['of what pays a backup ahead: the program has its record still, and goes on from it (control: a mint that is quick)', 0], ['of what pays a backup ahead: the program has its record still, and goes on from it', 4_000]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const b = await backedUp(clean, mint.url, 12, 0);
      const o = { wallet: b.wallet, descriptor: b.agent.descriptor, pieces: b.agent.report.pieces, auditors: [{ pubkey: newSecpKey().pk }], threshold: 1, periods: 12, periodSec: 3600, graceSec: 600, auditorFee: 0 };
      const plan = await planEndowment(o);
      // (As the program does: no more in the wallet than it takes, and some for fees.)
      const spare = b.creator.balance - plan.budget.locked - 10;
      if (spare > 0) await b.creator.pay(spare);
      let draft: EndowmentDraft | undefined;
      const save = async (d: EndowmentDraft | undefined) => void (draft = d && (JSON.parse(JSON.stringify(d)) as EndowmentDraft));
      const before = b.creator.balance;
      mint.slow = slow;
      let said = '';
      const failed = (e: Error) => ((said ||= e.message), undefined);
      let e = await endowBackup({ ...o, funder: b.creator, save }, plan).catch(failed);
      const kept = !!draft;
      await until(() => !mint.working, 10_000);
      for (let i = 0; i < 3 && !e && draft; i++) e = await continueEndowment({ funder: b.creator, wallet: b.wallet, save }, draft).catch(failed);
      const atHosts = sum((await Promise.all(b.hosts.map((h) => b.held(h)))).flat());
      t.diagnostic(`${plan.budget.locked} sat to lock, ${before} in the wallet; ${said ? `first: "${said}"; ` : ''}its record ${kept || e ? 'was kept' : 'was deleted'}; the mint carried out ${mint.done} swap(s) after the line broke; the hosts know of ${atHosts} sat`);
      assert.ok(e, 'the mint has locked it all, and the only record of it is gone: nobody can ever claim it');
      assert.equal(atHosts, plan.budget.locked);
    });

  const browser = async (): Promise<ProofStore> => new Quota().store();
  const program = async (clean: Cleanup): Promise<ProofStore> => {
    const store = await fileWallet(join(await dirFor(clean), 'wallet.json'));
    clean.add(() => store.close());
    return store;
  };
  for (const [who, open] of [['a viewer’s wallet, in a browser', browser], ['a program’s wallet', program]] as [string, typeof program][])
    for (const [title, slow] of [['(control: a mint that is quick)', 0], ['', 3_000]] as [string, number][])
      it(`of what ${who} pays: nothing is lost ${title}`.trim(), async (t) => {
        const clean = new Cleanup();
        t.after(clean.run);
        const mint = await slowMint(clean);
        const w = await ViewerWallet.open(mint.url, { store: await open(clean) });
        await w.topUp(64);
        mint.slow = slow;
        const got = await w.pay(10).then(() => 10, (e: Error) => e.message);
        const [seen, spendable] = [w.balance, await w.wallet.checkProofsStates((w as unknown as { proofs: { secret: string }[] }).proofs as never).then((x) => x.filter((y) => y.state === 'UNSPENT').length)];
        await until(() => !mint.working, 10_000);
        await sleep(200);
        await w.takeBackInterrupted(); // ("Take it back"; a program does it by itself)
        const again = await w.pay(10).then(() => 10, (e: Error) => e.message);
        const rest = await w.pay(20).then(() => 20, (e: Error) => e.message);
        t.diagnostic(`64 sat, 10 paid: ${got === 10 ? 'at once' : `"${got}"`}; ${seen} in the wallet then (${spendable} proofs unspent); once the mint was through (${mint.done} swap(s)): 10 more ${again === 10 ? 'were paid' : `"${again}"`}, 20 more ${rest === 20 ? 'were paid' : `"${rest}"`}; ${w.balance} left`);
        const paid = [got, again, rest].reduce<number>((n, x) => n + (typeof x === 'number' ? x : 0), 0);
        assert.ok(paid + w.balance >= 64 - 8 && rest === 20, 'the wallet took "not yet" for "never", and forgot what the mint made of its money');
      });

  for (const [title, slow] of [['of what a purse pays to a key: it pays once (control: a mint that is quick)', 0], ['of what a purse pays to a key: it pays once', 3_000]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const { purse, log } = await openPurse(clean, mint.url);
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(80);
      await purse.redeem((await w.pay(64)).token);
      const before = purse.balance;
      const lock = new P2PKBuilder().addLockPubkey(newSecpKey().pk).toOptions();
      mint.slow = slow;
      const said: string[] = [];
      let token: string | undefined;
      // (A site asks again every 20 s: here twice while the mint is at it, then once it is through.)
      for (let i = 0; i < 6 && !token; i++) {
        token = await purse.payOut(20, { lock }).catch((e: Error) => (said.push(e.message), undefined));
        if (!token && i === 1) await until(() => !mint.working, 10_000);
      }
      for (let i = 0; i < 3; i++) await purse.recoverLost();
      t.diagnostic(`${before} sat; ${said.length ? `first: "${said.join('", "')}"; ` : ''}then a token for 20 ${token ? 'was made' : 'was not made'}; ${purse.balance} sat left; the mint carried out ${mint.done} swap(s) after the line broke; ${log.at(-1) ?? ''}`);
      assert.ok(token, 'it pays');
      assert.ok(purse.balance >= before - 20 - 6, 'it has paid twice, and nobody can have the first');
    });
});
