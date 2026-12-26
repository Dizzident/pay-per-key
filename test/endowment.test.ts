import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { OutputData, P2PKBuilder, Wallet, signP2PKProof, type Proof } from '@cashu/cashu-ts';
import { bytesToHex } from '../src/lib/iso.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { endowmentCost } from '../src/lib/backup-math.ts';
import {
  afterSwaps,
  budget,
  checkRedirect,
  checkSlotProofs,
  checkSlotSecret,
  slotLock,
  claimSlot,
  cosignRedirect,
  fundEndowment,
  grossFor,
  proposeRedirect,
  redirectedProofs,
  signDigest,
  slotLocktime, termsId,
  slotState,
  spendWith,
  submitRedirect,
  swapDigest,
  type EndowmentTerms,
  type Slot,
} from '../src/lib/endowment.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = () => fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
/** Until the mint's clock is past `locktime` (it checks locktime < now). */
const waitPast = async (locktime: number) => {
  while (Date.now() / 1000 <= locktime + 1) await sleep(200);
};
const sum = (ps: Proof[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);

test('endowment arithmetic: the locked amount covers the claim fee (and a redirect if asked)', () => {
  // 100 ppk: 0.1 sat per proof, rounded up per swap (the demo mint).
  assert.equal(afterSwaps(4, 100), 3, 'one proof of 4, fee 1');
  assert.equal(grossFor(3, 100), 4);
  assert.equal(grossFor(10, 100), 11, '11 = 8+2+1: three proofs, fee 1');
  assert.ok(afterSwaps(grossFor(10, 100, 2), 100, 2) >= 10, 'enough to survive a redirect and a claim');
  assert.equal(grossFor(10, 0), 10, 'a fee-free mint locks exactly the price');
  const b = budget([{ period: 0, payee: 'x', role: 'host', amount: 11 }, { period: 1, payee: 'x', role: 'host', amount: 11 }], 100);
  assert.deepEqual(b, { locked: 22, net: 20, claimFees: 2, slots: 2 });
});

test('endowment cost against the calculator: fixed amounts, no interest, a fee per claim', () => {
  // BACKUPS.md's example: three copies of an hour of video, 299 sat a year.
  const monthly = endowmentCost({ annualCost: 299, years: 10, periodsPerYear: 12, hosts: 3, auditors: 3, auditorFee: 1, feePpk: 100 });
  assert.equal(Math.round(monthly.calculator), 2093, 'the calculator: a perpetuity earning 5%, prices falling 10% a year');
  assert.equal(Math.round(monthly.calculatorNoInterest), 2990, 'the same perpetuity with money that earns nothing');
  assert.equal(monthly.storage, 120 * 3 * 9, '120 periods × 3 hosts × 9 sat (299 / 12 / 3, rounded up)');
  assert.equal(monthly.locked, 4680, 'plus a fee margin per claim and per move, plus three auditors at 1 sat a month');
  const weekly = endowmentCost({ annualCost: 299, years: 10, periodsPerYear: 52, hosts: 3, auditors: 0, auditorFee: 0, feePpk: 100 });
  assert.equal(weekly.fees, weekly.storage, 'weekly periods: fees as large as the storage (a 2-sat price needs 4 locked)');
});

test('endowment: refuses to lock past the keyset’s final expiry', async () => {
  const fake = { mint: { mintUrl: 'http://m' }, getKeyset: () => ({ id: '00', unit: 'sat', fee: 0, keys: {}, expiry: nowSec() + 60 }) } as unknown as Wallet;
  const t: EndowmentTerms = { id: '', creator: newSecpKey().pk.slice(2), mint: 'http://m', unit: 'sat', auditors: [newSecpKey().pk], threshold: 1, start: nowSec(), periodSec: 3600, periods: 2, graceSec: 60 };
  t.id = termsId(t);
  await assert.rejects(fundEndowment({ sendToOutputs: async () => [] }, fake, t, [{ period: 1, payee: newSecpKey().pk, role: 'host', amount: 4 }]), /expires/);
});

/** A funded endowment: 3 auditors (2 to move money), a host, a spare host, and `periods` short periods. */
async function setup(o: { periods: number; periodSec: number; graceSec: number; net?: number }) {
  const wallet = new Wallet(MINT, { unit: 'sat' });
  await wallet.loadMint();
  const funder = await ViewerWallet.open(MINT);
  await funder.topUp(100);
  const auditors = [newSecpKey(), newSecpKey(), newSecpKey()];
  const host = newSecpKey();
  const spare = newSecpKey();
  const t: EndowmentTerms = {
    id: '', creator: newSecpKey().pk.slice(2), mint: MINT, unit: 'sat', auditors: auditors.map((a) => a.pk), threshold: 2,
    start: nowSec(), periodSec: o.periodSec, periods: o.periods, graceSec: o.graceSec,
  };
  t.id = termsId(t);
  const fee = wallet.getKeyset().fee;
  const amount = grossFor(o.net ?? 5, fee, 2);
  const specs = Array.from({ length: o.periods }, (_, period) => ({ period, payee: host.pk, role: 'host' as const, piece: 0, amount }));
  const slots = await fundEndowment(funder, wallet, t, specs);
  return { wallet, funder, auditors, host, spare, t, slots, fee, amount };
}

test('endowment: a host is paid with every auditor gone (and NUT-11 on this mint)', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const s = await setup({ periods: 2, periodSec: 2, graceSec: 1 });
  assert.equal(s.slots.length, 2);
  for (const slot of s.slots) assert.equal(checkSlotProofs(s.t, slot.period, s.host.pk, slot.proofs), undefined, 'each slot carries its own lock');
  assert.equal(sum(s.slots[0]!.proofs), s.amount);

  // The auditors' keys are thrown away: nobody can ever co-sign anything.
  s.auditors.length = 0;
  const lt = slotLocktime(s.t, 0);
  await waitPast(lt);
  const got = await claimSlot(s.wallet, s.slots[0]!.proofs, s.host.sk);
  assert.equal(sum(got), afterSwaps(s.amount, s.fee), 'the host claims with its key alone: n_sigs (2) binds only the main path');
  assert.equal(await slotState(s.wallet, s.slots[0]!.proofs), 'spent');
  // What the host now holds is ordinary ecash: its wallet takes it.
  const hostWallet = await ViewerWallet.open(MINT);
  await hostWallet.add(got);
  assert.equal(hostWallet.balance, sum(got));

  await waitPast(slotLocktime(s.t, 1));
  assert.equal(sum(await claimSlot(s.wallet, s.slots[1]!.proofs, s.host.sk)), afterSwaps(s.amount, s.fee), 'and the next period, the same');
});

test('endowment: a host cannot claim early', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const s = await setup({ periods: 1, periodSec: 3, graceSec: 1 });
  await assert.rejects(claimSlot(s.wallet, s.slots[0]!.proofs, s.host.sk), /signature threshold not met|not enough|no signatures|0 </, 'before the locktime only the auditors’ path exists');
  assert.equal(await slotState(s.wallet, s.slots[0]!.proofs), 'unspent');
  // Nor can a spare host, before or after.
  await waitPast(slotLocktime(s.t, 0));
  await assert.rejects(claimSlot(s.wallet, s.slots[0]!.proofs, s.spare.sk), 'only the named host’s key opens the refund path');
  assert.equal(sum(await claimSlot(s.wallet, s.slots[0]!.proofs, s.host.sk)), afterSwaps(s.amount, s.fee));
});

test('endowment: auditors redirect a failed host’s payment before the locktime; the host can no longer claim it', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const s = await setup({ periods: 1, periodSec: 4, graceSec: 2 });
  const slot = s.slots[0]!;
  const p = proposeRedirect(s.wallet, s.t, slot, s.spare.pk, { reason: 'failed its chunk check' });
  for (const a of [0, 1]) assert.equal(checkRedirect(s.wallet, s.t, p, { marginSec: 1 }), undefined, `auditor ${a} finds the proposal sound`);
  const sigs = [cosignRedirect(p, s.auditors[0]!.sk), cosignRedirect(p, s.auditors[1]!.sk)];
  const moved = await submitRedirect(s.wallet, p, sigs);
  assert.equal(sum(moved), afterSwaps(s.amount, s.fee));
  assert.equal(checkSlotProofs(s.t, 0, s.spare.pk, moved), undefined, 'the same period’s lock, now refunding to the spare host');

  await waitPast(slotLocktime(s.t, 0));
  await assert.rejects(claimSlot(s.wallet, slot.proofs, s.host.sk), /spent/i, 'the failed host’s proofs are spent');
  // The new host needs nobody who signed: the mint gives it the outputs again (NUT-09).
  const restored = await redirectedProofs(s.wallet, p);
  assert.ok(restored);
  assert.deepEqual(restored.map((x) => x.secret), moved.map((x) => x.secret));
  assert.equal(sum(await claimSlot(s.wallet, restored, s.spare.sk)), afterSwaps(afterSwaps(s.amount, s.fee), s.fee), 'and claims it after the locktime');
});

test('endowment: a single auditor cannot redirect, and a quorum’s signatures bind the outputs', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const s = await setup({ periods: 1, periodSec: 30, graceSec: 5 });
  const slot = s.slots[0]!;
  const p = proposeRedirect(s.wallet, s.t, slot, s.spare.pk, { reason: 'test' });
  const a0 = cosignRedirect(p, s.auditors[0]!.sk);
  await assert.rejects(submitRedirect(s.wallet, p, [a0]), /signature/i, 'one auditor of three, threshold two');
  await assert.rejects(submitRedirect(s.wallet, p, [a0, a0]), /signature/i, 'the same signature twice counts once');
  await assert.rejects(submitRedirect(s.wallet, p, [a0, cosignRedirect(p, s.host.sk)]), /signature/i, 'the host is not an auditor');

  // Two auditors sign the proposal; whoever collected the signatures tries to
  // send the money to outputs of its own instead. SIG_ALL: the mint refuses.
  const sigs = [a0, cosignRedirect(p, s.auditors[1]!.sk)];
  const mine = OutputData.createRandomData(sum(slot.proofs) - s.wallet.getFeesForProofs(slot.proofs).toNumber(), s.wallet.getKeyset());
  await assert.rejects(spendWith(s.wallet, slot.proofs, sigs, mine), /signature/i, 'signatures over other outputs do not count');
  assert.equal(await slotState(s.wallet, slot.proofs), 'unspent', 'nothing moved');
  assert.equal(sum(await submitRedirect(s.wallet, p, sigs)), afterSwaps(s.amount, s.fee), 'the agreed redirect goes through');
});

test('endowment: auditors refuse a proposal whose outputs are not what they claim', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const s = await setup({ periods: 1, periodSec: 30, graceSec: 5 });
  const slot = s.slots[0]!;
  const honest = proposeRedirect(s.wallet, s.t, slot, s.spare.pk, { reason: 'test' });
  // A coordinator keeps the honest secrets (locked to the spare host) on show,
  // but puts the blinded messages of its own plain outputs in the swap.
  const mine = OutputData.createRandomData(sum(slot.proofs) - s.wallet.getFeesForProofs(slot.proofs).toNumber(), s.wallet.getKeyset());
  assert.equal(mine.length, honest.outputs.length);
  const forged = { ...honest, outputs: honest.outputs.map((o, i) => ({ ...o, blindedMessage: { ...o.blindedMessage, B_: mine[i]!.blindedMessage.B_, amount: mine[i]!.blindedMessage.amount.toString() } })) };
  assert.match(checkRedirect(s.wallet, s.t, forged) ?? 'signed', /not what its secret says/, 'every B_ is recomputed from its secret and blinding factor');
  // Had they signed, the money would have gone to the coordinator's outputs:
  const digest = swapDigest(slot.proofs, mine);
  const stolen = await spendWith(s.wallet, slot.proofs, [signDigest(digest, s.auditors[0]!.sk), signDigest(digest, s.auditors[1]!.sk)], mine);
  assert.equal(sum(stolen), afterSwaps(s.amount, s.fee), '(a quorum can sign anything: the check is what stops it)');

  // Other lies the check catches.
  const other = newSecpKey();
  const fromWrong = { ...proposeRedirect(s.wallet, s.t, s.slots[0]!, other.pk, { reason: 'x' }), from: s.spare.pk };
  assert.match(checkRedirect(s.wallet, s.t, fromWrong) ?? '', /inputs/, 'inputs must be the slot’s lock to the named payee');
  const swapped = { ...proposeRedirect(s.wallet, s.t, s.slots[0]!, other.pk, { reason: 'x' }), to: s.spare.pk };
  assert.match(checkRedirect(s.wallet, s.t, swapped) ?? '', /outputs/, 'outputs must be locked to the payee named');
});

test('endowment: after the locktime the mint still lets a quorum spend, so honest auditors stop signing before it', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const s = await setup({ periods: 1, periodSec: 2, graceSec: 1 });
  const slot: Slot = s.slots[0]!;
  const p = proposeRedirect(s.wallet, s.t, slot, s.spare.pk, { reason: 'late' });
  assert.equal(checkRedirect(s.wallet, s.t, p, { marginSec: 1 }), undefined, 'in time');
  await waitPast(slotLocktime(s.t, 0));
  assert.match(checkRedirect(s.wallet, s.t, p, { marginSec: 1 }) ?? '', /too late/, 'an honest auditor no longer signs');
  // The mint itself does not stop a quorum after the locktime: NUT-11 adds the
  // refund path, it does not close the main one. The host must claim promptly.
  const moved = await submitRedirect(s.wallet, p, [cosignRedirect(p, s.auditors[0]!.sk), cosignRedirect(p, s.auditors[2]!.sk)]);
  assert.equal(sum(moved), afterSwaps(s.amount, s.fee), 'a colluding quorum can still take an unclaimed payment');
});

test('NUT-11 on this mint: SIG_INPUTS signatures work with any outputs (why the endowment uses SIG_ALL)', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const wallet = new Wallet(MINT, { unit: 'sat' });
  await wallet.loadMint();
  const funder = await ViewerWallet.open(MINT);
  await funder.topUp(20);
  const [a, b, c, host] = [newSecpKey(), newSecpKey(), newSecpKey(), newSecpKey()];
  const lock = new P2PKBuilder().addLockPubkey([a.pk, b.pk, c.pk]).requireLockSignatures(2).lockUntil(nowSec() + 3600).addRefundPubkey(host.pk).toOptions();
  const proofs = await funder.lockOut(4, lock, [4]);
  // Two auditors sign the proof itself (SIG_INPUTS signs only the secret)...
  const signed = signP2PKProof(signP2PKProof(proofs[0]!, a.sk), b.sk);
  // ...and whoever holds those signatures spends into outputs of its choosing.
  const mine = OutputData.createRandomData(4 - wallet.getFeesForProofs(proofs).toNumber(), wallet.getKeyset());
  const witness = typeof signed.witness === 'string' ? signed.witness : JSON.stringify(signed.witness);
  const { signatures } = await wallet.mint.swap({ inputs: [{ ...signed, witness }], outputs: mine.map((o) => o.blindedMessage) });
  assert.equal(signatures.length, mine.length, 'with SIG_INPUTS, the signer cannot say where the money goes');
});

test('NUT-11 on this mint: the refund path counts n_sigs_refund, not n_sigs', async (t) => {
  if (!(await mintUp())) return t.skip(`no mint at ${MINT}`);
  const wallet = new Wallet(MINT, { unit: 'sat' });
  await wallet.loadMint();
  const funder = await ViewerWallet.open(MINT);
  await funder.topUp(20);
  const [a, b, h1, h2] = [newSecpKey(), newSecpKey(), newSecpKey(), newSecpKey()];
  const locktime = nowSec() + 2;
  const lock = (refundSigs: number) =>
    new P2PKBuilder().addLockPubkey([a.pk, b.pk]).requireLockSignatures(2).lockUntil(locktime).addRefundPubkey([h1.pk, h2.pk]).requireRefundSignatures(refundSigs).sigAll().toOptions();
  const one = await funder.lockOut(4, lock(1), [4]);
  const two = await funder.lockOut(4, lock(2), [4]);
  await waitPast(locktime);
  const out = (ps: Proof[]) => OutputData.createRandomData(4 - wallet.getFeesForProofs(ps).toNumber(), wallet.getKeyset());
  const o1 = out(one);
  assert.equal((await spendWith(wallet, one, [signDigest(swapDigest(one, o1), h2.sk)], o1)).length, o1.length, 'n_sigs_refund 1: either refund key alone (n_sigs 2 does not apply)');
  const o2 = out(two);
  await assert.rejects(spendWith(wallet, two, [signDigest(swapDigest(two, o2), h1.sk)], o2), /signature/i, 'n_sigs_refund 2: one refund key is not enough');
  const d = swapDigest(two, o2);
  assert.equal((await spendWith(wallet, two, [signDigest(d, h1.sk), signDigest(d, h2.sk)], o2)).length, o2.length, 'both refund keys');
});

test('a host’s payment names its piece, and is read only as plainly as it was written', () => {
  const payee = newSecpKey().pk;
  const t: EndowmentTerms = { id: 'x'.repeat(64), creator: newSecpKey().pk.slice(2), mint: 'http://m', unit: 'sat', auditors: [newSecpKey().pk, newSecpKey().pk], threshold: 2, start: nowSec(), periodSec: 60, periods: 2, graceSec: 5 };
  const [piece, other] = ['a'.repeat(64), 'b'.repeat(64)];
  const secret = (sha?: string, terms = t) => {
    const l = slotLock(terms, 0, payee, sha);
    const { pubkey, requiredSignatures, locktime, refundKeys, additionalTags } = l as unknown as { pubkey: string[]; requiredSignatures: number; locktime: number; refundKeys: string[]; additionalTags?: string[][] };
    return JSON.stringify(['P2PK', { nonce: 'c'.repeat(64), data: pubkey[0], tags: [['pubkeys', ...pubkey.slice(1)], ['n_sigs', String(requiredSignatures)], ['locktime', String(locktime)], ['refund', ...refundKeys], ['sigflag', 'SIG_ALL'], ...(additionalTags ?? [])] }]);
  };
  const s = secret(piece);
  const check = (x: string, sha?: string, terms = t) => checkSlotSecret(terms, 0, payee, x, sha);
  assert.equal(check(s, piece), undefined, 'its own piece');
  assert.match(check(s, other) ?? '', /another piece/);
  assert.match(check(s, piece, { ...t, id: 'y'.repeat(64) }) ?? '', /another piece/, 'nor under other terms');
  assert.match(check(secret(), piece) ?? '', /does not say/, 'one that names none');
  assert.match(check(s) ?? '', /unexpected tags/, 'an auditor’s fee names none');
  assert.equal(check(secret()), undefined);
  assert.ok(!s.includes(piece) && !s.includes(t.id), 'the mint, which reads the lock, does not learn which piece');
  for (const [what, odd] of [
    ['n_sigs 2.0', s.replace('["n_sigs","2"]', '["n_sigs","2.0"]')],
    ['n_sigs_refund " 1 "', s.replace('["sigflag"', '["n_sigs_refund"," 1 "],["sigflag"')],
    ['an empty nonce', s.replace('c'.repeat(64), '')],
    ['a tag twice', s.replace('["sigflag"', '["n_sigs","9"],["sigflag"')],
    ['a field more', s.replace('{"nonce"', '{"x":1,"nonce"')],
    ['a space', s.replace(',', ', ')],
  ] as const) {
    assert.notEqual(odd, s, `control: ${what}`);
    assert.match(check(odd, piece) ?? '', /malformed|not a P2PK proof/, what);
  }
});
