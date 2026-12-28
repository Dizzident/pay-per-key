/**
 * A search node (docs/DISTRIBUTED_SEARCH.md): a storage host (src/tube/storage.ts)
 * that also answers from the index packs it is paid to keep.
 *
 * The index's funder (a site, a feed) uploads packs to it as storage pieces
 * and pays for them each period after a chunk check, by channel signature,
 * exactly as a backup is paid. The node then serves, for a fresh ecash token
 * per request (NUT-24 style: `X-Cashu`, 402 with a NUT-18 request when
 * missing), redeemed at the mint before it answers:
 *
 *   GET  /dsearch/info                     what it serves, its prices (free)
 *   POST /dsearch/serve                    { event, manifest }: start serving an index (its funder)
 *   GET  /dsearch/<x>/manifest             the manifest (free; the same for everyone)
 *   POST /dsearch/<x>/lookup   (paid)      { terms, words, limit?, loose? }: one answer of exactly the
 *                                          index's answer size: each word's header (or absence)
 *                                          in every segment, then the pieces and documents that
 *                                          decide the top results, with Merkle proofs
 *                                          (src/tube/dsearch/answer.ts; the node reads the words)
 *   GET  /dsearch/<x>/pack/<i> (paid)      a whole pack (a full copy of the index)
 *
 * (It no longer serves single shards: that was the 'bucket' mode, dropped
 * because the node could work out the words from the shards fetched. Nor
 * documents on their own: every 'query' search is one request and one
 * answer of one size.)
 *
 * Every answer can be checked by the client against the publisher's signed
 * manifest; the node cannot add, drop or change an entry or a document
 * unnoticed, only refuse.
 */
import { noEndSlashes } from '../../lib/end-slashes.ts';
import { newKeysets, tokenProofs, onceMintAnswers } from '../../lib/keysets.ts';
import { said } from '../../lib/read-limit.ts';
import { readRecord } from '../../lib/file-store.ts';
import { writeWhole } from '../../lib/write-whole.ts';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, open, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PaymentRequest, Wallet, getTokenMetadata, type Proof } from '@cashu/cashu-ts';
import { readBody } from '../../lib/channel-receiver.ts';
import { FromDisk, endWith } from '../../lib/from-disk.ts';
import { startChannelReceiver, type ChannelStats } from '../../lib/channel-receiver.ts';
import { StateDb, deterministicWallet } from '../../lib/state-db.ts';
import { InFlight, endConnections } from '../../lib/in-flight.ts';
import { ViewerWallet } from '../../lib/viewer-wallet.ts';
import { attachOhttpGateway } from '../../lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../../lib/ohttp-relay.ts';
import { ChannelRefused, ChannelPayer } from '../../lib/channel-payer.ts';
import { fileWalletAt } from '../../lib/file-store.ts';
import { pinTags } from '../../lib/ohttp.ts';
import { tagValue, pubkeyOf, sign, type NostrEvent, type RelayPool, publishWorked } from '../nostr.ts';
import { startStorage } from '../storage.ts';
import {
  IndexView, KIND_SEARCH_NODE, MAX_TERM, compareKeys, decodeHeader, decodePiece, manifestBytes, parseIndexEvent, pathOf, recordKey, sha256Hex, shardOf, splitRecords, treeLevels,
  type DocRecord, type Manifest, type QueryTerm, type RecordKey, type ShardRef, decodeDoc,
} from './index.ts';
import { LOOKUP_BYTES, MAX_RESULTS, MAX_WORDS, fillAnswer, type AnswerSource, type RecordProof, type TermAnswer } from './answer.ts';

/** A proof that record `index` of a shard is `rec` (base64). */
export type { DocAnswer, LookupAnswer, PieceAnswer, RecordProof, TermAnswer } from './answer.ts';

/** Ways a node can lie, for tests: the client must catch each one. */
export type Misbehaviour =
  | { kind: 'drop-creator'; pubkey: string } // leaves a creator's videos out of every entry
  | { kind: 'deny-term'; term: string } // says a term is in no video
  | { kind: 'invent-doc'; event: NostrEvent } // adds a video of its own to the results
  | { kind: 'reorder' } // returns the documents in another order
  | { kind: 'withhold' } // sends the words' headers and nothing else, though it has room
  | { kind: 'foreign-piece' } // sends, as a word's piece, another word's record (with its valid proof)
  | { kind: 'stale'; manifestSha: string }; // answers from an older index

export interface SearchNodeOptions {
  name: string;
  dir: string;
  port?: number;
  host?: string;
  nostrSk: string;
  /** secp256k1 key storage channels to this node are locked to. */
  channelSk: string;
  mintUrl: string;
  unit?: string;
  /** Per lookup ('query'), per pack (a full copy). */
  prices: { lookup: number; pack: number };
  storage: { pricePerGBMonth: number; periodSec: number; graceSec?: number; capacityBytes?: number; maxBytes?: number };
  /** Serve an OHTTP gateway (default true). */
  ohttp?: boolean;
  /**
   * Also run an OHTTP relay, named in the offer, on this node's own address
   * (and connecting to gateways from it), for other nodes' searches.
   */
  relay?: { port?: number };
  /**
   * The part of each paid request's price this node pays the relay that
   * brought it (default 0.2), owed per relay and paid in batches by channel
   * (settleRelays). The searcher pays the node only; nothing of theirs goes
   * to the relay.
   */
  relayShare?: number;
  /** Other keys this operator runs nodes or relays under (`["family", …]` in the offer): clients never pair them. */
  family?: string[];
  /** TEST ONLY: what the node's relay handled (as startOhttpRelay's inspect). */
  relayInspect?: (e: { gateway: string; request: Uint8Array; remoteAddress?: string; arrived: number }) => void;
  relays?: RelayPool;
  misbehave?: Misbehaviour;
  /**
   * Every 'query' answer leaves no sooner than this many milliseconds after
   * it was paid for (default DEFAULT_ANSWER_MS): the relay, which knows the
   * searcher's address, sees when the answer leaves, and a node takes longer
   * to fill an answer for very common words. From the payment, not the
   * request's arrival, so a slow mint does not use the time up. A refused
   * payment of a lookup as a client sends it (well-formed, LOOKUP_BYTES,
   * with a token) is held as long, from when it was refused (after the
   * mint, if it was asked); what no client sends is refused at once.
   */
  answerMs?: number;
  /**
   * The most paid lookups held at once (each holds an answer of the index's
   * answer size; default DEFAULT_MAX_HELD). Past it, a lookup is refused at
   * once (503, small), its token not redeemed: the client takes it back.
   * Refusals are not counted: they hold no answer while they wait.
   */
  maxHeld?: number;
  /** TEST ONLY: called when a lookup's payment has been taken (its hold starts then), to time what follows. */
  paid?: () => void;
  /** TEST ONLY: everything the node's handler received (path, headers, body), to check what it learns. */
  inspect?: (r: { method: string; path: string; headers: IncomingMessage['headers']; body: string; address?: string }) => void;
  log?: (m: string) => void;
}

export interface SearchNodeStats extends ChannelStats {
  lookups: number;
  packs: number;
  /** Ecash taken for answers (after the mint's fee). */
  earned: number;
  unpaid: number;
  refused: number;
  /** Lookups refused because maxHeld paid ones were held already. */
  busy: number;
  /** Paid to this node for relaying (by the nodes it relayed to). */
  relayEarned: number;
}

interface Served {
  manifest: Manifest;
  manifestSha: string;
  event: NostrEvent;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const sum = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/** Most indexes a node serves at once (by signer and name), and versions of each: a client may still hold the manifest of the one before. */
const MAX_SERVED = 32;
const VERSIONS = 3;
/** The largest index taken in: the manifest of one of a million videos is 2.7 MB. */
const MAX_MANIFEST = 16 << 20;

export async function startSearchNode(o: SearchNodeOptions) {
  const log = o.log ?? (() => {});
  /** Requests and the timer's pass in flight: close() waits for them before the db closes (lib/in-flight.ts). */
  const work = new InFlight((m) => log(`${o.name}: ${m}`));
  const unit = o.unit ?? 'sat';
  await mkdir(o.dir, { recursive: true });
  const stats: SearchNodeStats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0, lookups: 0, packs: 0, earned: 0, unpaid: 0, refused: 0, busy: 0, relayEarned: 0 };
  /** Lookups being answered or held now (maxHeld). */
  let holding = 0;

  // Ecash taken for answers, and the storage channels' earnings, both land here.
  const purseStore = await fileWalletAt(join(o.dir, 'wallet.json'), o.mintUrl);
  const purse = await onceMintAnswers(() => ViewerWallet.open(o.mintUrl, { unit, store: purseStore }), (m) => log(`${o.name}: ${m}`));
  const db = new StateDb(join(o.dir, 'state.db'), { groupCommitMs: 2 });
  const dw = deterministicWallet(db);
  const collector = new Wallet(o.mintUrl, { unit, ...dw.options });
  await onceMintAnswers(() => collector.loadMint(), (m) => log(`${o.name}: ${m}`));
  /** Into the purse. While that holds it in memory only (the disk is full), the mint is asked for it again. */
  const intoPurse = async (got: Proof[]) => {
    await purse.add(got);
    if (purse.allStored) dw.markSaved();
    else dw.notSaved();
  };
  let collecting: Promise<unknown> = Promise.resolve();
  /** One use of the collector at a time. */
  const collect = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = collecting.then(fn);
    collecting = p.catch(() => undefined);
    return p;
  };
  /** Earnings whose answer from the mint was lost, or that a crash kept from being saved. */
  const askAgain = (first = false) =>
    collect(async () => {
      const found = await (first ? dw.recover(collector, new Set()) : dw.askAgain(collector, new Set()));
      if (!found.length) return;
      await intoPurse(found);
      log(`${o.name}: recovered ${sum(found)} ${unit} of earnings whose answer from the mint was lost`);
    }).catch(() => undefined);
  await askAgain(true);
  const receiver = startChannelReceiver({
    db, wallet: collector, mintUrl: o.mintUrl, unit, privkey: o.channelSk, stats, items: 'storage periods', maxLifetime: 86_400,
    log: (m) => log(`${o.name}: ${m}`),
    collect: (proofs, privkey) =>
      collect(async () => {
        stats.mintRedemptions++;
        const at = dw.counters();
        const got = await collector.receive(proofs as never, { privkey }).catch(async (e) => {
          const found = await dw.afterFailure(collector, at, e);
          if (!found.length) throw e;
          return found;
        });
        await intoPurse(got);
        return sum(got);
      }),
  });
  const storage = await startStorage({
    ...o.storage, dir: join(o.dir, 'storage'), unit, mintUrl: o.mintUrl,
    pubkey: pubkeyOf(o.nostrSk), pay: (h, p, item, price) => receiver.pay(h, p, item, price), log: (m) => log(`${o.name}: ${m}`),
  });
  const pieceFile = (sha: string) => {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('not a piece');
    return join(o.dir, 'storage', 'pieces', sha);
  };

  const served = new Map<string, Served>();
  const servedFile = join(o.dir, 'served.json');
  for (const s of (await readRecord<Served[]>(servedFile)) ?? []) served.set(s.manifestSha, s);
  const nameOf = (s: { event: NostrEvent }) => `${s.event.pubkey}:${tagValue(s.event, 'd') ?? ''}`;
  /** The newest versions of this index, and of no other. (A version is made of the pieces of the one before: they stay while any names them.) */
  const trim = (name: string) => {
    const all = [...served.values()].filter((s) => nameOf(s) === name).sort((a, b) => b.event.created_at - a.event.created_at);
    for (const s of all.slice(VERSIONS)) served.delete(s.manifestSha), views.delete(s.manifestSha);
  };
  /** Which packs an index names. (Worked out once: it may name very many, and as many pieces may be stored here.) */
  const named = new WeakMap<Manifest, Set<string>>();
  const packsOf = (m: Manifest) => {
    let of = named.get(m);
    if (!of) named.set(m, (of = new Set(m.packs.map((p) => p[0]))));
    return of;
  };
  const held = (m: Manifest) => {
    const of = packsOf(m);
    return new Set(storage.pieces().map((p) => p.sha256).filter((sha) => of.has(sha)));
  };
  /** Until when no more manifests are looked at: each may be large, and anyone can send one. */
  let serveNext = 0;
  const views = new Map<string, IndexView>();
  const viewOf = (s: Served) => {
    let v = views.get(s.manifestSha);
    if (!v) views.set(s.manifestSha, (v = new IndexView(s.manifest)));
    return v;
  };

  /** Shards read from packs, with their records and tree (a few recent ones kept). */
  const cache = new Map<string, { recs: Uint8Array[]; levels: Uint8Array[][]; keys?: RecordKey[] }>();
  async function shardBytes(m: Manifest, ref: ShardRef): Promise<Uint8Array | undefined> {
    const pack = m.packs[ref[4]];
    if (!pack || !storage.has(pack[0])) return undefined;
    const fh = await open(pieceFile(pack[0]), 'r').catch(() => undefined);
    if (!fh) return undefined;
    try {
      const b = new Uint8Array(ref[3]);
      await fh.read(b, 0, ref[3], ref[5]);
      return b;
    } finally {
      await fh.close();
    }
  }
  async function shard(m: Manifest, k: number, kind: 't' | 'd', n: number) {
    const seg = m.segments[k];
    const ref = seg && (kind === 't' ? seg.termShards : seg.docShards)[n];
    if (!ref) return undefined;
    const key = `${ref[0]}`;
    let c = cache.get(key);
    if (!c) {
      const bytes = await shardBytes(m, ref);
      if (!bytes) return undefined;
      const recs = splitRecords(bytes);
      c = { recs, levels: treeLevels(recs), keys: kind === 't' ? recs.map(recordKey) : undefined };
      cache.set(key, c);
      if (cache.size > 256) cache.delete(cache.keys().next().value!);
    }
    return c;
  }
  const proofOf = (c: { recs: Uint8Array[]; levels: Uint8Array[][] }, i: number, rec?: Uint8Array): RecordProof => ({ index: i, rec: b64(rec ?? c.recs[i]!), path: pathOf(c.levels, i) });

  /** A term's header in segment k, with its proof, and where it is (its pieces follow it); or the proof that it is absent there. */
  async function lookupIn(s: Served, term: string, k: number) {
    const m = s.manifest;
    const n = shardOf(term, m.segments[k]!.termShards.length);
    const c = await shard(m, k, 't', n);
    if (!c) return { answer: { term, seg: k, shard: n, missing: true } as TermAnswer, header: null };
    const keys = c.keys!;
    const key = { term, part: 0 };
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareKeys(keys[mid]!, key) < 0) lo = mid + 1;
      else hi = mid;
    }
    const bad = o.misbehave;
    const found = lo < keys.length && keys[lo]!.term === term;
    if (found && !(bad?.kind === 'deny-term' && bad.term === term)) {
      let rec = c.recs[lo]!;
      let header = decodeHeader(rec);
      if (bad?.kind === 'drop-creator' && header.inline) {
        // Lie: rewrite the entry without that creator's videos (its hash no longer matches).
        const base = viewOf(s).lo(k);
        const keep = await Promise.all(header.inline.docs.map(async (d) => (await docOf(s, base + d))?.e.pubkey !== bad.pubkey));
        const docs = header.inline.docs.filter((_, i) => keep[i]);
        const bits = header.inline.bits.filter((_, i) => keep[i]);
        header = { term, count: docs.length, inline: { docs, bits } };
        rec = reencode(term, docs, bits);
      }
      return { answer: { term, seg: k, shard: n, found: proofOf(c, lo, rec) } as TermAnswer, header, c, at: lo };
    }
    // Absent: the neighbours around where it would be (a lying node shows the ones around the real entry).
    const i = found ? lo + 1 : lo;
    const before = lo > 0 ? proofOf(c, lo - 1) : undefined;
    const after = i < keys.length ? proofOf(c, i) : undefined;
    return { answer: { term, seg: k, shard: n, before, after } as TermAnswer, header: null };
  }

  /**
   * A 'query' answer (src/tube/dsearch/answer.ts): every word's header (or
   * absence) in every segment, then, while there is room, whatever proves
   * the next result, as the client will evaluate it. Exactly the index's
   * answer size.
   */
  async function answerQuery(s: Served, words: QueryTerm[], limit: number, loose: boolean): Promise<string> {
    const view = viewOf(s);
    const bad = o.misbehave;
    const found = new Map<string, Awaited<ReturnType<typeof lookupIn>>>();
    const src: AnswerSource = {
      header: async (t, k) => {
        const f = await lookupIn(s, t, k);
        found.set(`${k} ${t}`, f);
        return f;
      },
      piece: async (t, k, part) => {
        const f = found.get(`${k} ${t}`)!;
        const at = f.at! + part;
        // (Lie: the record after the word's pieces, or before its header: another word's.)
        const after = f.at! + 1 + f.header!.pieces!.length;
        const other = after < f.c!.recs.length ? after : f.at! - 1;
        return { answer: { term: t, seg: k, proof: proofOf(f.c!, bad?.kind === 'foreign-piece' && other >= 0 ? other : at) }, piece: decodePiece(f.c!.recs[at]!) };
      },
      doc: async (slot) => {
        const d = await docAt(s, slot);
        return d && { answer: { no: slot, proof: proofOf(d.c, d.i) }, doc: decodeDoc(d.c.recs[d.i]!) };
      },
    };
    const { out } = await fillAnswer(view, words, limit, src, { loose, withhold: bad?.kind === 'withhold' });
    if (bad?.kind === 'invent-doc' && out.docs[0])
      out.docs.unshift({ no: out.docs[0].no, proof: { index: out.docs[0].proof.index, rec: b64(new TextEncoder().encode(JSON.stringify({ e: bad.event, n: 'Invented' }))), path: out.docs[0].proof.path } });
    if (bad?.kind === 'reorder') out.docs.reverse();
    return pad(JSON.stringify(out), s.manifest.answer);
  }
  /** The shard holding the live copy of document `no` (a slot), and its index there. */
  async function docAt(s: Served, no: number) {
    const at = viewOf(s).locate(no);
    if (!at) return undefined;
    const dps = s.manifest.docsPerShard;
    const c = await shard(s.manifest, at.k, 'd', Math.floor(at.pos / dps));
    const i = at.pos % dps;
    return c && i < c.recs.length ? { c, i } : undefined;
  }
  async function docOf(s: Served, no: number): Promise<DocRecord | undefined> {
    const d = await docAt(s, no);
    return d ? decodeDoc(d.c.recs[d.i]!) : undefined;
  }

  /**
   * Take a request's payment: a token for at least `price` (plus the mint's
   * fee for taking it in), at our mint and unit, redeemed at the mint before
   * anything is answered, so a token already spent is refused.
   */
  /** Whether a token decodes, as takePayment decodes it (the mint is asked for its keysets at most). */
  async function decodes(token: string): Promise<boolean> {
    const ok = () => {
      try {
        getTokenMetadata(token);
        purse.wallet.decodeToken(token);
        return true;
      } catch {
        return false;
      }
    };
    // (Another mint's token decodes: it is refused by takePayment, padded and held like any answer.)
    try {
      return ok() || ((await newKeysets(purse.wallet)) && ok());
    } catch {
      return false;
    }
  }

  async function takePayment(req: IncomingMessage, price: number): Promise<[number, string, Record<string, string>?] | undefined> {
    if (price <= 0) return undefined;
    const token = req.headers['x-cashu'];
    if (typeof token !== 'string' || !token) {
      stats.unpaid++;
      const pr = new PaymentRequest(undefined, undefined, price, unit, [o.mintUrl], 'search', true);
      return [402, `payment required: ${price} ${unit}`, { 'X-Cashu': pr.toEncodedCreqA(), 'X-PPK-Price': `${price} ${unit}` }];
    }
    let proofs;
    try {
      const meta = getTokenMetadata(token);
      if (noEndSlashes(meta.mint) !== noEndSlashes(o.mintUrl) || meta.unit !== unit) return (stats.refused++, [400, 'token from another mint or unit']);
      proofs = await tokenProofs(purse.wallet, token);
    } catch {
      stats.refused++;
      return [400, 'malformed token'];
    }
    const fee = purse.wallet.getFeesForProofs(proofs).toNumber();
    if (sum(proofs) - fee < price) return (stats.refused++, [400, `insufficient: ${price} ${unit} after the mint's fee of ${fee}`]);
    try {
      stats.earned += await purse.receive(token);
    } catch (e) {
      stats.refused++;
      return [400, `payment rejected: ${(e as Error).message}`];
    }
    // Paid, through a relay: that relay is owed its share.
    const via = req.headers['x-ppk-via'];
    const [addr, secret] = typeof via === 'string' ? via.split(' ') : [];
    if (addr && secret === viaSecret && share > 0) credits.set(addr, (credits.get(addr) ?? 0) + price * share);
    return undefined;
  }

  let base = '';
  let gateway: Awaited<ReturnType<typeof attachOhttpGateway>> | undefined;
  /** What the gateway adds to say which relay a request came through (so a client cannot claim it). */
  const viaSecret = randomBytes(16).toString('hex');
  /** Owed to each relay (by its address), for paid requests it brought. */
  const credits = new Map<string, number>();
  const share = Math.min(1, Math.max(0, o.relayShare ?? 0.2));
  const json = { 'Content-Type': 'application/json' };

  async function handle(req: IncomingMessage, path: string, send: (s: number, b: string | Uint8Array | FromDisk, h?: Record<string, string>) => Promise<void>) {
    if (path === '/dsearch/info' && req.method === 'GET')
      return send(200, JSON.stringify({ name: o.name, pubkey: pubkeyOf(o.nostrSk), mint: o.mintUrl, unit, prices: o.prices, indexes: [...served.values()].map((s) => ({ x: s.manifestSha, packs: [...held(s.manifest)] })) }), json);
    if (path === '/dsearch/serve' && req.method === 'POST') {
      let body: { event: NostrEvent; manifest: Manifest };
      try {
        const text = await readBody(req, MAX_MANIFEST);
        // (Read in one go: so one at a time, and most of the time is left for everyone else.)
        if (Date.now() < serveNext) return send(503, 'busy: try again in some seconds');
        const from = performance.now();
        try {
          body = JSON.parse(text) as typeof body;
        } finally {
          serveNext = Date.now() + 10 * (performance.now() - from);
        }
      } catch {
        return send(400, 'expected {"event", "manifest"}');
      }
      const c = parseIndexEvent(body.event);
      if (!c || sha256Hex(manifestBytes(body.manifest)) !== c.manifestSha) return send(400, 'the manifest is not the one the signed index event names');
      // Only an index some of whose pieces are stored here: anyone may ask, and what is served is kept in memory and announced.
      const packs = body.manifest.packs;
      if (!Array.isArray(packs) || packs.length > 100_000 || !packs.every((p) => Array.isArray(p) && /^[0-9a-f]{64}$/.test(String(p[0])) && Number.isSafeInteger(p[1]))) return send(400, 'the manifest is malformed');
      if (!held(body.manifest).size) return send(409, 'store at least one of its packs here first');
      if (!served.has(c.manifestSha)) {
        for (const [sha, x] of served) if (!held(x.manifest).size) served.delete(sha), views.delete(sha); // their pieces are gone: nobody pays for them
        const names = new Set([...served.values()].map(nameOf));
        if (!names.has(nameOf(body)) && names.size >= MAX_SERVED) return send(503, 'serving as many indexes as it can');
        try {
          new IndexView(body.manifest);
        } catch {
          return send(400, 'the manifest is malformed');
        }
      }
      served.set(c.manifestSha, { manifest: body.manifest, manifestSha: c.manifestSha, event: body.event });
      trim(nameOf(body));
      if (!served.has(c.manifestSha)) return send(409, 'newer versions of this index are served here');
      await writeWhole(servedFile, JSON.stringify([...served.values()]));
      await announce();
      return send(200, JSON.stringify({ x: c.manifestSha, packs: [...held(body.manifest)] }), json);
    }
    const fee = /^\/dsearch\/relay-fee\/(\d{1,9})\/([0-9a-f]{16})$/.exec(path);
    if (fee && req.method === 'GET') {
      // Another node paying this one for relaying, by channel.
      const header = req.headers['x-ppk-channel'];
      if (typeof header !== 'string') return send(402, 'pay by channel', { 'X-PPK-Channels': '/channel/info' });
      const amount = Number(fee[1]);
      const paid = await receiver.pay(header, path, `relay-fee/${fee[2]}`, amount);
      if (paid.error) return send(400, paid.error);
      // An exact retry is served again, not paid again (docs/CHANNELS.md, "Retries are safe").
      if (!paid.retry) stats.relayEarned += amount;
      return send(200, JSON.stringify({ paid: amount }), json);
    }
    const m = /^\/dsearch\/([0-9a-f]{64})\/(manifest|lookup|pack\/(\d+))$/.exec(path);
    if (!m) return send(404, 'not found');
    let s = served.get(m[1]!);
    if (!s) return send(404, 'not serving that index');
    const what = m[2]!;
    if (what === 'manifest') return send(200, manifestBytes(s.manifest), json);
    // (A stale node hands out the right manifest, then answers from its old shards.)
    if (o.misbehave?.kind === 'stale' && served.has(o.misbehave.manifestSha)) s = served.get(o.misbehave.manifestSha)!;

    if (what === 'lookup' && req.method === 'POST') {
      // A lookup as the client sends it (well-formed, LOOKUP_BYTES long, with a token) is answered,
      // whatever is answered (an answer, a refusal of its token, an error), at the index's one answer
      // size, no sooner than answerMs after the payment was taken or refused. (Headers differ; through
      // OHTTP they are inside the encapsulated response, padded with it, src/lib/ohttp-gateway.ts.)
      // Anything else no client sends (malformed, no token, a token that does not decode; another
      // size, if its token is refused): refused at once, small. Padded, it would protect no one, and
      // give anyone 256 KiB for a few bytes, free, held in memory (review-dec3 7, review-dec4 5).
      const size = s.manifest.answer;
      /**
       * Everything is done before the hold: an answer encoded (its encoding takes longer for some
       * scripts than others) and every write on disk. After it, only the bytes are sent. A refusal
       * (`text` a function: no words in it) is padded only when it leaves, so that refusals held do
       * not hold an answer's size each in memory.
       */
      const answerAt = async (from: number, status: number, text: string | (() => string), h?: Record<string, string>) => {
        const bytes = typeof text === 'string' ? Buffer.from(text) : undefined;
        await db.durable();
        // (Again until it is so: a timer can fire up to a millisecond early.)
        for (let wait: number; (wait = (o.answerMs ?? DEFAULT_ANSWER_MS) - (performance.now() - from)) > 0; ) await new Promise((r) => setTimeout(r, Math.ceil(wait)));
        return send(status, bytes ?? Buffer.from((text as () => string)()), h);
      };
      let raw: string;
      let body: { terms: string[]; words?: [string, boolean][]; limit?: number; loose?: boolean };
      try {
        raw = await readBody(req, 64 << 10);
        body = JSON.parse(raw) as typeof body;
        if (!Array.isArray(body.terms) || body.terms.length > MAX_WORDS || body.terms.some((t) => typeof t !== 'string' || t.length > MAX_TERM)) throw new Error();
        if (body.words !== undefined && (!Array.isArray(body.words) || body.words.length > MAX_WORDS || body.words.some((w) => !Array.isArray(w) || typeof w[0] !== 'string' || !body.terms.includes(w[0]) || typeof w[1] !== 'boolean'))) throw new Error();
        if (body.limit !== undefined && !Number.isSafeInteger(body.limit)) throw new Error();
      } catch {
        return send(400, `expected {"terms": [up to ${MAX_WORDS} words of up to ${MAX_TERM} letters], "words"?: [[word, tag only], …], "limit"?}`);
      }
      const token = req.headers['x-cashu'];
      if (o.prices.lookup > 0) {
        if (typeof token !== 'string' || !token) return send(...(await takePayment(req, o.prices.lookup))!);
        if (!(await decodes(token))) {
          stats.refused++;
          return send(400, 'malformed token');
        }
      }
      // Every paid lookup held is an answer's size in memory, until it leaves: so many at most. Only
      // those paid for are counted (refusals are not, and hold no answer), so taking a place costs a
      // payment; past it, refused before the token is redeemed.
      if (holding >= (o.maxHeld ?? DEFAULT_MAX_HELD)) {
        stats.busy++;
        return send(503, `busy: ${holding} lookups waiting; try another node`);
      }
      const paid = await takePayment(req, o.prices.lookup);
      if (paid) return Buffer.byteLength(raw) === LOOKUP_BYTES ? answerAt(performance.now(), paid[0], () => pad(paid[1].slice(0, 200), size), paid[2]) : send(...paid);
      holding++;
      try {
        // From here: the mint has been and gone, so how long it took does not use the hold up.
        const at = performance.now();
        o.paid?.();
        stats.lookups++;
        const words = body.words?.length ? body.words.map(([t, tagOnly]) => ({ t, tagOnly })) : body.terms.map((t) => ({ t, tagOnly: false }));
        let answer: string;
        try {
          answer = await answerQuery(s, words, Math.min(MAX_RESULTS, Math.max(1, body.limit ?? 20)), body.loose === true);
        } catch (e) {
          return await answerAt(at, 500, () => pad((e as Error).message.slice(0, 200), size));
        }
        return await answerAt(at, 200, answer, json);
      } finally {
        holding--;
      }
    }
    if (m[3] && req.method === 'GET') {
      const pack = s.manifest.packs[Number(m[3])];
      if (!pack) return send(404, 'no such pack');
      // (Only a piece it stores: the manifest is a stranger's, and may name any path: review 55, C1.)
      const file = storage.has(pack[0]) ? await FromDisk.open(pieceFile(pack[0])).catch(() => undefined) : undefined;
      if (!file) return send(404, 'not holding that pack');
      const paid = await takePayment(req, o.prices.pack).catch(async (e) => (await file.close(), Promise.reject(e)));
      if (paid) {
        await file.close();
        return send(...paid);
      }
      stats.packs++;
      return send(200, file, { 'Content-Type': 'application/octet-stream' });
    }
    return send(405, 'method not allowed');
  }

  const server: Server = createServer(work.serve(async (req, res) => {
    const send = async (status: number, body: string | Uint8Array | FromDisk, h: Record<string, string> = {}) => {
      await db.durable();
      await endWith(res, status, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-Cashu, X-PPK-Pad, X-PPK-Channel, Content-Type', 'Access-Control-Expose-Headers': 'X-Cashu, X-PPK-Price', ...h }, body);
    };
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'OPTIONS') return send(204, '');
      if (o.inspect) {
        // Read the body once here for the test hook, then hand it on.
        const chunks: Buffer[] = [];
        for await (const c of req as AsyncIterable<Buffer>) chunks.push(c);
        const body = Buffer.concat(chunks);
        o.inspect({ method: req.method ?? 'GET', path, headers: req.headers, body: body.toString('utf8'), address: req.socket.remoteAddress });
        const { Readable } = await import('node:stream');
        const again = Object.assign(Readable.from([body]), { headers: req.headers, method: req.method, url: req.url, socket: req.socket }) as unknown as IncomingMessage;
        return void (await route(again, path, send));
      }
      await route(req, path, send);
    } catch (e) {
      if (!res.headersSent) await send(500, (e as Error).message);
    }
  }));
  async function route(req: IncomingMessage, path: string, send: (s: number, b: string | Uint8Array | FromDisk, h?: Record<string, string>) => Promise<void>) {
    if (path.startsWith('/channel/') && (await receiver.route(req, path, send))) return;
    if (path.startsWith('/storage/') && (await storage.route(req, path, send))) return;
    if (path.startsWith('/dsearch/')) return handle(req, path, send);
    return send(404, 'not found');
  }
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  base = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  if (o.ohttp !== false) gateway = await attachOhttpGateway(server, { keyFile: join(o.dir, 'ohttp-gateway.key'), via: viaSecret });
  const host = o.host ?? '127.0.0.1';
  const relay = o.relay
    ? await startOhttpRelay({
        port: o.relay.port ?? 0, host, localAddress: host === '0.0.0.0' || host === '::' ? undefined : host,
        inspect: o.relayInspect ? (e) => o.relayInspect!(e) : undefined,
      })
    : undefined;

  /** The node's signed offer: where it is, its prices and mint, the indexes it serves, its gateway keys. */
  async function offer(): Promise<NostrEvent> {
    return sign(
      {
        kind: KIND_SEARCH_NODE,
        content: '',
        tags: [
          ['url', base],
          ['name', o.name],
          ['mint', o.mintUrl],
          ['price', String(o.prices.lookup), String(o.prices.pack), unit],
          ...[...served.keys()].map((x) => ['x', x]),
          ...(relay ? [['relay', relay.url]] : []),
          ...(o.family?.length ? [['family', ...o.family]] : []),
          ...(gateway ? pinTags(base, await gateway.pins()) : []),
        ],
      },
      o.nostrSk,
    );
  }
  async function announce() {
    if (o.relays) await publishWorked(o.relays, await offer(), o.nostrSk).catch(() => undefined);
  }
  let payer: ChannelPayer | undefined;
  await announce();
  const timer = setInterval(work.job('storage housekeeping', async () => {
    if (dw.unsure()) await askAgain(); // (each after a growing pause)
    await storage.tick();
  }), 5_000);
  timer.unref();
  log(`${o.name}: search node on ${base}`);

  return {
    url: base,
    pubkey: pubkeyOf(o.nostrSk),
    stats,
    storage,
    purse,
    offer,
    /** What this node owes each relay (by the relay's address), for paid requests it brought. */
    relayCredits: () => new Map(credits),
    /**
     * Pay each relay owed at least 1 sat, by channel from this node's purse,
     * to the node whose offer names that relay (`offers`). Meant to run in
     * batches (hourly, say), so a payment's timing says nothing of any one
     * search. Returns what was paid. A relay whose channel this node's
     * purse cannot fund now, or that has no channel for us (ChannelRefused), is skipped and logged: what this
     * node owes it waits for the next batch, and the batch goes on.
     */
    settleRelays: async (offers: { url: string; event: NostrEvent }[]): Promise<{ relay: string; paid: number }[]> => {
      payer ??= await ChannelPayer.load(purse, purseStore.beside(join(o.dir, 'channels.json')));
      const out: { relay: string; paid: number }[] = [];
      for (const [addr, owed] of credits) {
        const amount = Math.floor(owed + 1e-9);
        if (amount < 1) continue;
        const to = offers.find((x) => {
          const r = x.event.tags.find((t) => t[0] === 'relay')?.[1];
          return r && new URL(r).hostname === addr;
        });
        if (!to) continue;
        const relayUrl = to.event.tags.find((t) => t[0] === 'relay')![1]!;
        let res: Response;
        try {
          ({ res } = await payer.buy(to.url, `${to.url}/dsearch/relay-fee/${amount}/${randomBytes(8).toString('hex')}`, amount, { capacity: Math.max(64, amount * 16), lifetime: 7 * 86_400 }));
        } catch (e) {
          // This node's purse cannot open that relay's channel, or the relay has none for now: nothing was paid or signed. What it owes
          // that relay waits for the next batch; the other relays are paid now.
          if (!(e instanceof ChannelRefused)) throw e;
          log(`${o.name}: could not pay relay ${relayUrl} now: ${e.message}; ${amount} sat kept for the next batch`);
          continue;
        }
        if (!res.ok) {
          log(`${o.name}: could not pay relay ${relayUrl}: ${res.status} ${await said(res)}`);
          continue;
        }
        credits.set(addr, owed - amount);
        out.push({ relay: relayUrl, paid: amount });
      }
      return out;
    },
    tick: () => storage.tick(),
    /** Take nothing new; wait for what is in flight (requests, closes, the timer's pass); then close the db. */
    close: async () => {
      work.stop();
      clearInterval(timer);
      const listening = new Promise<void>((r) => server.close(() => r()));
      await relay?.close();
      await work.drain();
      await receiver.stop();
      await work.drain();
      await collecting;
      await purse.idle();
      db.close();
      purseStore.close();
      await endConnections(server, listening);
    },
  };
}

/**
 * The time every 'query' answer takes after it is paid for, at least
 * (SearchNodeOptions.answerMs): above what nearly every answer takes to
 * fill, measured by scripts/bench-dsearch.ts (docs/DISTRIBUTED_SEARCH.md).
 */
export const DEFAULT_ANSWER_MS = 250;

/** The most lookups a node holds at once (SearchNodeOptions.maxHeld): 64 answers of 256 KiB, 16 MiB. */
export const DEFAULT_MAX_HELD = 64;

/** A JSON answer padded with trailing spaces (still valid JSON) to exactly `to` bytes: the relay learns nothing from its size. */
export function pad(text: string, to: number): string {
  const n = Buffer.byteLength(text);
  if (n > to) throw new Error(`an answer of ${n} bytes does not fit in ${to}`);
  return text + ' '.repeat(to - n);
}

/** A header record with its entry inline (as IndexBuilder writes it): for a node that lies, in tests. */
function reencode(term: string, docs: number[], bits: number[]): Uint8Array {
  const out: number[] = [];
  const v = (n: number) => {
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
  };
  const t = new TextEncoder().encode(term);
  v(t.length);
  out.push(...t);
  v(0); // part 0: the header
  v(docs.length);
  v(0); // no pieces: inline
  let last = 0;
  docs.forEach((d, i) => {
    v(d - last);
    out.push(bits[i]!);
    last = d;
  });
  return new Uint8Array(out);
}
