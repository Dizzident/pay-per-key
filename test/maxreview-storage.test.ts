/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): endowments, at a storage host (src/tube/storage.ts) and
 * at an auditor (src/tube/endowment.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Wallet, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Send } from '../src/lib/channel-receiver.ts';
import { endWith } from '../src/lib/from-disk.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { fundEndowment, grossFor, sealSlots, slotOutputs, termsId, type EndowmentTerms, type Slot } from '../src/lib/endowment.ts';
import { signRecord, startAuditor, type EndowmentRecord } from '../src/tube/endowment.ts';
import { startStorage } from '../src/tube/storage.ts';
import { Cleanup, MINT, listen, noMint, now, sha, until, wallet } from './reviewret-lib.ts';

/** A storage host as the seeders run one, behind a plain HTTP server. */
async function storageHost(clean: Cleanup, periodSec: number) {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview-storage-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  const mint = new Wallet(MINT, { unit: 'sat' });
  await mint.loadMint();
  const got: Proof[] = [];
  const log: string[] = [];
  const st = await startStorage({
    dir, unit: 'sat', mintUrl: MINT, pricePerGBMonth: 10, periodSec, graceSec: periodSec,
    pay: async () => ({ error: 'no channel payments in this test' }),
    endowment: { wallet: mint, deposit: async (p) => void got.push(...p) },
    log: (m) => void log.push(m),
  });
  const server = await listen((req, res) => {
    const send: Send = (status, body, h = {}) => void endWith(res, status, h, body);
    void st.route(req, new URL(req.url ?? '/', 'http://x').pathname, send).then((done) => done || send(404, 'not found'), (e: Error) => send(500, e.message));
  });
  clean.add(server.close);
  const info = (await (await fetch(`${server.url}/storage/info`)).json()) as { endowKey: string };
  return {
    st, mint, log, endowKey: info.endowKey,
    held: () => got.reduce((t, p) => t + p.amount.toNumber(), 0),
    upload: async () => {
      const bytes = new Uint8Array(randomBytes(3_000));
      const r = await fetch(`${server.url}/storage/${sha(bytes)}`, { method: 'PUT', body: bytes });
      assert.equal(r.status, 200, await r.clone().text());
      return { sha: sha(bytes), price: ((await r.json()) as { price: number }).price };
    },
    endow: (piece: string, body: string) => fetch(`${server.url}/storage/${piece}/endow`, { method: 'POST', body }).then(async (r) => ({ status: r.status, text: await r.text() })),
    status: async (piece: string) => {
      const r = await fetch(`${server.url}/storage/${piece}/status`);
      return r.ok ? ((await r.json()) as { periodsPaid: number; paidUntil?: number }) : undefined;
    },
  };
}

describe('an endowment at a storage host', { skip: noMint, timeout: 60_000 }, () => {
  it('pays for one piece, not for every piece that it is handed in for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const h = await storageHost(clean, 3);
    const pieces: Awaited<ReturnType<typeof h.upload>>[] = [];
    for (let i = 0; i < 5; i++) pieces.push(await h.upload());
    const unpaid = await h.upload();
    // Three periods of pay for one piece.
    const t0: Omit<EndowmentTerms, 'id'> = { creator: Buffer.from(schnorr.keygen().publicKey).toString('hex'), mint: MINT, unit: 'sat', auditors: [newSecpKey().pk], threshold: 1, start: now(), periodSec: 3, periods: 3, graceSec: 0 };
    const terms: EndowmentTerms = { ...t0, id: termsId(t0) };
    const amount = grossFor(pieces[0]!.price, h.mint.getKeyset().fee, 2);
    const slots = await fundEndowment(await wallet(40), h.mint, terms, [0, 1, 2].map((period) => ({ period, payee: h.endowKey, role: 'host' as const, piece: 0, sha: pieces[0]!.sha, amount })));
    const body = JSON.stringify({ terms, slots: slots.map((s) => ({ period: s.period, proofs: serializeProofs(s.proofs) })) });

    assert.equal((await h.endow(pieces[0]!.sha, body)).status, 200, 'control: taken for the piece it is for');
    assert.match((await h.endow(pieces[0]!.sha, body)).text, /"accepted":0/, 'control: a second time for the same piece adds nothing');
    const others = [];
    for (const p of pieces.slice(1)) others.push(await h.endow(p.sha, body));
    t.diagnostic(`the same three payments for four other pieces: ${others.map((x) => x.status).join(', ')}; ${others[0]!.text}`);

    // Two of the three periods go by, and the host claims what it is owed.
    assert.ok(await until(async () => (await h.st.tick(), h.st.stats.endowClaimed >= 2), 15_000), 'control: two periods claimed');
    const kept = (await Promise.all(pieces.map((p) => h.status(p.sha)))).filter(Boolean).length;
    t.diagnostic(`after two periods: ${kept} pieces kept, ${h.st.stats.endowClaimed} payments claimed (${h.held()} sat); a piece without any pay is ${(await h.status(unpaid.sha)) ? 'kept' : 'gone'}`);
    assert.equal(await h.status(unpaid.sha), undefined, 'control: what nobody pays for goes');
    assert.equal(kept, 1, 'pieces kept for one piece’s pay');
  });
});

describe('an auditor of endowments', { skip: noMint, timeout: 60_000 }, () => {
  it('takes up none whose payments the mint never signed, and asks no address because of one', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview-auditor-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const a = await startAuditor({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, tickMs: 300 });
    clean.add(() => a.close());
    // Something on the auditor's own network.
    const asked: string[] = [];
    const inside = await listen((req, res) => (asked.push(`${req.method} ${req.url}`), res.writeHead(200).end('ok')));
    clean.add(inside.close);
    const mint = new Wallet(MINT, { unit: 'sat' });
    await mint.loadMint();
    // An endowment of nothing: right in form, its "payments" made up on the spot.
    const { secretKey, publicKey } = schnorr.keygen();
    const t0: Omit<EndowmentTerms, 'id'> = { creator: Buffer.from(publicKey).toString('hex'), mint: MINT, unit: 'sat', auditors: [a.pubkey], threshold: 1, start: now(), periodSec: 4, periods: 1000, graceSec: 0 };
    const terms: EndowmentTerms = { ...t0, id: termsId(t0) };
    const payee = newSecpKey().pk;
    const slots: Slot[] = slotOutputs(terms, mint.getKeyset(), [{ period: 0, payee, role: 'host', piece: 0, amount: 1 }]).map(({ spec, outputs }) => ({
      ...spec, proofs: outputs.map((o) => ({ id: o.blindedMessage.id, amount: o.blindedMessage.amount, secret: new TextDecoder().decode(o.secret), C: payee }) as unknown as Proof),
    }));
    const piece = { sha256: sha('x'), root: sha('y'), size: 100_000 };
    const descriptor = { v: 1, manifestSha256: sha('m'), title: 'x', k: 1, n: 1, chunkSize: 4096, pieces: [piece] } as unknown as EndowmentRecord['descriptor'];
    const record = signRecord({ terms, descriptor, placements: [{ piece: 0, url: `${inside.url}/admin?x=`, payee }] }, slots, secretKey);
    const put = await fetch(`${a.url}/auditor/endowment`, { method: 'PUT', body: JSON.stringify({ record, box: sealSlots(slots, a.pubkey) }) });
    const said = await put.text();
    await until(() => asked.length >= 3, 12_000);
    t.diagnostic(`${put.status} ${said}; within ${terms.periodSec * 1000 * 3} ms the auditor sent it: ${asked.slice(0, 3).join(', ')}`);
    assert.notEqual(put.status, 200, 'a free record is taken up, for as many periods as it says');
    assert.deepEqual(asked, []);
  });
});
