/**
 * Review of 9a5e633 (MAXREVIEW3.md): what services claim for themselves, once their mint has changed its keyset, as mints
 * do now and then and endowments run for months (src/lib/endowment.ts, claimOutputs; src/tube/storage.ts, claimDue;
 * src/tube/endowment.ts, claimFees). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Wallet, createNewMintKeys, deriveKeysetId, serializeMintKeys, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Send } from '../src/lib/channel-receiver.ts';
import { endWith } from '../src/lib/from-disk.ts';
import { fundEndowment, grossFor, termsId, type EndowmentTerms } from '../src/lib/endowment.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startStorage } from '../src/tube/storage.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, now, sha, sleep, wallet } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

/** The test mint, but until `rotate()` it signs with another keyset (as in test/maxreview-more.test.ts). */
async function rotatingMint() {
  const real = (await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; unit: string; input_fee_ppk: number; keys: Record<string, string> }[] };
  const next = real.keysets.find((k) => k.unit === 'sat')!;
  const keys = serializeMintKeys(createNewMintKeys(20 as never).pubKeys) as Record<string, string>;
  const old = { id: deriveKeysetId(keys, { unit: 'sat', input_fee_ppk: 100, versionByte: 1 }), unit: 'sat', input_fee_ppk: 100, keys };
  const s = { rotated: false, refused: 0 };
  const h = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const path = req.url ?? '/';
    const json = (status: number, x: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    const info = ({ keys: _, ...k }: typeof old, active: boolean) => ({ ...k, active });
    if (path === '/v1/keysets') return json(200, { keysets: [info(old, !s.rotated), info(next, s.rotated)] });
    if (path === '/v1/keys') return json(200, { keysets: [{ ...(s.rotated ? next : old), active: true }] });
    if (path === `/v1/keys/${old.id}`) return json(200, { keysets: [{ ...old, active: !s.rotated }] });
    if (path === '/v1/swap' && s.rotated && body.toString().includes(`"${old.id}"`)) return s.refused++, json(400, { detail: 'keyset is inactive', code: 12002 });
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(req.method === 'GET' ? {} : { body: new Uint8Array(body) }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
  });
  return Object.assign(s, { url: h.url, close: h.close });
}

describe('a storage host whose mint has changed its keyset', { skip: noMint, timeout: 100_000 }, () => {
  for (const [title, when] of [['claims what is due (control: it was changed before the host started)', 'before'], ['claims what is due', 'while it runs']] as [string, string][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await rotatingMint();
      clean.add(mint.close);
      if (when === 'before') mint.rotated = true;
      const [dir, got, log] = [await dirFor(clean), [] as Proof[], [] as string[]];
      /** A storage host as a seeder runs one; started again it reads its folder, and its mint's keysets. */
      const start = async () => {
        const cw = new Wallet(mint.url, { unit: 'sat' });
        await cw.loadMint();
        const st = await startStorage({
          dir, unit: 'sat', mintUrl: mint.url, pricePerGBMonth: 10, periodSec: 20, graceSec: 20,
          pay: async () => ({ error: 'no channel payments in this test' }),
          endowment: { wallet: cw, deposit: async (p) => void got.push(...p) }, log: (m) => void log.push(m),
        });
        return { cw, st };
      };
      let host = await start();
      const server = await listen((req, res) => {
        const send: Send = (status, body, h = {}) => void endWith(res, status, h, body);
        void host.st.route(req, new URL(req.url ?? '/', 'http://x').pathname, send).then((done) => done || send(404, 'not found'), (e: Error) => send(500, e.message));
      });
      clean.add(server.close);
      const { endowKey } = (await (await fetch(`${server.url}/storage/info`)).json()) as { endowKey: string };
      const bytes = new Uint8Array(randomBytes(500));
      const piece = sha(bytes);
      const { price } = (await (await fetch(`${server.url}/storage/${piece}`, { method: 'PUT', body: bytes })).json()) as { price: number };
      const [auditor, begin] = [newSecpKey(), now()];
      const t0: Omit<EndowmentTerms, 'id'> = { creator: Buffer.from(schnorr.keygen().publicKey).toString('hex'), mint: mint.url, unit: 'sat', auditors: [auditor.pk], threshold: 1, start: begin, periodSec: 20, periods: 1, graceSec: 0 };
      const terms = { ...t0, id: termsId(t0) };
      // Its ecash is of the keyset that the mint uses later on: the test mint can take only that one back. (Ecash of any
      // keyset the mint knows is good; it is the claim's outputs that must be of the one in use.)
      const before = mint.rotated;
      mint.rotated = true;
      const funding = new Wallet(mint.url, { unit: 'sat' });
      await funding.loadMint();
      const slots = await fundEndowment(await wallet(40), funding, terms, [{ period: 0, payee: endowKey, role: 'host', piece: 0, sha: piece, amount: grossFor(price, 100, 2) }]);
      mint.rotated = before;
      await host.cw.ensureOperableKeysets([slots[0]!.proofs[0]!.id]); // (so the host has the keys of both)
      const r = await fetch(`${server.url}/storage/${piece}/endow`, { method: 'POST', body: JSON.stringify({ terms, slots: slots.map((s) => ({ period: s.period, proofs: serializeProofs(s.proofs) })) }) });
      assert.equal(r.status, 200, `control: taken (${await r.text()})`);
      mint.rotated = true;
      while (now() < begin + 22) await sleep(200);
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const pass = async (hours: number) => {
        for (let i = 0; i < hours * 60; i++) (await host.st.tick(), t.mock.timers.tick(60_000));
      };
      await pass(2);
      const first = host.st.stats.endowClaimed;
      host = await start(); // (its wallet has the new keyset now)
      await pass(2);
      const second = first + host.st.stats.endowClaimed;
      await pass(24 * 8);
      t.diagnostic(`one payment due; claimed after two hours: ${first}, two hours after a restart: ${second}, eight days later: ${first + host.st.stats.endowClaimed}; claims refused because their outputs are of the old keyset: ${mint.refused}; pieces deleted as unpaid: ${host.st.stats.droppedUnpaid}; ${log.filter((m) => /could not claim/.test(m)).at(-1) ?? ''}`);
      assert.equal(second, 1, 'the outputs of a claim are made once, of the keyset the wallet knew then, and written down: every later try sends the same ones, also after a restart, until the piece and its payments are deleted');
    });
});
