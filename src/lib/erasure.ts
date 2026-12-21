/**
 * Systematic Reed–Solomon erasure coding over GF(2^8) (polynomial 0x11d) with
 * a Cauchy parity matrix: data is cut into k shards, m = n - k parity shards
 * are added, and any k of the n shards rebuild the data. Shards 0..k-1 are the
 * data itself.
 *
 * Every k×k submatrix of [I; Cauchy] is invertible, which is what makes "any
 * k" work. Written here because no maintained pure-JS library exists; tests
 * check every erasure pattern for small codes, and callers hash-check shards
 * and the rebuilt data, so a coding error cannot pass silently.
 */

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);
const inv = (a: number) => {
  if (a === 0) throw new Error('GF(256): no inverse of 0');
  return EXP[255 - LOG[a]!]!;
};
/** Multiplication table for one coefficient: tbl[x] = c·x. */
function mulTable(c: number): Uint8Array {
  const t = new Uint8Array(256);
  for (let x = 1; x < 256; x++) t[x] = mul(c, x);
  return t;
}

/** Row `r` of the n×k encoding matrix. */
function encodingRow(r: number, k: number): number[] {
  if (r < k) return Array.from({ length: k }, (_, j) => (j === r ? 1 : 0));
  // Cauchy: 1 / (x_i + y_j), x_i = r (k..n-1), y_j = j (0..k-1): all distinct.
  return Array.from({ length: k }, (_, j) => inv(r ^ j));
}

function checkParams(k: number, n: number) {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 1 || n < k || n > 256) throw new Error(`bad erasure code ${k}-of-${n}`);
}

/** out ^= c·src, byte by byte. */
function mulAdd(out: Uint8Array, src: Uint8Array, c: number) {
  if (c === 0) return;
  if (c === 1) {
    for (let b = 0; b < out.length; b++) out[b]! ^= src[b]!;
    return;
  }
  const t = mulTable(c);
  for (let b = 0; b < out.length; b++) out[b]! ^= t[src[b]!]!;
}

export interface Encoded {
  k: number;
  n: number;
  /** Original length in bytes (the last data shard is zero-padded). */
  size: number;
  shardSize: number;
  shards: Uint8Array[];
}

export function encode(data: Uint8Array, k: number, n: number): Encoded {
  checkParams(k, n);
  const shardSize = Math.max(1, Math.ceil(data.length / k));
  const shards: Uint8Array[] = [];
  for (let i = 0; i < k; i++) {
    const s = new Uint8Array(shardSize);
    s.set(data.subarray(i * shardSize, Math.min(data.length, (i + 1) * shardSize)));
    shards.push(s);
  }
  for (let r = k; r < n; r++) shards.push(combine(encodingRow(r, k), shards.slice(0, k), shardSize));
  return { k, n, size: data.length, shardSize, shards };
}

function combine(row: number[], inputs: Uint8Array[], shardSize: number): Uint8Array {
  const out = new Uint8Array(shardSize);
  row.forEach((c, j) => mulAdd(out, inputs[j]!, c));
  return out;
}

/** Invert a k×k matrix over GF(256) (Gauss–Jordan). */
function invert(m: number[][]): number[][] {
  const k = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: k }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < k; col++) {
    const pivot = a.findIndex((row, i) => i >= col && row[col] !== 0);
    if (pivot < 0) throw new Error('singular matrix');
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    const p = inv(a[col]![col]!);
    a[col] = a[col]!.map((x) => mul(x, p));
    for (let i = 0; i < k; i++) {
      if (i === col || a[i]![col] === 0) continue;
      const f = a[i]![col]!;
      a[i] = a[i]!.map((x, j) => x ^ mul(f, a[col]![j]!));
    }
  }
  return a.map((row) => row.slice(k));
}

/** The k data shards, from any k available shards (others `undefined`). */
function dataShards(shards: (Uint8Array | undefined)[], k: number, n: number): Uint8Array[] {
  checkParams(k, n);
  const have = shards.map((s, i) => (s ? i : -1)).filter((i) => i >= 0 && i < n);
  if (have.length < k) throw new Error(`need ${k} shards, have ${have.length}`);
  // Prefer data shards: no arithmetic for the ones we hold.
  const use = [...have.filter((i) => i < k), ...have.filter((i) => i >= k)].slice(0, k).sort((a, b) => a - b);
  if (use.every((i, j) => i === j)) return use.map((i) => shards[i]!);
  const size = shards[use[0]!]!.length;
  const decode = invert(use.map((i) => encodingRow(i, k)));
  const inputs = use.map((i) => shards[i]!);
  return Array.from({ length: k }, (_, j) => (shards[j] && j < k ? shards[j]! : combine(decode[j]!, inputs, size)));
}

/** Rebuild the original data from any k shards. */
export function decode(shards: (Uint8Array | undefined)[], k: number, n: number, size: number): Uint8Array {
  const data = dataShards(shards, k, n);
  const out = new Uint8Array(size);
  data.forEach((s, i) => {
    const at = i * s.length;
    if (at < size) out.set(s.subarray(0, Math.min(s.length, size - at)), at);
  });
  return out;
}

/** Recreate shard `index` (byte-identical to the original) from any k others. */
export function rebuild(shards: (Uint8Array | undefined)[], k: number, n: number, index: number): Uint8Array {
  const data = dataShards(shards, k, n);
  return index < k ? data[index]! : combine(encodingRow(index, k), data, data[0]!.length);
}
