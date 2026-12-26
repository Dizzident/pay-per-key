/**
 * Review 55: storage hosts (src/tube/storage.ts) with vouchers and
 * endowments. Each test asserts what docs/BACKUPS.md promises and fails on
 * the current code for the reason in its name. Needs a test mint: PPK_MINT
 * (default http://127.0.0.1:3338), with an input fee (MINT_INPUT_FEE_PPK=100).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Wallet, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Send } from '../src/lib/channel-receiver.ts';
import { endWith } from '../src/lib/from-disk.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { fundVouchers, voucherOutputs } from '../src/lib/voucher.ts';
import { claimOutputs, fundEndowment, grossFor, signDigest, spendWith, swapDigest, termsId, type EndowmentTerms } from '../src/lib/endowment.ts';
import { startStorage } from '../src/tube/storage.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const nowSec = () => Math.floor(Date.now() / 1000);

let root: string;
let mint: Wallet;
let funder: ViewerWallet;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ppk-review55-storage-'));
  mint = new Wallet(MINT, { unit: 'sat' });
  await mint.loadMint();
  funder = await ViewerWallet.open(MINT);
  await funder.topUp(64);
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

let made = 0;
/** A storage host as the seeders run one (endowments and vouchers on), behind a plain HTTP server. */
async function host(o: { periodSec: number; graceSec?: number; dir?: string }) {
  const dir = o.dir ?? join(root, `host-${made++}`);
  const deposited: Proof[] = [];
  const st = await startStorage({
    dir, unit: 'sat', mintUrl: MINT, pricePerGBMonth: 10, periodSec: o.periodSec, graceSec: o.graceSec,
    pay: async () => ({ error: 'no channel payments in this test' }),
    endowment: { wallet: mint, deposit: async (p) => void deposited.push(...p) },
    log: () => undefined,
  });
  const server: Server = createServer((req, res) => {
    const send: Send = (status, body, h = {}) => {
      void endWith(res, status, h, body);
    };
    void st
      .route(req, new URL(req.url ?? '/', 'http://x').pathname, send)
      .then((done) => done || send(404, 'not found'))
      .catch((e: Error) => send(500, e.message));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const info = (await (await fetch(`${url}/storage/info`)).json()) as { endowKey: string };
  return {
    st, url, dir, deposited, endowKey: info.endowKey,
    upload: async (bytes: Uint8Array) => {
      const r = await fetch(`${url}/storage/${sha256(bytes)}`, { method: 'PUT', body: bytes as unknown as BodyInit });
      assert.equal(r.status, 200, await r.clone().text());
      return { sha: sha256(bytes), price: ((await r.json()) as { price: number }).price };
    },
    status: async (sha: string) => {
      const r = await fetch(`${url}/storage/${sha}/status`);
      return r.ok ? ((await r.json()) as { periodsPaid: number; paidUntil?: number }) : undefined;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('review55 S1: a voucher the creator made for its piece pays for no other piece on the same host', { timeout: 60_000 }, async () => {
  const h = await host({ periodSec: 3600 });
  try {
    const mine = await h.upload(new Uint8Array(randomBytes(3_000))); // the creator's piece
    const theirs = await h.upload(new Uint8Array(randomBytes(3_000))); // anyone's piece (uploads are free)
    // The creator's agent makes one period's pay for its piece, as BackupAgent.leave does, and leaves it with a checker.
    const salt = randomBytes(32).toString('hex');
    const outputs = voucherOutputs(mint, { piece: mine.sha, salt, hostKey: h.endowKey, refundKey: newSecpKey().pk, locktime: nowSec() + 7200, net: mine.price, count: 1 });
    const [voucher] = await fundVouchers(funder, outputs);
    const body = JSON.stringify({ proofs: serializeProofs(voucher!), salt });

    // The checker (or anyone who saw the voucher on its way) hands it in for another piece.
    const stolen = await fetch(`${h.url}/storage/${theirs.sha}/voucher`, { method: 'POST', body });
    assert.equal(stolen.status, 400, 'the host does not take it for the other piece');
    assert.match(await stolen.text(), /another piece/);
    assert.equal((await h.status(theirs.sha))!.periodsPaid, 0);

    // Later the creator's own checker hands it in for the piece it was made for.
    const honest = await fetch(`${h.url}/storage/${mine.sha}/voucher`, { method: 'POST', body });
    const why = await honest.text();
    assert.equal(
      (await h.status(mine.sha))!.periodsPaid,
      1,
      `the creator's voucher should pay the creator's piece; instead it paid another (honest hand-in: ${honest.status} ${why})`,
    );
  } finally {
    await h.close();
  }
});

for (const how of ['ten years of grace', 'the longest grace allowed'])
test(`review55 S2: a piece is not kept for an endowment slot whose funder, as its own auditor, took the money straight back (${how})`, { timeout: 60_000 }, async () => {
  // (The longest: a host with a grace of an hour, so that only looking at the slot again can tell.)
  const h = await host({ periodSec: 2, graceSec: how === 'ten years of grace' ? 2 : 3600 });
  try {
    const squat = await h.upload(new Uint8Array(randomBytes(3_000)));
    const control = await h.upload(new Uint8Array(randomBytes(3_000)));
    // Terms of the attacker's own: itself as the only auditor, one 2-second period, then ten years of "grace" before the host may claim it.
    const auditor = newSecpKey();
    const creator = Buffer.from(schnorr.keygen().publicKey).toString('hex');
    const t0: Omit<EndowmentTerms, 'id'> = { creator, mint: MINT, unit: 'sat', auditors: [auditor.pk], threshold: 1, start: nowSec(), periodSec: 2, periods: 1, graceSec: how === 'ten years of grace' ? 10 * 365 * 86_400 : 3600 };
    const terms: EndowmentTerms = { ...t0, id: termsId(t0) };
    const amount = grossFor(squat.price, mint.getKeyset().fee, 2);
    const [slot] = await fundEndowment(funder, mint, terms, [{ period: 0, payee: h.endowKey, role: 'host', piece: 0, sha: squat.sha, amount }]);
    const r = await fetch(`${h.url}/storage/${squat.sha}/endow`, { method: 'POST', body: JSON.stringify({ terms, slots: [{ period: 0, proofs: serializeProofs(slot!.proofs) }] }) });
    if (how === 'ten years of grace') return void assert.equal(r.status, 400, 'such terms are refused');
    assert.equal(r.status, 200, `precondition: the host takes the slot (${await r.clone().text()})`);
    // The "auditor" moves the payment to itself at once (the main path, before the locktime).
    const back = claimOutputs(mint, slot!.proofs);
    const got = await spendWith(mint, slot!.proofs, [signDigest(swapDigest(slot!.proofs, back), auditor.sk)], back);
    const returned = got.reduce((t, p) => t + p.amount.toNumber(), 0);

    await sleep(4_500); // past the host's period and its grace for a piece nobody paid
    await h.st.tick();
    assert.equal(await h.status(control.sha), undefined, 'control: an unpaid piece is dropped');
    const kept = await h.status(squat.sha);
    const years = kept?.paidUntil ? ((kept.paidUntil - nowSec()) / (365 * 86_400)).toFixed(1) : '0';
    assert.equal(kept, undefined, `a piece whose only payment (${amount} sat locked, ${returned} sat taken back by its funder) is gone should not be kept; it is "paid until" ${years} years from now`);
  } finally {
    await h.close();
  }
});

test('review55 S3: an endowment slot that lists one proof twice is refused', { timeout: 60_000 }, async () => {
  const h = await host({ periodSec: 2, graceSec: 2 });
  try {
    const piece = await h.upload(new Uint8Array(randomBytes(3_000)));
    const creator = Buffer.from(schnorr.keygen().publicKey).toString('hex');
    const t0: Omit<EndowmentTerms, 'id'> = { creator, mint: MINT, unit: 'sat', auditors: [newSecpKey().pk], threshold: 1, start: nowSec(), periodSec: 2, periods: 1, graceSec: 0 };
    const terms: EndowmentTerms = { ...t0, id: termsId(t0) };
    // A single 1-sat proof: after the 1-sat input fee it is worth nothing to the host.
    const [slot] = await fundEndowment(funder, mint, terms, [{ period: 0, payee: h.endowKey, role: 'host', piece: 0, sha: piece.sha, amount: 1 }]);
    const p = slot!.proofs[0]!;
    const once = await fetch(`${h.url}/storage/${piece.sha}/endow`, { method: 'POST', body: JSON.stringify({ terms, slots: [{ period: 0, proofs: serializeProofs([p]) }] }) });
    assert.equal(once.status, 400, `control: the proof alone is refused as too little (${await once.clone().text()})`);
    const twice = await fetch(`${h.url}/storage/${piece.sha}/endow`, { method: 'POST', body: JSON.stringify({ terms, slots: [{ period: 0, proofs: serializeProofs([p, p]) }] }) });
    const text = await twice.text();
    await sleep(3_500); // past the locktime: the host tries to claim it
    await h.st.tick();
    assert.notEqual(twice.status, 200, `the same proof twice should be refused like the proof once; the host took it (${text}) and claimed ${h.st.stats.endowClaimed} periods of it`);
  } finally {
    await h.close();
  }
});

test('review55 S5: offers naming an address that is not their maker’s are not used, so nobody steers a backup’s pieces onto one host', { timeout: 60_000 }, async () => {
  const { realHost, offerFor, newSk } = await import('./lib/cheating-hosts.ts');
  const { startRelay } = await import('../src/tube/relay.ts');
  const { BackupAgent } = await import('../src/tube/backup.ts');
  const { ChannelPayer } = await import('../src/lib/channel-payer.ts');
  const relay = await startRelay({ name: 'R' });
  const hosts = await Promise.all([0, 1, 2].map((i) => realHost({ root, name: `s5-${i}`, mint: MINT, relay: relay.url, pricePerGBMonth: 10, periodSec: 3600 })));
  try {
    // Three honest hosts announce themselves; a stranger adds two offers of its own, cheaper, naming host 0's address.
    const honest = hosts.map((h) => offerFor(h, h.url, MINT, 10, 3600));
    const planted = [newSk(), newSk()].map((sk) => offerFor({ sk }, hosts[0]!.url, MINT, 0, 3600));
    const wallet = await ViewerWallet.open(MINT);
    const blobs = [new Uint8Array(randomBytes(2_000)), new Uint8Array(randomBytes(60_000))];
    const agent = await BackupAgent.create({ blobs, manifestSha256: sha256(blobs[0]!), title: 'S5', k: 2, n: 3, offers: [...honest, ...planted], mint: MINT, unit: 'sat', payer: await ChannelPayer.load(wallet) });
    const where = agent.report.pieces.map((p) => p.host);
    const onOne = where.filter((u) => u === hosts[0]!.url).length;
    assert.ok(onOne <= 1, `the agent gives each piece to a different host, yet ${onOne} of 3 pieces went to ${hosts[0]!.url} (keys ${agent.report.pieces.map((p) => p.hostKey.slice(0, 8)).join(', ')}): losing that one host loses the video`);
  } finally {
    for (const h of hosts) await h.close();
    await relay.close();
  }
});

test('review55 S6: one channel payment, sent several times at once in different spellings, is counted once', { timeout: 60_000 }, async () => {
  const { realHost } = await import('./lib/cheating-hosts.ts');
  const { startRelay } = await import('../src/tube/relay.ts');
  const { ChannelPayer } = await import('../src/lib/channel-payer.ts');
  const relay = await startRelay({ name: 'R6' });
  const h = await realHost({ root, name: 's6', mint: MINT, relay: relay.url, pricePerGBMonth: 10, periodSec: 3600 });
  // A new channel pays one piece for two periods (balance `price`, then `2 * price`, signed ahead as the agent's payer
  // does), the second payment sent eight times at once, spelled by `spell`. Returns the host's count and its answers.
  async function burst(spell: (header: string, i: number) => string) {
    const piece = new Uint8Array(randomBytes(4_000));
    const sha = sha256(piece);
    const put = await fetch(`${h.url}/storage/${sha}`, { method: 'PUT', body: piece });
    assert.ok(put.ok, `upload: ${put.status} ${await put.text()}`);
    const status = async () => (await (await fetch(`${h.url}/storage/${sha}/status`)).json()) as { price: number; periodsPaid: number };
    const { price } = await status();
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(32);
    const payer = await ChannelPayer.load(wallet);
    const path = `/storage/${sha}/pay`;
    const want = { capacity: price * 24, lifetime: 86_400 };
    const first = await payer.pay(h.url, price, want, path);
    const second = await payer.pay(h.url, price, want, path);
    const copies = Array.from({ length: 8 }, (_, i) => spell(second.header, i));
    assert.ok(copies.every((s) => JSON.stringify(JSON.parse(s)) === JSON.stringify(JSON.parse(second.header))), 'every copy is the same payment');
    const get = (header: string) => fetch(`${h.url}${path}`, { headers: { 'X-PPK-Channel': header } }).then(async (r) => `${r.status} ${await r.text()}`);
    // All at once: the first payment of a new channel makes later ones wait for its check at the mint.
    const answers = await Promise.all([get(first.header), ...copies.map(get)]);
    return { paid: (await status()).periodsPaid, answers: answers.join(' | ') };
  }
  try {
    // Control: the same spelling eight times is one payment, counted once (an exact retry is acknowledged, not counted).
    const same = await burst((header) => header);
    assert.equal(same.paid, 2, `control: two periods paid, two counted (${same.answers})`);
    // The same payment with spaces after its brace: each copy is a "retry" to the channel receiver, a new payment to storage.
    const spelled = await burst((header, i) => header.replace('{', `{${' '.repeat(i)}`));
    assert.ok(spelled.paid <= 2, `two periods were paid for, yet the host counts ${spelled.paid} periods paid (answers: ${spelled.answers})`);
  } finally {
    await h.close();
    await relay.close();
  }
});
