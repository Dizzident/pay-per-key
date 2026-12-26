/**
 * Money spread over several mints (GAPS P6), against two independent local
 * Nutshell mints with FakeWallet backends: :3338 (input fee 100 ppk) and
 * :3339 (no fee). Skipped when either is down.
 *
 * What FakeWallet can and cannot show: a FakeWallet mint marks every invoice
 * it issues paid after a few seconds, and "pays" any invoice it is asked to
 * melt without contacting anyone. So the moves below exercise the real
 * NUT-04/NUT-05 calls and our bookkeeping on both sides, but no Lightning
 * payment travels between the two mints. Failure and in-flight payments are
 * forced with FakeWallet's per-invoice description override.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentRequest } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { MultiMintWallet, chooseMint, moveBetween } from '../src/lib/multi-mint.ts';

const A = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const B = process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339';
const up = (m: string) => fetch(`${m}/v1/info`).then((r) => r.ok, () => false);
const bothUp = async () => (await up(A)) && (await up(B));
const log = process.env.PPK_LOG ? (m: string) => console.log(`  [ks] ${m}`) : undefined;
/** FakeWallet (Nutshell): an invoice with this description makes the paying mint report the payment so. */
const fake = (pay: string, check: string) => JSON.stringify({ pay_invoice_state: pay, check_payment_state: check, pay_err: false, check_err: false });
const memStore = (): ProofStore & { data: string | null } => {
  const s = { data: null as string | null, load: async () => s.data, save: async (d: string) => void (s.data = d) };
  return s;
};

test('choosing a mint: an accepted one that holds enough; the preference first, else the fullest', () => {
  const bal = [
    { mint: 'https://a', balance: 50 },
    { mint: 'https://b/', balance: 80 },
    { mint: 'https://c', balance: 5 },
  ];
  assert.equal(chooseMint(bal, ['https://a', 'https://b'], 10), 'https://b/', 'the fullest accepted mint');
  assert.equal(chooseMint(bal, ['https://a', 'https://b'], 10, 'https://a/'), 'https://a', 'the preference, when it qualifies');
  assert.equal(chooseMint(bal, ['https://a', 'https://c'], 10, 'https://c'), 'https://a', 'not a preference that cannot pay');
  assert.equal(chooseMint(bal, ['https://d'], 1), undefined, 'nothing the payee accepts');
});

test('a viewer holds money at two mints, pays at one the creator accepts, caps each, and moves money between them', async (t) => {
  if (!(await bothUp())) return t.skip(`needs mints at ${A} and ${B}`);
  const stores = new Map<string, ReturnType<typeof memStore>>();
  const storeFor = (m: string) => stores.get(m) ?? (stores.set(m, memStore()), stores.get(m)!);
  const mw = await MultiMintWallet.open([A, B, 'http://127.0.0.1:1'], { store: storeFor, maxPerMint: 120 });
  assert.deepEqual(mw.mints, [A, B]);
  assert.ok(mw.offline.has('http://127.0.0.1:1'), 'an unreachable mint is reported, not fatal');

  await mw.topUp(100, A);
  await mw.topUp(40, B);
  assert.equal(mw.balance, 140);
  await assert.rejects(mw.topUp(30, A), /cap/, 'a top-up past the cap is refused');
  assert.equal((await mw.topUp(40)).mint, B, 'without a mint named, the one with most room');

  assert.equal(mw.choose([A, B], 5)!.mintUrl, A, 'pays where it holds most');
  assert.equal(mw.choose([A, B], 5, B)!.mintUrl, B, 'or where the viewer prefers');
  assert.equal(mw.choose([B], 5)!.mintUrl, B, 'only at a mint the payee accepts');
  assert.equal(mw.choose([B], 500), undefined);

  // A move: B issues an invoice, A melts to pay it, B mints.
  const a0 = mw.get(A)!.balance;
  const b0 = mw.get(B)!.balance;
  const r = await mw.move(A, B, 20);
  assert.equal(r.state, 'moved', r.detail);
  assert.equal(mw.get(B)!.balance, b0 + 20);
  assert.equal(mw.get(A)!.balance, a0 - 20 - r.fee, `A paid 20 plus ${r.fee} in fees`);
  assert.ok(r.fee >= 1 && r.fee <= 4, `fee ${r.fee}: FakeWallet charges 1 sat, plus the input fee`);

  // A payment the paying mint fails: nothing moves, and A keeps its proofs.
  const a1 = mw.get(A)!.balance;
  const b1 = mw.get(B)!.balance;
  const failed = await mw.move(A, B, 10, { invoiceDescription: fake('FAILED', 'FAILED') });
  assert.equal(failed.state, 'failed');
  assert.equal(mw.get(A)!.balance, a1, 'the failed payment gave the proofs back');
  assert.equal(mw.get(B)!.balance, b1, 'and B minted nothing (though FakeWallet marks its own invoice paid: we never claim it)');

  // A payment left in flight: the proofs are held aside, saved, and not spendable.
  const pending = await mw.move(A, B, 10, { invoiceDescription: fake('PENDING', 'PENDING') });
  assert.equal(pending.state, 'pending');
  const held = mw.get(A)!.pendingBalance;
  assert.ok(held >= 10, `held aside: ${held}`);
  assert.equal(mw.get(A)!.balance, a1 - held);
  const reopened = await ViewerWallet.open(A, { store: storeFor(A) });
  assert.equal(reopened.pendingBalance, held, 'still held aside after a reload');
  assert.equal(await reopened.settlePending(), 0, 'the mint still reports it in flight');

  // Over a lower cap: rebalance moves the excess to the mint with the most room.
  const heldAt = (m: string) => mw.get(m)!.balance + mw.get(m)!.pendingBalance;
  assert.ok(heldAt(B) - heldAt(A) >= 20, `B ${heldAt(B)}, A ${heldAt(A)}`);
  mw.maxPerMint = heldAt(B) - 10;
  const moves = await mw.rebalance(5);
  assert.equal(moves.length, 1);
  assert.equal(moves[0]!.state, 'moved', moves[0]!.detail);
  assert.equal(moves[0]!.from, B);
  for (const m of mw.mints) assert.ok(heldAt(m) <= mw.maxPerMint, `${m} holds ${heldAt(m)}, under the cap of ${mw.maxPerMint}`);
});

test('a key server takes tokens and channels at two mints, keeps them apart, caps one, and moves between them', async (t) => {
  if (!(await bothUp())) return t.skip(`needs mints at ${A} and ${B}`);
  const out = await mkdtemp(join(tmpdir(), 'ppk-multimint-'));
  const creator = newSecpKey();
  const stateFile = join(out, 'state.db');
  const start = (extra: Partial<Parameters<typeof startKeyServer>[0]> = {}) =>
    startKeyServer({ outDir: out, mintUrl: A, mints: [B], stateFile, log, locked: { privkey: creator.sk, batchSize: 1000 }, channels: { minLifetime: 1, checkMs: 3_600_000, sweepDelaySec: [0, 0] }, ...extra }); // swept at the close: the purses are checked right after (sweeping later: channel-decisions.test.ts)
  let ks = await start();
  t.after(async () => {
    await ks.close().catch(() => undefined);
    await rm(out, { recursive: true, force: true });
  });
  const pkg = await packageContent({ generateSeconds: 40, segmentSeconds: 4, title: 'two mints', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [A, B], creator: generateCreatorKeys(), outDir: out });
  const keyUrl = (i: number) => `${ks.url}/content/${pkg.contentId}/key/${i}`;
  const wa = await ViewerWallet.open(A);
  const wb = await ViewerWallet.open(B);
  await wa.topUp(40);
  await wb.topUp(60);

  const challenge = await fetch(keyUrl(0));
  assert.equal(challenge.status, 402);
  assert.deepEqual(decodePaymentRequest(challenge.headers.get('X-Cashu')!).mints, [A, B], 'the 402 lists every accepted mint');

  // Tokens at either mint are redeemed at that mint and kept apart.
  const payWith = async (w: ViewerWallet, i: number) => fetch(keyUrl(i), { headers: { 'X-Cashu': (await w.pay(1)).token } });
  assert.equal((await payWith(wb, 0)).status, 200);
  assert.equal((await payWith(wb, 1)).status, 200);
  assert.equal((await payWith(wa, 2)).status, 200);
  let bal = ks.balances();
  assert.equal(bal[B]!.balance, 2, 'two 1-sat keys at the no-fee mint');
  assert.equal(bal[A]!.balance, 1, 'one at the other (the viewer paid its swap fee on top)');
  const a0 = bal[A]!.balance;
  const other = await ViewerWallet.open('http://127.0.0.1:3340').catch(() => undefined);
  if (other) {
    await other.topUp(4);
    assert.equal((await payWith(other, 3)).status, 400, 'a mint the creator does not accept is refused');
  }

  // A channel at the second mint: the viewer's payer asks for that mint's offer.
  const payer = await ChannelPayer.load(wb);
  const bought = await payer.buy(ks.url, keyUrl(4), 1, { capacity: 4, lifetime: 600 });
  assert.equal(bought.res.status, 200, await bought.res.clone().text());
  assert.equal((await payer.buy(ks.url, keyUrl(5), 1, { capacity: 4, lifetime: 600 })).res.status, 200);
  assert.equal(ks.stats.channelsOpened, 1);
  const settled = await payer.settle(ks.url);
  assert.equal(settled.closed, 1);
  bal = ks.balances();
  assert.equal(bal[B]!.balance, 4, 'the channel closed at B: its 2 sat joined B, A untouched');
  assert.equal(bal[A]!.balance, a0);

  // A move from B to A over Lightning, and one the paying mint fails.
  await fetch(keyUrl(6), { headers: { 'X-Cashu': (await wb.pay(20)).token } }).then((r) => assert.equal(r.status, 200));
  const moved = await ks.moveBetweenMints(B, A, 10);
  assert.equal(moved.state, 'moved', moved.detail);
  bal = ks.balances();
  assert.equal(bal[A]!.balance, a0 + 10);
  assert.equal(bal[B]!.balance, 24 - 10 - moved.fee);
  const failed = await ks.moveBetweenMints(B, A, 5, { invoiceDescription: fake('FAILED', 'FAILED') });
  assert.equal(failed.state, 'failed');
  assert.deepEqual(ks.balances(), bal, 'a failed move changes nothing');

  // In flight when the key server stops; the mint settles it later; the restart finishes the move.
  const inflight = await ks.moveBetweenMints(B, A, 5, { invoiceDescription: fake('PENDING', 'SETTLED') });
  assert.equal(inflight.state, 'pending');
  assert.ok(ks.balances()[B]!.balance < bal[B]!.balance - 5, 'the proofs left B when the melt started');
  ks.server.closeAllConnections();
  await new Promise((r) => ks.server.close(r));
  ks = await start();
  bal = ks.balances();
  assert.equal(bal[A]!.balance, a0 + 15, 'on restart the paid melt was found and the 5 minted at A');
  assert.equal(ks.stats.mintMoves, 1);
  assert.equal(bal[B]!.balance + bal[A]!.balance, a0 + 24 - moved.fee - ks.stats.moveFees, 'nothing lost: only fees');
});

test('a key server caps what one mint holds: refuses, or moves the excess', async (t) => {
  if (!(await bothUp())) return t.skip(`needs mints at ${A} and ${B}`);
  const out = await mkdtemp(join(tmpdir(), 'ppk-mintcap-'));
  let ks = await startKeyServer({ outDir: out, mintUrl: A, mints: [B], stateFile: ':memory:', log, maxPerMint: 3 });
  t.after(async () => {
    await ks.close().catch(() => undefined);
    await rm(out, { recursive: true, force: true });
  });
  const pkg = await packageContent({ generateSeconds: 40, segmentSeconds: 4, title: 'capped', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [A, B], creator: generateCreatorKeys(), outDir: out });
  const keyUrl = (i: number) => `${ks.url}/content/${pkg.contentId}/key/${i}`;
  const wb = await ViewerWallet.open(B);
  await wb.topUp(30);
  for (let i = 0; i < 3; i++) assert.equal((await fetch(keyUrl(i), { headers: { 'X-Cashu': (await wb.pay(1)).token } })).status, 200);
  const refused = await fetch(keyUrl(3), { headers: { 'X-Cashu': (await wb.pay(1)).token } });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), new RegExp(`holds its limit at .*3339.*pay at ${A}`));
  const pr = decodePaymentRequest((await fetch(keyUrl(3))).headers.get('X-Cashu')!);
  assert.deepEqual(pr.mints, [A], 'the 402 now offers only the mint with room');
  await ks.close();

  // overflow 'move': once B is full, the excess goes to A over Lightning.
  ks = await startKeyServer({ outDir: out, mintUrl: A, mints: [B], stateFile: ':memory:', log, maxPerMint: 6, overflow: 'move', minMove: 2 });
  for (let i = 0; i < 6; i++) assert.equal((await fetch(keyUrl(i), { headers: { 'X-Cashu': (await wb.pay(1)).token } })).status, 200);
  await ks.rebalance(); // the move started by the sixth payment, or a new one
  const bal = ks.balances();
  assert.equal(bal[A]!.balance, 3, 'half the cap moved to A');
  assert.ok(bal[B]!.balance < 3 && bal[B]!.balance >= 0, `B kept the rest less the fee (${bal[B]!.balance})`);
  assert.equal(ks.stats.mintMoves, 1);
});

test('moveBetween refuses nonsense', async (t) => {
  if (!(await up(A))) return t.skip(`no mint at ${A}`);
  const w = await ViewerWallet.open(A);
  await assert.rejects(moveBetween(w, w, 5), /same mint/);
  const w2 = await ViewerWallet.open(B).catch(() => undefined);
  if (w2) await assert.rejects(moveBetween(w, w2, 0), /positive/);
});
