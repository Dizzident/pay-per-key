/**
 * Review of 9e54bbf (MAXREVIEW3.md): a storage host claims what endowments pay it (src/tube/storage.ts, claimDue and
 * tick; src/tube/endowment.ts, claimFees, asks the mint in the same way). Each test says what should hold. Needs a test
 * mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Wallet, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Send } from '../src/lib/channel-receiver.ts';
import { endWith } from '../src/lib/from-disk.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { fundEndowment, grossFor, termsId, type EndowmentTerms } from '../src/lib/endowment.ts';
import { restMs } from '../src/lib/mint-manners.ts';
import { startStorage } from '../src/tube/storage.ts';
import { Cleanup, listen, noMint, now, sha, sleep, wallet } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, nutshellLimit } from './maxreview3-lib.ts';

/** A storage host as the seeders run one, with `pieces` pieces, each endowed for one period of 20 s; all payments are due now. */
async function endowed(clean: Cleanup, pieces: number, host: { periodSec: number; graceSec: number }) {
  const mint = await front(clean);
  const cw = new Wallet(mint.url, { unit: 'sat' });
  await cw.loadMint();
  const got: Proof[] = [];
  const st = await startStorage({
    dir: await dirFor(clean), unit: 'sat', mintUrl: mint.url, pricePerGBMonth: 10, ...host,
    pay: async () => ({ error: 'no channel payments in this test' }),
    endowment: { wallet: cw, deposit: async (p) => void got.push(...p) }, log: () => undefined,
  });
  const server = await listen((req, res) => {
    const send: Send = (status, body, h = {}) => void endWith(res, status, h, body);
    void st.route(req, new URL(req.url ?? '/', 'http://x').pathname, send).then((done) => done || send(404, 'not found'), (e: Error) => send(500, e.message));
  });
  clean.add(server.close);
  const { endowKey } = (await (await fetch(`${server.url}/storage/info`)).json()) as { endowKey: string };
  const purse = await wallet(20 + 10 * pieces);
  const start = now();
  const auditors = [newSecpKey().pk];
  for (let i = 0; i < pieces; i++) {
    const bytes = new Uint8Array(randomBytes(500));
    const piece = sha(bytes);
    const { price } = (await (await fetch(`${server.url}/storage/${piece}`, { method: 'PUT', body: bytes })).json()) as { price: number };
    const t0: Omit<EndowmentTerms, 'id'> = { creator: Buffer.from(schnorr.keygen().publicKey).toString('hex'), mint: mint.url, unit: 'sat', auditors, threshold: 1, start, periodSec: 20, periods: 1, graceSec: 0 };
    const terms = { ...t0, id: termsId(t0) };
    const slots = await fundEndowment(purse, cw, terms, [{ period: 0, payee: endowKey, role: 'host', piece: 0, sha: piece, amount: grossFor(price, cw.getKeyset().fee, 2) }]);
    const r = await fetch(`${server.url}/storage/${piece}/endow`, { method: 'POST', body: JSON.stringify({ terms, slots: slots.map((s) => ({ period: s.period, proofs: serializeProofs(s.proofs) })) }) });
    assert.equal(r.status, 200, `control: taken (${await r.text()})`);
  }
  while (now() < start + 22) await sleep(200);
  return { mint, st, held: () => got.reduce((s, p) => s + p.amount.toNumber(), 0) };
}

describe('a storage host whose endowments pay', { skip: noMint, timeout: 120_000 }, () => {
  it('claims 25 payments that are due together (it was away for a day, say), and leaves the mint open to the seeder in the same program', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const h = await endowed(clean, 25, { periodSec: 1200, graceSec: 1200 });
    nutshellLimit(h.mint); // (as Nutshell does unless told otherwise)
    // From here on the clock is the test's: ten minutes, the host at work every 5 s, as a seeder has it do.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const at: number[] = [];
    let open = 0;
    for (let i = 1; i <= 120; i++) {
      await h.st.tick();
      t.mock.timers.tick(5_000);
      if (!restMs(h.mint.url)) open++;
      if (i % 24 === 0) at.push(h.st.stats.endowClaimed);
    }
    t.diagnostic(`25 payments due; claimed after 2, 4, 6, 8, 10 minutes: ${at.join(', ')}; swaps turned away: ${h.mint.turnedAway} of ${h.mint.swaps}; the seeder in the same program might ask the mint in ${open} of 120 moments`);
    assert.equal(h.st.stats.endowClaimed, 25, 'the first twenty use the limit up, and asking for the others every 5 s keeps it so: these and all later payments are never claimed');
    assert.ok(open >= 60, 'and every refusal makes the whole program leave the mint alone for another 61 s: the seeder sells nothing for tokens any more');
  });

  it('does not throw away a payment that was due and that it could not claim yet', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const h = await endowed(clean, 1, { periodSec: 20, graceSec: 20 });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const turns = async (n: number) => {
      for (let i = 0; i < n; i++) (await h.st.tick(), t.mock.timers.tick(5_000));
    };
    // The mint is away for three periods; what stands in front of it says so.
    h.mint.instead = (path) => (path.startsWith('/v1/') ? [404, FROM_A_PROXY] : undefined);
    await turns(12);
    h.mint.instead = undefined;
    await turns(12);
    t.diagnostic(`one payment due; the mint was away for a minute (three periods), then there again for another; claimed: ${h.st.stats.endowClaimed}, ${h.held()} sat; pieces deleted as unpaid: ${h.st.stats.droppedUnpaid}`);
    assert.equal(h.st.stats.endowClaimed, 1, 'the piece goes as unpaid, and with it the payment for the time it was kept: nobody else can take it but the auditors');
  });
});
