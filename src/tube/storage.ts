import type { IncomingMessage } from 'node:http';
import { aboutPayment, restMs } from '../lib/mint-manners.ts';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { FromDisk } from '../lib/from-disk.ts';
import { TreeOf, proveFromDisk, treeBytes, treeOfFile } from '../lib/merkle-disk.ts';
import { readBody, type Send } from '../lib/channel-receiver.ts';
import { CHUNK, type ChunkProof } from '../lib/merkle.ts';
import { periodPrice } from '../lib/backup-math.ts';
import { curvePrice, type SupplyCurve } from '../lib/market.ts';
import { onlyEcash } from '../lib/keysets.ts';
import { deserializeProofs, serializeProofs, type Proof, type SerializedOutputData, type Wallet } from '@cashu/cashu-ts';
import { acceptSlots, afterClaim, claimSaved, slotLocktime, slotState, type EndowmentTerms } from '../lib/endowment.ts';
import { readRecord } from '../lib/file-store.ts';
import { keyFile } from '../lib/key-file.ts';
import { newSecpKey, secpPublicKey } from '../lib/locked.ts';
import { writeWhole } from '../lib/write-whole.ts';
import { checkVoucher, voucherId } from '../lib/voucher.ts';

export interface StorageOptions {
  dir: string;
  unit: string;
  mintUrl: string;
  /** Price per GB per month when empty (the host's cost); every period costs at least one whole unit. */
  pricePerGBMonth: number;
  /**
   * Price when full; between the two the price follows a supply curve of how
   * full the host is (lib/market.ts). Default: the same as the floor (a flat price).
   */
  ceilingPerGBMonth?: number;
  /** Total space for pieces. Default: 16 of the largest piece. */
  capacityBytes?: number;
  /** One paid period: the owner proves-then-pays once per period. */
  periodSec: number;
  /**
   * Unpaid this long past a period it was paid for, a piece is deleted.
   * Default: 30 days, so that a creator can be ill or offline. A piece nobody
   * has paid for yet gets one period at most.
   */
  graceSec?: number;
  /** Largest piece accepted. */
  maxBytes?: number;
  /** The host's Nostr key, which signs its offers: named in /storage/info, so that an offer of someone else's cannot pass for its own. */
  pubkey?: string;
  /** Take a channel payment (the host's channel receiver): an error, or paid; `retry`: the same payment again, already counted. */
  pay: (header: string, path: string, item: string, price: number) => Promise<{ error?: string; retry?: boolean }>;
  /**
   * Accept endowments (lib/endowment.ts): a piece's future periods paid up
   * front as ecash locked to auditors, refundable to this host's key after
   * each period. The host claims each period when its locktime passes, with
   * `wallet` (loaded, on this mint), and hands the proofs to `deposit`.
   */
  endowment?: { wallet: Wallet; deposit: (proofs: Proof[]) => Promise<unknown> };
  log: (msg: string) => void;
}

/** The most pieces that nobody has paid for: each costs a little at every look, however small it is. */
const MAX_UNPAID = 10_000;
/** Pieces up to this size are answered with from memory. */
const SMALL = 64 << 10;

/** A period's payment this host holds, until it can claim it. */
interface HeldSlot {
  period: number;
  locktime: number;
  proofs: string[];
  /** Claim outputs, saved before the claim swap so a lost answer can be restored. */
  outputs?: SerializedOutputData[];
}

interface Contract {
  sha256: string;
  size: number;
  root: string;
  /** Per period, as agreed at upload (at least one whole unit). */
  price: number;
  /** The rate it was agreed at. */
  perGBMonth?: number;
  created: number;
  /** Last payment (or creation): unpaid for a period plus grace, the piece is dropped. */
  lastPaid: number;
  periodsPaid: number;
  earned: number;
  challenges: number;
  lastHeader?: string;
  /** Vouchers handed in: being claimed (with the claim's outputs), or claimed at `done` (ms). */
  vouchers?: Record<string, { outputs?: SerializedOutputData[]; done?: number }>;
  /** Endowments paying for this piece, by endowment id. */
  endowments?: Record<string, { terms: EndowmentTerms; slots: HeldSlot[] }>;
}

export interface StorageStats {
  pieces: number;
  bytes: number;
  periodsPaid: number;
  earned: number;
  challengesAnswered: number;
  droppedUnpaid: number;
  /** Endowment periods claimed, and periods auditors moved to another host before we could claim them. */
  endowClaimed: number;
  endowRedirected: number;
}

/**
 * Paid storage on a host: anyone may upload a piece (addressed by its
 * sha256); the owner checks each period that the host still holds it (a few
 * random chunks with Merkle paths) and pays for that period through a channel.
 * Pieces left unpaid are deleted. The host never learns what the piece is:
 * it is one erasure-coded shard of an already encrypted video.
 */
export async function startStorage(o: StorageOptions) {
  const dir = join(o.dir, 'pieces');
  await mkdir(dir, { recursive: true });
  /** Of each piece, the hashes that a proof takes (lib/merkle-disk.ts). */
  const trees = join(o.dir, 'trees');
  await mkdir(trees, { recursive: true });
  /** Uploads that are not all here yet (none is, at a start). */
  const uploads = join(o.dir, 'uploads');
  await rm(uploads, { recursive: true, force: true });
  await mkdir(uploads);
  const stateFile = join(o.dir, 'contracts.json');
  const contracts = new Map<string, Contract>(
    ((await readRecord<Contract[]>(stateFile)) ?? []).map((c) => [c.sha256, c]),
  );
  const stats: StorageStats = { pieces: contracts.size, bytes: 0, periodsPaid: 0, earned: 0, challengesAnswered: 0, droppedUnpaid: 0, endowClaimed: 0, endowRedirected: 0 };
  // The key endowment payments refund to: ours alone, kept with the pieces.
  const endowSk = o.endowment
    ? (await keyFile(join(o.dir, 'endowment-key.json'), () => ({ sk: newSecpKey().sk }))).keys.sk
    : undefined;
  const endowKey = endowSk && secpPublicKey(endowSk);
  /** Paid up to (unix seconds): the last locktime of the endowment slots held for now and the periods that follow on. */
  const paidUntil = (c: Contract) => {
    let until = 0;
    for (const { terms: t, slots } of Object.values(c.endowments ?? {})) {
      // Only through the unbroken run of periods from now: a slot for a time years ahead does not pay for the years before it.
      let covered = Date.now() / 1000 + o.periodSec;
      for (const x of [...slots].sort((a, b) => a.period - b.period)) {
        const start = t.start + x.period * t.periodSec;
        if (start > covered + 1) break;
        covered = Math.max(covered, start + t.periodSec);
        until = Math.max(until, x.locktime);
      }
    }
    return until;
  };
  const grace = (o.graceSec ?? Math.max(o.periodSec, 30 * 86_400)) * 1000;
  const graceFor = (c: Contract) => (c.periodsPaid ? grace : Math.min(grace, o.periodSec * 1000));
  const maxBytes = o.maxBytes ?? 512 * 1024 * 1024;
  const save = () => writeWhole(stateFile, JSON.stringify([...contracts.values()]));
  const capacity = o.capacityBytes ?? 16 * maxBytes;
  const curve: SupplyCurve = { floor: o.pricePerGBMonth, ceiling: Math.max(o.pricePerGBMonth, o.ceilingPerGBMonth ?? o.pricePerGBMonth) };
  /** Paid for, at least once or by an endowment. What nobody has paid for costs nothing to upload, so it says nothing about demand and gives way when space is needed. */
  const paidFor = (c: Contract) => c.periodsPaid > 0 || paidUntil(c) * 1000 > Date.now();
  const sold = () => [...contracts.values()].reduce((t, c) => t + (paidFor(c) ? c.size : 0), 0);
  /** Pieces a payment is being taken for right now: not to be deleted under it. */
  const paying = new Map<string, number>();
  async function whilePaying<T>(sha: string, run: () => Promise<T>): Promise<T> {
    paying.set(sha, (paying.get(sha) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const n = paying.get(sha)! - 1;
      if (n) paying.set(sha, n);
      else paying.delete(sha);
    }
  }
  /** Bytes of uploads being written. */
  let incoming = 0;
  /** Room for `bytes` more, if need be by deleting pieces nobody has paid for, oldest first. */
  async function makeRoom(bytes: number): Promise<boolean> {
    const free = () => (unpaid() < MAX_UNPAID ? capacity - stats.bytes - incoming : 0);
    const unpaid = () => (contracts.size < MAX_UNPAID ? 0 : [...contracts.values()].filter((c) => !paidFor(c)).length);
    if (free() >= bytes) return true;
    const idle = [...contracts.values()].filter((c) => !paidFor(c) && !paying.has(c.sha256)).sort((a, b) => a.created - b.created);
    if (capacity - stats.bytes - incoming + idle.reduce((t, c) => t + c.size, 0) < bytes) return false;
    for (const c of idle) {
      if (free() >= bytes) break;
      if (contracts.get(c.sha256) !== c || paidFor(c) || paying.has(c.sha256)) continue;
      stats.droppedUnpaid++;
      await drop(c, 'never paid for, and the space is needed');
    }
    return free() >= bytes;
  }
  /** List price now, or as it would be with `extra` more bytes stored (what a new piece pays). Rounded to 0.1. */
  const listPrice = (extra = 0) => Math.round(curvePrice(curve, (sold() + extra) / capacity) * 10) / 10;
  /** Quotes this host has made (by bid event id): honoured for one piece each until they expire. */
  const bids = new Map<string, { price: number; maxBytes: number; validUntil: number }>();
  const refresh = () => {
    stats.pieces = contracts.size;
    stats.bytes = [...contracts.values()].reduce((t, c) => t + c.size, 0);
  };
  refresh();
  /** Undefined if the file is gone; any other error (too many files open, say) is not taken for that: a contract holds money. */
  const load = (sha: string) => readFile(join(dir, sha)).then((b) => new Uint8Array(b), (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
  const json = { 'Content-Type': 'application/json' };

  /** Uploads under way, the oldest first. So much of them lies on the disk at most: then the one that has taken longest goes. */
  const coming = new Set<{ bytes: number; stop: () => void }>();
  const maxComing = Math.max(4 * maxBytes, 64 << 20);
  /** An upload, onto the disk as it comes. Undefined if it is too large. Whoever gets the file moves or deletes it. */
  async function takeIn(req: IncomingMessage) {
    const file = join(uploads, randomBytes(12).toString('hex'));
    const mine = { bytes: 0, stop: () => void req.destroy() };
    const of = new TreeOf();
    let came = 0;
    const to = await open(file, 'w');
    coming.add(mine);
    try {
      for await (const part of req as AsyncIterable<Buffer>) {
        // (What is too much is read and dropped, so that the refusal can be sent.)
        if ((came += part.length) > maxBytes) {
          if (came > 2 * maxBytes + (1 << 20)) break;
          continue;
        }
        of.update(part);
        await to.writeFile(part); // (all of it: write() may take less)
        mine.bytes += part.length;
        let all = [...coming].reduce((n, x) => n + x.bytes, 0);
        for (const x of coming) {
          if (all <= maxComing) break;
          all -= x.bytes;
          coming.delete(x);
          x.stop();
        }
      }
      await to.close();
      if (came <= maxBytes) return { file, size: of.size, ...(await of.end()) };
    } catch (e) {
      await to.close().catch(() => undefined);
      await rm(file, { force: true });
      throw e;
    } finally {
      coming.delete(mine);
    }
    await rm(file, { force: true });
    return undefined;
  }
  /**
   * Where the tree of a piece is. Made anew, one at a time, if there is none yet, or if the piece was written to since:
   * it is of what is on the disk, so that a piece gone bad in one place fails its next check wherever that looks.
   */
  let making: Promise<unknown> = Promise.resolve();
  const made = new Map<string, Promise<void>>();
  async function treeOf(c: Contract): Promise<string> {
    const file = join(trees, c.sha256);
    const [tree, piece] = await Promise.all([file, join(dir, c.sha256)].map((f) => stat(f).catch(() => undefined)));
    if (tree?.size === treeBytes(c.size) && piece && tree.mtimeMs >= piece.mtimeMs) return file;
    await makeTree(c);
    return file;
  }
  function makeTree(c: Contract): Promise<void> {
    const file = join(trees, c.sha256);
    let mine = made.get(c.sha256);
    if (!mine) {
      mine = making.then(async () => {
        const { tree, root } = await treeOfFile(join(dir, c.sha256));
        if (!contracts.has(c.sha256)) return;
        if (root !== c.root) o.log(`error: piece ${c.sha256.slice(0, 8)} has gone bad on the disk: it fails its checks from now on`);
        await writeWhole(file, tree);
      }).finally(() => made.delete(c.sha256));
      made.set(c.sha256, mine);
      making = mine.catch(() => undefined);
    }
    return mine;
  }
  /** When each piece was last read whole (ms), and how often that is done: at least once between two checks. */
  const looked = new Map<string, number>();
  const lookEvery = Math.max(3_600_000, (o.periodSec * 1000) / 2);
  let looking = false;
  /**
   * A disk does not say when it loses something: every piece is read again now and then, one at a time, in the background,
   * for a second at each tick: as many as that is enough for, and one at least.
   */
  async function lookAgain() {
    if (looking) return;
    looking = true;
    try {
      for (const sha of looked.keys()) if (!contracts.has(sha)) looked.delete(sha);
      const at = (c: Contract) => looked.get(c.sha256) ?? 0;
      const until = performance.now() + 1000;
      for (const c of [...contracts.values()].filter((c) => Date.now() - at(c) > lookEvery).sort((a, b) => at(a) - at(b))) {
        looked.set(c.sha256, Date.now());
        // (Gone altogether, or unreadable: whoever asks for it is told.)
        if (contracts.has(c.sha256)) await makeTree(c).catch(() => undefined);
        if (performance.now() > until) break;
      }
    } finally {
      looking = false;
    }
  }

  async function drop(c: Contract, why: string) {
    contracts.delete(c.sha256);
    await rm(join(dir, c.sha256), { force: true });
    await rm(join(trees, c.sha256), { force: true });
    refresh();
    await save();
    o.log(`deleted piece ${c.sha256.slice(0, 8)} (${why}) after ${c.periodsPaid} paid periods`);
  }

  async function route(req: IncomingMessage, path: string, send: Send): Promise<boolean> {
    if (path === '/storage/info' && req.method === 'GET') {
      send(200, JSON.stringify({ pricePerGBMonth: listPrice(), floor: curve.floor, ceiling: curve.ceiling, utilisation: sold() / capacity, capacityBytes: capacity, unit: o.unit, mint: o.mintUrl, periodSec: o.periodSec, graceSec: grace / 1000, maxBytes, chunkSize: CHUNK, minimumPerPeriod: 1, channels: '/channel/info', ...(endowKey && { endowKey }), ...(o.pubkey && { pubkey: o.pubkey }) }), json);
      return true;
    }
    const m = /^\/storage\/([0-9a-f]{64})(\/challenge|\/pay|\/voucher|\/status|\/endow)?$/.exec(path);
    if (!m) return false;
    const sha = m[1]!;
    const c = contracts.get(sha);

    if (!m[2] && req.method === 'PUT') {
      const came = await takeIn(req).catch(() => undefined);
      if (!came) {
        send(413, `piece larger than ${maxBytes} bytes, or cut short`);
        return true;
      }
      const { file, size, root, tree } = came;
      try {
        if (came.sha256 !== sha) {
          send(400, 'bytes do not match the sha256 in the path');
          return true;
        }
        if (!contracts.has(sha)) {
          if (!(await makeRoom(size))) {
            send(507, 'storage full');
            return true;
          }
          // The price is agreed now and holds for the contract: a quote this
          // host made for this upload, or its list price as it will be with the piece.
          const bidId = String(req.headers['x-ppk-bid'] ?? '');
          let perGBMonth = listPrice(size);
          if (bidId) {
            const b = bids.get(bidId);
            if (!b || b.validUntil < Date.now() / 1000 || size > b.maxBytes) {
              send(409, 'unknown, used or expired bid');
              return true;
            }
            bids.delete(bidId);
            perGBMonth = b.price;
          }
          incoming += size;
          try {
            await writeFile(join(trees, sha), tree);
            await rename(file, join(dir, sha));
          } finally {
            incoming -= size;
          }
          const now = Date.now();
          // (Not over one that came at the same time: it may be paid for by now.)
          if (!contracts.has(sha)) contracts.set(sha, { sha256: sha, size, root, price: periodPrice(size, perGBMonth, o.periodSec), perGBMonth, created: now, lastPaid: now, periodsPaid: 0, earned: 0, challenges: 0 });
          looked.set(sha, now);
          refresh();
          await save();
          o.log(`storing piece ${sha.slice(0, 8)} (${(size / 1024).toFixed(0)} KiB) at ${periodPrice(size, perGBMonth, o.periodSec)} ${o.unit} per ${o.periodSec} s period, paid after each check`);
        }
      } finally {
        await rm(file, { force: true });
      }
      const k = contracts.get(sha);
      if (!k) {
        send(503, 'dropped again already, for want of space: try again');
        return true;
      }
      send(200, JSON.stringify({ sha256: sha, size: k.size, root: k.root, chunkSize: CHUNK, price: k.price, pricePerGBMonth: k.perGBMonth, periodSec: o.periodSec }), json);
      return true;
    }
    if (!c) {
      send(404, 'not storing this piece');
      return true;
    }
    if (m[2] === '/endow' && req.method === 'POST') {
      const body = await readBody(req, 8 << 20);
      send(...(await whilePaying(sha, () => endow(c, body))));
      return true;
    }
    if (m[2] === '/voucher' && req.method === 'POST') {
      let proofs: Proof[];
      let salt: string;
      try {
        const v = JSON.parse(await readBody(req)) as { proofs: string[]; salt: string };
        proofs = deserializeProofs(v.proofs);
        salt = v.salt;
      } catch {
        send(400, 'expected {"proofs": [...], "salt": "..."}');
        return true;
      }
      // (Two checkers may hand in the same one at once.)
      const id = `${sha}:${salt}:${proofs.map((p) => p.secret).sort().join()}`;
      const turn = claims.get(id) ?? whilePaying(sha, () => takeVoucher(c, proofs, salt)).finally(() => claims.delete(id));
      claims.set(id, turn);
      send(...(await turn));
      return true;
    }
    if ((!m[2] && req.method === 'GET') || m[2] === '/challenge') {
      let piece: FromDisk | undefined;
      try {
        piece = await FromDisk.open(join(dir, sha));
      } catch (e) {
        o.log(`could not read piece ${sha.slice(0, 8)}: ${(e as Error).message}`);
        send(503, 'cannot read it now: try again');
        return true;
      }
      if (!piece) {
        // The file is gone (disk failure, someone deleted it): say so honestly,
        // and stop charging for it.
        contracts.delete(sha);
        await save();
        o.log(`piece ${sha.slice(0, 8)} is missing from disk; told its owner`);
        send(404, 'lost this piece');
        return true;
      }
      if (!m[2]) {
        // Retrieval is part of the contract: the owner (or anyone restoring) gets it back.
        const small = piece.length <= SMALL ? await piece.close().then(() => load(sha)) : undefined;
        send(200, small ?? piece, { 'Content-Type': 'application/octet-stream' });
        return true;
      }
      await piece.close();
    }
    if (m[2] === '/status' && req.method === 'GET') {
      send(200, JSON.stringify({ size: c.size, root: c.root, price: c.price, periodsPaid: c.periodsPaid, lastPaid: c.lastPaid, challenges: c.challenges, paidUntil: paidUntil(c) || undefined }), json);
      return true;
    }
    if (m[2] === '/challenge' && req.method === 'POST') {
      let indices: number[];
      try {
        indices = (JSON.parse(await readBody(req)) as { indices: number[] }).indices;
        if (!Array.isArray(indices) || indices.length === 0 || indices.length > 64) throw new Error();
      } catch {
        send(400, 'expected {"indices": [chunk numbers]} (1 to 64)');
        return true;
      }
      c.challenges++;
      stats.challengesAnswered++;
      const proofs: ChunkProof[] = await proveFromDisk(join(dir, sha), await treeOf(c), c.size, indices);
      send(200, JSON.stringify({ proofs }), json);
      return true;
    }
    if (m[2] === '/pay' && req.method === 'GET') {
      const header = req.headers['x-ppk-channel'];
      if (typeof header !== 'string') {
        send(402, `payment required: ${c.price} ${o.unit} per period`, { 'X-PPK-Channels': '/channel/info', 'X-PPK-Price': `${c.price} ${o.unit}` });
        return true;
      }
      const err = await whilePaying(sha, async () => {
        const { error: why, retry } = await o.pay(header, path, `${sha}/${c.periodsPaid + 1}`, c.price);
        if (!why && !retry && header !== c.lastHeader) {
          // (A retry of a payment is acknowledged again, not counted twice.)
          c.lastHeader = header;
          c.periodsPaid++;
          c.earned += c.price;
          c.lastPaid = Date.now();
          stats.periodsPaid++;
          stats.earned += c.price;
          await save();
        }
        return why;
      });
      if (err) {
        send(400, err);
        return true;
      }
      send(200, JSON.stringify({ periodsPaid: c.periodsPaid }), json);
      return true;
    }
    return false;
  }

  /**
   * A quote for one piece of `pieceBytes`: the list price as it would be with
   * the piece stored, or nothing if it would not fit or the buyer's limit is
   * lower. The caller signs and publishes it, then registers its id.
   */
  function quote(pieceBytes: number, maxPrice?: number): number | undefined {
    if (pieceBytes > maxBytes || sold() + pieceBytes > capacity) return undefined;
    const price = listPrice(pieceBytes);
    return maxPrice !== undefined && price > maxPrice ? undefined : price;
  }
  function registerBid(id: string, price: number, pieceBytes: number, validUntil: number) {
    for (const [k, b] of bids) if (b.validUntil < Date.now() / 1000) bids.delete(k);
    bids.set(id, { price, maxBytes: pieceBytes, validUntil });
  }

  const claims = new Map<string, Promise<[number, string]>>();
  /**
   * A period's pay as a voucher (lib/voucher.ts), from the creator or a
   * checker of theirs: claimed at once. The same voucher twice is one
   * period, answered alike.
   */
  async function takeVoucher(c: Contract, proofs: Proof[], salt: string): Promise<[number, string]> {
    if (!o.endowment || !endowKey || !endowSk) return [404, 'this host takes no vouchers'];
    const { wallet, deposit } = o.endowment;
    const seen = (c.vouchers ??= {});
    const id = voucherId(proofs);
    if (!seen[id]?.done) {
      try {
        const why = checkVoucher(proofs, endowKey, c.sha256, salt);
        if (why) return [400, why];
        const net = proofs.reduce((t, p) => t + p.amount.toNumber(), 0) - wallet.getFeesForProofs(proofs).toNumber();
        if (net < c.price) return [402, `worth ${net}, and a period is ${c.price} ${o.unit}`];
      } catch {
        return [400, 'not proofs of this mint'];
      }
      if (restMs(wallet.mint.mintUrl)) return [503, 'the mint is busy: try again in some minutes'];
      // Kept before the claim, so that a lost answer can be fetched again (and that money is ours, whoever asks).
      const v = (seen[id] ??= {});
      let got: Proof[] | undefined;
      try {
        got = await claimSaved(wallet, proofs, endowSk, v, save);
      } catch (err) {
        if (restMs(wallet.mint.mintUrl)) return [503, 'the mint is busy: try again in some minutes'];
        const state = await afterClaim(wallet, proofs, v);
        if (typeof state === 'string') {
          o.log(`could not claim a voucher for piece ${c.sha256.slice(0, 8)}: ${(err as Error).message}`);
          if (state === 'unknown' || state === 'pending' || (state === 'unspent' && !aboutPayment(err))) return [503, 'the mint has not decided: try again'];
          delete seen[id];
          await save();
          return [400, state === 'unspent' ? 'the mint refused it' : 'already spent'];
        }
        got = state;
      }
      await deposit(got);
      const net = got.reduce((t, p) => t + p.amount.toNumber(), 0);
      const at = Date.now();
      seen[id] = { done: at };
      // (Forgotten after a year: long past any voucher's locktime.)
      for (const [k, x] of Object.entries(seen)) if (x.done && at - x.done > 366 * 86_400_000) delete seen[k];
      c.periodsPaid++;
      c.earned += net;
      c.lastPaid = at;
      stats.periodsPaid++;
      stats.earned += net;
      await save();
    }
    return [200, JSON.stringify({ periodsPaid: c.periodsPaid })];
  }

  /**
   * Take an endowment's slots for a piece we store: { terms, slots: [{ period,
   * proofs (serialized) }] }. Each must be its period's lock refunding to our
   * key, signed by the mint, unspent, and worth our contract price for the
   * endowment's period once claimed.
   */
  async function endow(c: Contract, raw: string): Promise<[number, string, Record<string, string>?]> {
    if (!o.endowment || !endowKey) return [404, 'this host does not take endowments'];
    let body: { terms: EndowmentTerms; slots: { period: number; proofs: string[] }[] };
    let slots: { period: number; proofs: Proof[] }[];
    try {
      body = JSON.parse(raw) as typeof body;
      slots = body.slots.map((x) => ({ period: x.period, proofs: onlyEcash(deserializeProofs(x.proofs)) }));
    } catch {
      return [400, 'expected {"terms": …, "slots": [{"period", "proofs"}]}'];
    }
    const t = body.terms;
    if (t.mint !== o.mintUrl || t.unit !== o.unit) return [400, 'another mint or unit'];
    // The terms are whoever's sends them, and their auditors can take the money back: nothing far off is taken for pay now (review 55, M1).
    if (!(t.start <= Date.now() / 1000 + o.periodSec + 60)) return [400, `an endowment must start within a period (${o.periodSec} s)`];
    if (!(t.graceSec <= Math.max(o.periodSec, grace / 1000))) return [400, `the grace time may be ${Math.max(o.periodSec, grace / 1000)} s at most`];
    const minNet = Math.ceil((c.price * t.periodSec) / o.periodSec);
    const why = await acceptSlots(o.endowment.wallet, t, endowKey, slots, minNet, c.sha256).catch((e: Error) => e.message);
    if (why) return [400, why];
    const held = (c.endowments ??= {});
    const e = (held[t.id] ??= { terms: t, slots: [] });
    if (JSON.stringify(e.terms) !== JSON.stringify(t)) return [409, 'different terms for the same endowment'];
    // Worthless if already spent (e.g. moved away before it reached us).
    const secrets = (xs: { proofs: string[] }[]) => new Set(xs.flatMap((x) => deserializeProofs(x.proofs).map((p) => p.secret)));
    const isNew = (x: { proofs: Proof[] }) => x.proofs.every((p) => !secrets(e.slots).has(p.secret));
    for (const x of slots.filter(isNew)) if ((await slotState(o.endowment.wallet, x.proofs)) !== 'unspent') return [400, `period ${x.period} is already spent`];
    // (Each names the piece it is for, and these terms: acceptSlots. So it keeps this piece and no other. Nothing is waited for from here on.)
    const fresh = slots.filter(isNew);
    for (const x of fresh) e.slots.push({ period: x.period, locktime: slotLocktime(t, x.period), proofs: serializeProofs(x.proofs) });
    await save();
    o.log(`endowment ${t.id.slice(0, 8)} for piece ${c.sha256.slice(0, 8)}: holding ${e.slots.length} periods, paid until ${new Date(paidUntil(c) * 1000).toISOString()}`);
    return [200, JSON.stringify({ accepted: fresh.length, held: e.slots.length, paidUntil: paidUntil(c) }), json];
  }

  /**
   * Claim every held slot whose locktime has passed, with our key alone. A
   * slot the mint says is spent, and that we did not claim, was moved by the
   * auditors (we failed a check): it is dropped, and so is the piece once
   * nothing else pays for it.
   */
  let claiming = false;
  /** Payments that could not be claimed, and when they are tried again. */
  const again = new WeakMap<HeldSlot, { times: number; next: number }>();
  /**
   * Is the money still there? Asked once a period of the slot each endowment
   * pays with next: one its auditors have moved pays for nothing, and the
   * piece is not kept for it until its locktime.
   */
  const asked = new Map<string, number>();
  async function dropMoved() {
    if (!o.endowment) return;
    const { wallet } = o.endowment;
    for (const c of [...contracts.values()]) {
      for (const [id, e] of Object.entries(c.endowments ?? {})) {
        const key = `${c.sha256}:${id}`;
        if (Date.now() - (asked.get(key) ?? 0) < o.periodSec * 1000) continue;
        asked.set(key, Date.now());
        // (The next, and if that is gone the one after it, and so on.)
        for (;;) {
          const x = [...e.slots].sort((a, b) => a.period - b.period)[0];
          if (!x || x.outputs || (await slotState(wallet, deserializeProofs(x.proofs)).catch(() => 'unknown')) !== 'spent' || x.outputs) break;
          e.slots = e.slots.filter((y) => y !== x);
          stats.endowRedirected++;
          await save();
          o.log(`period ${x.period} of piece ${c.sha256.slice(0, 8)} was moved away by the auditors`);
        }
      }
    }
    for (const k of asked.keys()) if (!contracts.has(k.slice(0, 64))) asked.delete(k);
  }
  async function claimDue() {
    if (!o.endowment || !endowSk || claiming) return;
    claiming = true;
    const { wallet, deposit } = o.endowment;
    try {
      for (const c of [...contracts.values()]) {
        for (const e of Object.values(c.endowments ?? {})) {
          for (const x of e.slots.filter((y) => y.locktime < Date.now() / 1000 - 1 && (again.get(y)?.next ?? 0) <= Date.now())) {
            if (restMs(wallet.mint.mintUrl)) return; // (asking now would keep its limit up)
            const proofs = deserializeProofs(x.proofs);
            let got: Proof[] | undefined;
            try {
              got = await claimSaved(wallet, proofs, endowSk, x, save);
            } catch (err) {
              if (restMs(wallet.mint.mintUrl)) return;
              const state = await afterClaim(wallet, proofs, x); // (our earlier claim went through?)
              if (typeof state !== 'string') got = state;
              else {
                if (state !== 'spent') {
                  o.log(`could not claim period ${x.period} of piece ${c.sha256.slice(0, 8)} yet: ${(err as Error).message}`);
                  const times = (again.get(x)?.times ?? 0) + 1;
                  again.set(x, { times, next: Date.now() + Math.min(3_600_000, 15_000 * 2 ** times) });
                  if (aboutPayment(err)) continue;
                  return; // (the mint's fault: the others would fare no better now)
                }
                e.slots = e.slots.filter((y) => y !== x);
                stats.endowRedirected++;
                await save();
                o.log(`period ${x.period} of piece ${c.sha256.slice(0, 8)} was moved to another host by the auditors`);
                continue;
              }
            }
            await deposit(got);
            const net = got.reduce((t, p) => t + p.amount.toNumber(), 0);
            e.slots = e.slots.filter((y) => y !== x);
            c.periodsPaid++;
            c.earned += net;
            c.lastPaid = Date.now(); // after the last period, a grace period for someone to renew
            stats.periodsPaid++;
            stats.earned += net;
            stats.endowClaimed++;
            await save();
            o.log(`claimed period ${x.period} of piece ${c.sha256.slice(0, 8)} from its endowment: ${net} ${o.unit}`);
          }
        }
      }
    } finally {
      claiming = false;
    }
  }

  /** Claim endowment payments that are due; delete pieces nobody paid for within a period plus the grace time. */
  async function tick() {
    void lookAgain();
    await claimDue();
    await dropMoved();
    for (const c of [...contracts.values()]) {
      // (A payment that is due and could not be claimed yet is ours: it goes with the piece, so the piece stays, a week at most.)
      const late = Object.values(c.endowments ?? {}).some((e) => e.slots.some((x) => x.locktime < Date.now() / 1000 && x.locktime > Date.now() / 1000 - 7 * 86_400));
      if (!late && Date.now() - Math.max(c.lastPaid, paidUntil(c) * 1000) > o.periodSec * 1000 + graceFor(c)) {
        stats.droppedUnpaid++;
        await drop(c, 'unpaid');
      }
    }
  }

  return {
    route,
    tick,
    stats,
    listPrice,
    capacity,
    quote,
    registerBid,
    /** The key endowment payments refund to (undefined without `endowment`). */
    endowKey,
    has: (sha: string) => contracts.has(sha),
    pieces: () => [...contracts.values()].map((c) => ({ sha256: c.sha256, size: c.size, periodsPaid: c.periodsPaid, earned: c.earned })),
    /** Test and simulation hook: silently zero a fraction of a piece's bytes, as a cheating or failing host would. */
    corrupt: async (sha: string, fraction: number) => {
      const b = await load(sha);
      if (!b) return;
      b.fill(0, 0, Math.floor(b.length * fraction));
      await writeFile(join(dir, sha), b);
    },
    /** Test and simulation hook: lose everything (disk failure, host gone). */
    wipe: async () => {
      for (const c of [...contracts.values()]) await drop(c, 'wiped');
    },
  };
}
