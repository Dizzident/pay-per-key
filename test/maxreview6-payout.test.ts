/**
 * Review of 47e5479 (MAXREVIEW3.md): a key server pays a site its commission, and the mint's answer to that swap does not
 * reach it (src/lib/mint-purse.ts, payOut). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { P2PKBuilder } from '@cashu/cashu-ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { FROM_A_PROXY, front, openPurse } from './maxreview3-lib.ts';

describe('a purse of 64 sat that pays 20 to somebody, locked to their key', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, lost, silent] of [['has the rest afterwards, less the fee (control)', false], ['has the rest afterwards, less the fee, also when the mint’s answer is lost and it pays again', true], ['has it also when the mint cannot be asked about it until the next payout', true, true]] as [string, boolean, boolean?][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const { purse, log } = await openPurse(clean, mint.url);
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(80);
      await purse.redeem((await w.pay(64)).token);
      const before = purse.balance;
      const payee = newSecpKey();
      // The mint carries the swap out, and its answer is lost. (cashu-ts sends a swap again for some seconds; the line
      // stays bad for longer.)
      let bad = lost;
      let signed = 0;
      mint.instead = (path) => (bad && signed && (path === '/v1/swap' || (silent && path === '/v1/restore')) ? [503, FROM_A_PROXY] : undefined);
      mint.after = (path, status) => (bad && path === '/v1/swap' && status === 200 ? (signed++, [503, FROM_A_PROXY]) : undefined);
      const lock = new P2PKBuilder().addLockPubkey(payee.pk).toOptions();
      let token: string | undefined;
      const told: number[] = [];
      let said = '';
      for (let i = 0; i < 3 && !token; i++) {
        token = await purse.payOut(20 + i, { lock, also: (_, amount) => void told.push(amount) }).catch((e: Error) => ((said = e.message), undefined));
        bad = false;
      }
      for (let i = 0; i < 3; i++) await (purse as { recoverLost?: () => Promise<unknown> }).recoverLost?.(); // (not in 42947ee)
      t.diagnostic(`${before} sat; a token for 20 ${token ? 'was made' : 'was not made'} (${said ? `first: ${said}` : 'at once'}); ${purse.balance} sat left; ${log.at(-1) ?? ''}`);
      assert.ok(token, 'control: it pays');
      assert.deepEqual(told, [20], 'told once, with the amount of the token handed out');
      assert.ok((await w.receive(token, payee.sk)) >= 20, 'the token is good, and worth the sum after the fee');
      assert.ok(purse.balance >= before - 20 - 6, 'the outputs locked to the payee have a random blinding, which only this program’s memory knew: the mint has signed them, nobody can have them, and the same sum is paid a second time');
    });
});
