/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): endowments at a storage host (src/tube/storage.ts,
 * src/lib/endowment.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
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
import { cosignRedirect, fundEndowment, grossFor, proposeRedirect, submitRedirect, termsId, type EndowmentTerms, type Slot } from '../src/lib/endowment.ts';
import { startStorage } from '../src/tube/storage.ts';
import { Cleanup, MINT, listen, noMint, now, sha, until, wallet } from './reviewret-lib.ts';

/** A storage host as the seeders run one, behind a plain HTTP server. */
async function storageHost(clean: Cleanup, periodSec: number) {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-storage-'));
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
    endow: (piece: string, terms: EndowmentTerms, slots: { period: number; proofs: string[] }[]) =>
      fetch(`${server.url}/storage/${piece}/endow`, { method: 'POST', body: JSON.stringify({ terms, slots }) }).then(async (r) => ({ status: r.status, text: await r.text() })),
    kept: async (piece: string) => (await fetch(`${server.url}/storage/${piece}/status`)).ok,
  };
}

const newTerms = (o: Partial<Omit<EndowmentTerms, 'id'>>): EndowmentTerms => {
  const t: Omit<EndowmentTerms, 'id'> = { creator: Buffer.from(schnorr.keygen().publicKey).toString('hex'), mint: MINT, unit: 'sat', auditors: [newSecpKey().pk], threshold: 1, start: now(), periodSec: 3, periods: 3, graceSec: 0, ...o };
  return { ...t, id: termsId(t) };
};
const asJson = (slots: Slot[]) => slots.map((s) => ({ period: s.period, proofs: serializeProofs(s.proofs) }));

describe('an endowment at a storage host', { skip: noMint, timeout: 60_000 }, () => {
  it('pays for one piece, also when it is handed in for others under other terms', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const h = await storageHost(clean, 3);
    const pieces: Awaited<ReturnType<typeof h.upload>>[] = [];
    for (let i = 0; i < 5; i++) pieces.push(await h.upload());
    const unpaid = await h.upload();
    const terms = newTerms({});
    const amount = grossFor(pieces[0]!.price, h.mint.getKeyset().fee, 2);
    const slots = asJson(await fundEndowment(await wallet(40), h.mint, terms, [0, 1, 2].map((period) => ({ period, payee: h.endowKey, role: 'host' as const, piece: 0, sha: pieces[0]!.sha, amount }))));
    assert.equal((await h.endow(pieces[0]!.sha, terms, slots)).status, 200, 'control: taken for the piece it is for');
    assert.equal((await h.endow(pieces[1]!.sha, terms, slots)).status, 400, 'control: not for another one under the same terms');
    // The same terms but for the creator's key, which is made for one endowment alone: another id, and the very same locks.
    const others = [];
    for (const p of pieces.slice(1)) others.push(await h.endow(p.sha, newTerms({ auditors: terms.auditors, start: terms.start }), slots));
    assert.ok(await until(async () => (await h.st.tick(), h.st.stats.endowClaimed >= 2), 15_000), 'control: two periods claimed');
    const kept = (await Promise.all(pieces.map((p) => h.kept(p.sha)))).filter(Boolean).length;
    t.diagnostic(`the same three payments for four other pieces: ${others.map((x) => x.status).join(', ')}; after two periods ${kept} pieces are kept for ${h.held()} sat`);
    assert.equal(await h.kept(unpaid.sha), false, 'control: what nobody pays for goes');
    assert.equal(kept, 1, 'pieces kept for one piece’s pay');
  });

  it('is not shut out by someone who knows its payments and hands them in first, for a piece of their own', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const h = await storageHost(clean, 3);
    const [piece, theirs] = [await h.upload(), await h.upload()];
    const terms = newTerms({});
    const amount = grossFor(piece.price, h.mint.getKeyset().fee, 2);
    const slots = asJson(await fundEndowment(await wallet(40), h.mint, terms, [0, 1, 2].map((period) => ({ period, payee: h.endowKey, role: 'host' as const, piece: 0, sha: piece.sha, amount }))));
    // Every auditor has a copy of every payment; one that co-signs a repair has the moved ones before the new host does
    // (src/tube/endowment.ts, `replace`: they are handed in only after the last of them is moved).
    const first = await h.endow(theirs.sha, terms, slots);
    const owner = await h.endow(piece.sha, terms, slots);
    t.diagnostic(`an auditor's own piece: ${first.status}; then the piece they were made for: ${owner.status} ${owner.text}`);
    assert.equal(owner.status, 200, 'nothing in a payment says which piece it is for: whoever comes first has it');
  });

  it('does not keep a piece with payments the host can never claim', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const h = await storageHost(clean, 3);
    const [piece, unpaid] = [await h.upload(), await h.upload()];
    const [auditor, own] = [newSecpKey(), newSecpKey()];
    const terms = newTerms({ auditors: [auditor.pk], periods: 5 });
    const amount = grossFor(piece.price, h.mint.getKeyset().fee, 2);
    const slots = await fundEndowment(await wallet(60), h.mint, terms, [0, 1, 2, 3, 4].map((period) => ({ period, payee: h.endowKey, role: 'host' as const, piece: 0, sha: piece.sha, amount })));
    // One more field in each proof: the mint answers a swap with it 422 (and so do odd but accepted locks: MAXREVIEW2.md).
    const put = await h.endow(piece.sha, terms, asJson(slots).map((s) => ({ ...s, proofs: s.proofs.map((p) => p.replace(/\}$/, ',"reserved":"x"}')) })));
    // Three of five periods go by: their payments are due.
    const end = terms.start + 3 * terms.periodSec + 2;
    await until(async () => (await h.st.tick(), now() >= end), 20_000, 250);
    const kept = await h.kept(piece.sha);
    // Whoever set it up is its own auditor, and takes the payments back: also those that are due.
    let back = 0;
    for (const s of slots) {
      const p = proposeRedirect(h.mint, terms, s, own.pk, { reason: 'mine' });
      back += (await submitRedirect(h.mint, p, [cosignRedirect(p, auditor.sk)]).catch(() => [] as Proof[])).reduce((x, y) => x + y.amount.toNumber(), 0);
    }
    t.diagnostic(`handed in: ${put.status} ${put.text}; after three periods the host has claimed ${h.held()} sat, and the piece is ${kept ? 'kept' : 'gone'}; its owner then took back ${back} of ${5 * amount} sat; ${h.log.filter((x) => /could not/.test(x)).at(-1)}`);
    assert.equal(await h.kept(unpaid.sha), false, 'control: what nobody pays for goes');
    assert.ok(!kept || h.held() > 0, 'kept for as long as the endowment says, for nothing');
  });
});
