import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { decode, encode, rebuild } from '../src/lib/erasure.ts';
import { CHUNK, chunkCount, merkleRoot, prove, randomIndices, verifyProof } from '../src/lib/merkle.ts';
import { annualCost, annualLoss, cheapestFor, oneTimePrice, periodPrice, plan, videoValue } from '../src/lib/backup-math.ts';

/** Every subset of {0..n-1} of size r. */
function* subsets(n: number, r: number, start = 0, acc: number[] = []): Generator<number[]> {
  if (acc.length === r) return yield acc;
  for (let i = start; i < n; i++) yield* subsets(n, r, i + 1, [...acc, i]);
}

test('erasure coding: any k of n shards rebuild the data, for every erasure pattern', () => {
  for (const [k, n] of [[1, 1], [1, 3], [2, 3], [3, 5], [4, 6], [5, 8], [6, 10]] as const) {
    for (const size of [0, 1, k * 7 - 1, 1000]) {
      const data = new Uint8Array(randomBytes(size));
      const enc = encode(data, k, n);
      assert.equal(enc.shards.length, n);
      for (let i = 0; i < k; i++) assert.deepEqual(enc.shards[i]!.subarray(0, Math.max(0, Math.min(enc.shardSize, size - i * enc.shardSize))), data.subarray(i * enc.shardSize, (i + 1) * enc.shardSize), 'systematic: data shards are the data');
      for (const keep of subsets(n, k)) {
        const partial = enc.shards.map((s, i) => (keep.includes(i) ? s : undefined));
        assert.deepEqual(decode(partial, k, n, size), data, `${k}-of-${n}, size ${size}, keeping ${keep}`);
        for (let lost = 0; lost < n; lost++) if (!keep.includes(lost)) assert.deepEqual(rebuild(partial, k, n, lost), enc.shards[lost], `rebuilt shard ${lost} is byte-identical`);
      }
      if (k > 1) assert.throws(() => decode(enc.shards.map((s, i) => (i < k - 1 ? s : undefined)), k, n, size), /need/);
    }
  }
});

test('erasure coding: a larger code, random erasures', () => {
  const data = new Uint8Array(randomBytes(200_000));
  const enc = encode(data, 10, 16);
  for (let trial = 0; trial < 30; trial++) {
    const order = [...Array(16).keys()].sort(() => Math.random() - 0.5).slice(0, 10);
    assert.deepEqual(decode(enc.shards.map((s, i) => (order.includes(i) ? s : undefined)), 10, 16, data.length), data);
  }
});

test('chunk proofs: a holder passes, a host missing chunks or lying fails', () => {
  for (const size of [1, CHUNK, CHUNK + 1, 5 * CHUNK - 3, 37 * CHUNK]) {
    const data = new Uint8Array(randomBytes(size));
    const root = merkleRoot(data);
    const all = [...Array(chunkCount(size)).keys()];
    for (const p of prove(data, all)) assert.ok(verifyProof(root, size, p), `size ${size}, chunk ${p.index}`);
    const [p] = prove(data, [all.length - 1]);
    // Altered chunk, wrong index, wrong size, truncated path: all refused.
    const bad = new Uint8Array(Buffer.from(p!.chunk, 'base64'));
    bad[0]! ^= 1;
    assert.equal(verifyProof(root, size, { ...p!, chunk: Buffer.from(bad).toString('base64') }), false);
    if (all.length > 1) assert.equal(verifyProof(root, size, { ...p!, index: 0 }), false);
    assert.equal(verifyProof(root, size + 1, p!), false);
    if (p!.path.length) assert.equal(verifyProof(root, size, { ...p!, path: p!.path.slice(1) }), false);
  }
  // A host that zeroed a fifth of its chunks is caught by 16 samples almost always ((4/5)^16 ≈ 2.8%).
  const data = new Uint8Array(randomBytes(100 * CHUNK));
  const root = merkleRoot(data);
  const cheat = data.slice();
  cheat.fill(0, 0, 20 * CHUNK);
  let caught = 0;
  for (let t = 0; t < 200; t++) if (!prove(cheat, randomIndices(cheat.length, 16)).every((p) => verifyProof(root, cheat.length, p))) caught++;
  assert.ok(caught > 180, `caught ${caught} of 200`);
});

test('backup maths: durability, cost, value', () => {
  // One copy at 5% a month: lost with probability 1 - 0.95^(365/30) in a year.
  assert.ok(Math.abs(annualLoss({ n: 1, k: 1, monthlyChurn: 0.05, checkDays: 7, repairDays: 1 }) - (1 - 0.95 ** (365 / 30))) < 1e-9, 'one copy: gone within the year (a year being 365/30 thirty-day months)');
  // Two copies: lost if the second goes while the first is still missing (independent of the model's stepping, to first order).
  const two = annualLoss({ n: 2, k: 1, monthlyChurn: 0.05, checkDays: 7, repairDays: 1 });
  assert.ok(two > 0.005 && two < 0.015, `two copies, weekly checks: ${two}`);
  // More pieces or faster repair is safer; 16-of-10 beats 3 copies at about half the storage.
  const l = (n: number, k: number, check = 7) => annualLoss({ n, k, monthlyChurn: 0.05, checkDays: check, repairDays: 1 });
  assert.ok(l(3, 1) < l(2, 1) && l(2, 1) < l(1, 1));
  assert.ok(l(3, 1, 1) < l(3, 1, 30));
  assert.ok(l(16, 10) < l(3, 1));
  assert.ok(l(16, 10) > 0, 'never exactly zero');
  assert.equal(annualCost({ sizeBytes: 1e9, n: 16, k: 10, pricePerGBMonth: 10 }), 192);
  assert.equal(periodPrice(5e6, 10, 30), 1, 'at least one whole unit per period');
  assert.equal(periodPrice(1e12, 10, 30 * 86400), 10_000);
  // Earnings 100 next year, halving, 10% discount; a perpetuity check for the one-time price.
  const v = videoValue({ nextYearEarnings: 100, yearlyDecay: 0.5, discountRate: 0.1 });
  assert.ok(Math.abs(v - 100 / 1.1 / (1 - 0.5 / 1.1)) < 1e-6);
  assert.ok(Math.abs(oneTimePrice({ annualCost: 10, priceDecline: 0, discountRate: 0.05 }) - 210) < 1e-9);
  const rows = plan({ sizeBytes: 375e6, pricePerGBMonth: 10, monthlyChurn: 0.05, checkDays: 7, repairDays: 1, value: 5000 });
  assert.equal(rows[0]!.cost, 0);
  assert.equal(cheapestFor(rows, 1e-6)!.label, '30 pieces, any 20', 'with no cost per host, more and smaller pieces win');
  const withOverhead = plan({ sizeBytes: 375e6, pricePerGBMonth: 10, monthlyChurn: 0.05, checkDays: 7, repairDays: 1, value: 5000, payment: { everyDays: 28, fee: 1 } });
  assert.equal(cheapestFor(withOverhead, 1e-6)!.label, '16 pieces, any 10', 'a fixed cost per host favours fewer pieces');
  assert.ok(rows.find((r) => r.n === 16)!.worth);
});
