import type { IncomingMessage } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readBody, readBytes, type Send } from '../lib/channel-receiver.ts';
import { CHUNK, merkleRoot, prove, type ChunkProof } from '../lib/merkle.ts';
import { periodPrice } from '../lib/backup-math.ts';
import { curvePrice, type SupplyCurve } from '../lib/market.ts';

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
  /** Unpaid this long past a period, a piece is deleted. Default: one period. */
  graceSec?: number;
  /** Largest piece accepted. */
  maxBytes?: number;
  /** Take a channel payment (the host's channel receiver). Returns an error, or undefined if paid. */
  pay: (header: string, path: string, item: string, price: number) => Promise<string | undefined>;
  log: (msg: string) => void;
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
}

export interface StorageStats {
  pieces: number;
  bytes: number;
  periodsPaid: number;
  earned: number;
  challengesAnswered: number;
  droppedUnpaid: number;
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
  const stateFile = join(o.dir, 'contracts.json');
  const contracts = new Map<string, Contract>(
    (await readFile(stateFile, 'utf8').then((t) => JSON.parse(t) as Contract[], () => [])).map((c) => [c.sha256, c]),
  );
  const stats: StorageStats = { pieces: contracts.size, bytes: 0, periodsPaid: 0, earned: 0, challengesAnswered: 0, droppedUnpaid: 0 };
  const grace = (o.graceSec ?? o.periodSec) * 1000;
  const maxBytes = o.maxBytes ?? 512 * 1024 * 1024;
  const save = () => writeFile(stateFile, JSON.stringify([...contracts.values()]));
  const capacity = o.capacityBytes ?? 16 * maxBytes;
  const curve: SupplyCurve = { floor: o.pricePerGBMonth, ceiling: Math.max(o.pricePerGBMonth, o.ceilingPerGBMonth ?? o.pricePerGBMonth) };
  /** List price now, or as it would be with `extra` more bytes stored (what a new piece pays). Rounded to 0.1. */
  const listPrice = (extra = 0) => Math.round(curvePrice(curve, (stats.bytes + extra) / capacity) * 10) / 10;
  /** Quotes this host has made (by bid event id): honoured for one piece each until they expire. */
  const bids = new Map<string, { price: number; maxBytes: number; validUntil: number }>();
  const refresh = () => {
    stats.pieces = contracts.size;
    stats.bytes = [...contracts.values()].reduce((t, c) => t + c.size, 0);
  };
  refresh();
  const load = (sha: string) => readFile(join(dir, sha)).then((b) => new Uint8Array(b), () => undefined);
  const json = { 'Content-Type': 'application/json' };

  async function drop(c: Contract, why: string) {
    contracts.delete(c.sha256);
    await rm(join(dir, c.sha256), { force: true });
    refresh();
    await save();
    o.log(`deleted piece ${c.sha256.slice(0, 8)} (${why}) after ${c.periodsPaid} paid periods`);
  }

  async function route(req: IncomingMessage, path: string, send: Send): Promise<boolean> {
    if (path === '/storage/info' && req.method === 'GET') {
      send(200, JSON.stringify({ pricePerGBMonth: listPrice(), floor: curve.floor, ceiling: curve.ceiling, utilisation: stats.bytes / capacity, capacityBytes: capacity, unit: o.unit, mint: o.mintUrl, periodSec: o.periodSec, graceSec: grace / 1000, maxBytes, chunkSize: CHUNK, minimumPerPeriod: 1, channels: '/channel/info' }), json);
      return true;
    }
    const m = /^\/storage\/([0-9a-f]{64})(\/challenge|\/pay|\/status)?$/.exec(path);
    if (!m) return false;
    const sha = m[1]!;
    const c = contracts.get(sha);

    if (!m[2] && req.method === 'PUT') {
      let body: Buffer;
      try {
        body = await readBytes(req, maxBytes);
      } catch {
        send(413, `piece larger than ${maxBytes} bytes`);
        return true;
      }
      const bytes = new Uint8Array(body);
      if (createHash('sha256').update(bytes).digest('hex') !== sha) {
        send(400, 'bytes do not match the sha256 in the path');
        return true;
      }
      if (!c) {
        if (stats.bytes + bytes.length > capacity) {
          send(507, 'storage full');
          return true;
        }
        // The price is agreed now and holds for the contract: a quote this
        // host made for this upload, or its list price as it will be with the piece.
        const bidId = String(req.headers['x-ppk-bid'] ?? '');
        let perGBMonth = listPrice(bytes.length);
        if (bidId) {
          const b = bids.get(bidId);
          if (!b || b.validUntil < Date.now() / 1000 || bytes.length > b.maxBytes) {
            send(409, 'unknown, used or expired bid');
            return true;
          }
          bids.delete(bidId);
          perGBMonth = b.price;
        }
        await writeFile(join(dir, sha), bytes);
        const now = Date.now();
        contracts.set(sha, { sha256: sha, size: bytes.length, root: merkleRoot(bytes), price: periodPrice(bytes.length, perGBMonth, o.periodSec), perGBMonth, created: now, lastPaid: now, periodsPaid: 0, earned: 0, challenges: 0 });
        refresh();
        await save();
        o.log(`storing piece ${sha.slice(0, 8)} (${(bytes.length / 1024).toFixed(0)} KiB) at ${contracts.get(sha)!.price} ${o.unit} per ${o.periodSec} s period, paid after each check`);
      }
      const k = contracts.get(sha)!;
      send(200, JSON.stringify({ sha256: sha, size: k.size, root: k.root, chunkSize: CHUNK, price: k.price, pricePerGBMonth: k.perGBMonth, periodSec: o.periodSec }), json);
      return true;
    }
    if (!c) {
      send(404, 'not storing this piece');
      return true;
    }
    const bytes = m[2] === '/status' || m[2] === '/pay' ? undefined : await load(sha);
    if ((!m[2] || m[2] === '/challenge') && !bytes) {
      // The file is gone (disk failure, someone deleted it): say so honestly,
      // and stop charging for it.
      contracts.delete(sha);
      await save();
      o.log(`piece ${sha.slice(0, 8)} is missing from disk; told its owner`);
      send(404, 'lost this piece');
      return true;
    }
    if (!m[2] && req.method === 'GET') {
      // Retrieval is part of the contract: the owner (or anyone restoring) gets it back.
      send(200, bytes!, { 'Content-Type': 'application/octet-stream' });
      return true;
    }
    if (m[2] === '/status' && req.method === 'GET') {
      send(200, JSON.stringify({ size: c.size, root: c.root, price: c.price, periodsPaid: c.periodsPaid, lastPaid: c.lastPaid, challenges: c.challenges }), json);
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
      const proofs: ChunkProof[] = prove(bytes!, indices.filter((i) => Number.isInteger(i) && i >= 0));
      send(200, JSON.stringify({ proofs }), json);
      return true;
    }
    if (m[2] === '/pay' && req.method === 'GET') {
      const header = req.headers['x-ppk-channel'];
      if (typeof header !== 'string') {
        send(402, `payment required: ${c.price} ${o.unit} per period`, { 'X-PPK-Channels': '/channel/info', 'X-PPK-Price': `${c.price} ${o.unit}` });
        return true;
      }
      const err = await o.pay(header, path, `${sha}/${c.periodsPaid + 1}`, c.price);
      if (err) {
        send(400, err);
        return true;
      }
      if (header !== c.lastHeader) {
        // (An exact retry of the last payment is acknowledged again, not counted twice.)
        c.lastHeader = header;
        c.periodsPaid++;
        c.earned += c.price;
        c.lastPaid = Date.now();
        stats.periodsPaid++;
        stats.earned += c.price;
        await save();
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
    if (pieceBytes > maxBytes || stats.bytes + pieceBytes > capacity) return undefined;
    const price = listPrice(pieceBytes);
    return maxPrice !== undefined && price > maxPrice ? undefined : price;
  }
  function registerBid(id: string, price: number, pieceBytes: number, validUntil: number) {
    for (const [k, b] of bids) if (b.validUntil < Date.now() / 1000) bids.delete(k);
    bids.set(id, { price, maxBytes: pieceBytes, validUntil });
  }

  /** Delete pieces nobody paid for within a period plus the grace time. */
  async function tick() {
    for (const c of [...contracts.values()]) {
      if (Date.now() - c.lastPaid > o.periodSec * 1000 + grace) {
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
