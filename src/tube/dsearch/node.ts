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
 *   POST /dsearch/<x>/lookup   (paid)      { terms, limit? }: entries or absence, with Merkle proofs,
 *                                          and the top documents (option a: the node reads the query)
 *   POST /dsearch/<x>/docs     (paid)      { nos }: documents with Merkle proofs
 *   GET  /dsearch/<x>/pack/<i> (paid)      a whole pack (a full copy of the index)
 *
 * (It no longer serves single shards: that was the 'bucket' mode, dropped
 * because the node could work out the words from the shards fetched.)
 *
 * Every answer can be checked by the client against the publisher's signed
 * manifest; the node cannot add, drop or change an entry or a document
 * unnoticed, only refuse.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, open, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PaymentRequest, Wallet, getTokenMetadata } from '@cashu/cashu-ts';
import { readBody } from '../../lib/channel-receiver.ts';
import { startChannelReceiver, type ChannelStats } from '../../lib/channel-receiver.ts';
import { StateDb, deterministicWallet } from '../../lib/state-db.ts';
import { InFlight, endConnections } from '../../lib/in-flight.ts';
import { ViewerWallet } from '../../lib/viewer-wallet.ts';
import { attachOhttpGateway } from '../../lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../../lib/ohttp-relay.ts';
import { ChannelPayer, ShortOfFunds } from '../../lib/channel-payer.ts';
import { pinTags } from '../../lib/ohttp.ts';
import { pubkeyOf, sign, type NostrEvent, type RelayPool } from '../nostr.ts';
import { startStorage } from '../storage.ts';
import {
  IndexView, KIND_SEARCH_NODE, candidates, decodeEntry, docsNeeded, entryTerm, manifestBytes, parseIndexEvent, pathOf, sha256Hex, shardOf, slotEntry, splitRecords, treeLevels,
  type DocRecord, type Entry, type Manifest, type ShardRef, decodeDoc,
} from './index.ts';

/** A proof that record `index` of a shard is `rec` (base64). */
export interface RecordProof {
  index: number;
  rec: string;
  path: string[];
}
/** A term's entry in one segment of the index, or the neighbours that show it has none there. */
export interface TermAnswer {
  term: string;
  /** Which segment (the manifest's order). */
  seg: number;
  shard: number;
  found?: RecordProof;
  before?: RecordProof;
  after?: RecordProof;
  /** This node does not hold that shard. */
  missing?: true;
}
export interface DocAnswer {
  /** The document's slot. */
  no: number;
  proof: RecordProof;
}

/** Ways a node can lie, for tests: the client must catch each one. */
export type Misbehaviour =
  | { kind: 'drop-creator'; pubkey: string } // leaves a creator's videos out of every entry
  | { kind: 'deny-term'; term: string } // says a term is in no video
  | { kind: 'invent-doc'; event: NostrEvent } // adds a video of its own to the results
  | { kind: 'reorder' } // returns the documents in another order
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
  /** Per lookup ('query'), per document request, per pack (a full copy). */
  prices: { lookup: number; docs: number; pack: number };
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
  /** TEST ONLY: everything the node's handler received (path, headers, body), to check what it learns. */
  inspect?: (r: { method: string; path: string; headers: IncomingMessage['headers']; body: string; address?: string }) => void;
  log?: (m: string) => void;
}

export interface SearchNodeStats extends ChannelStats {
  lookups: number;
  docRequests: number;
  packs: number;
  /** Ecash taken for answers (after the mint's fee). */
  earned: number;
  unpaid: number;
  refused: number;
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

export async function startSearchNode(o: SearchNodeOptions) {
  const log = o.log ?? (() => {});
  /** Requests and the timer's pass in flight: close() waits for them before the db closes (lib/in-flight.ts). */
  const work = new InFlight((m) => log(`${o.name}: ${m}`));
  const unit = o.unit ?? 'sat';
  await mkdir(o.dir, { recursive: true });
  const stats: SearchNodeStats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0, lookups: 0, docRequests: 0, packs: 0, earned: 0, unpaid: 0, refused: 0, relayEarned: 0 };

  // Ecash taken for answers, and the storage channels' earnings, both land here.
  const purse = await ViewerWallet.open(o.mintUrl, { unit });
  const db = new StateDb(join(o.dir, 'state.db'), { groupCommitMs: 2 });
  const dw = deterministicWallet(db);
  const collector = new Wallet(o.mintUrl, { unit, ...dw.options });
  await collector.loadMint();
  const receiver = startChannelReceiver({
    db, wallet: collector, mintUrl: o.mintUrl, unit, privkey: o.channelSk, stats, items: 'storage periods', maxLifetime: 86_400,
    log: (m) => log(`${o.name}: ${m}`),
    collect: async (proofs, privkey) => {
      stats.mintRedemptions++;
      const got = await collector.receive(proofs as never, { privkey });
      await purse.add(got);
      dw.markSaved();
      return sum(got);
    },
  });
  const storage = await startStorage({
    ...o.storage, dir: join(o.dir, 'storage'), unit, mintUrl: o.mintUrl,
    pay: async (h, p, item, price) => (await receiver.pay(h, p, item, price)).error, log: (m) => log(`${o.name}: ${m}`),
  });
  const pieceFile = (sha: string) => join(o.dir, 'storage', 'pieces', sha);

  const served = new Map<string, Served>();
  const servedFile = join(o.dir, 'served.json');
  for (const s of await readFile(servedFile, 'utf8').then((t) => JSON.parse(t) as Served[], () => [])) served.set(s.manifestSha, s);
  const held = (m: Manifest) => new Set(storage.pieces().map((p) => p.sha256).filter((sha) => m.packs.some((p) => p[0] === sha)));
  const views = new Map<string, IndexView>();
  const viewOf = (s: Served) => {
    let v = views.get(s.manifestSha);
    if (!v) views.set(s.manifestSha, (v = new IndexView(s.manifest)));
    return v;
  };

  /** Shards read from packs, with their records and tree (a few recent ones kept). */
  const cache = new Map<string, { recs: Uint8Array[]; levels: Uint8Array[][]; terms?: string[] }>();
  async function shardBytes(m: Manifest, ref: ShardRef): Promise<Uint8Array | undefined> {
    const pack = m.packs[ref[4]];
    if (!pack || !storage.pieces().some((p) => p.sha256 === pack[0])) return undefined;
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
      c = { recs, levels: treeLevels(recs), terms: kind === 't' ? recs.map(entryTerm) : undefined };
      cache.set(key, c);
      if (cache.size > 256) cache.delete(cache.keys().next().value!);
    }
    return c;
  }
  const proofOf = (c: { recs: Uint8Array[]; levels: Uint8Array[][] }, i: number, rec?: Uint8Array): RecordProof => ({ index: i, rec: b64(rec ?? c.recs[i]!), path: pathOf(c.levels, i) });

  /** A term in every segment: the answers, and its entry over slots. */
  async function lookup(s: Served, term: string): Promise<{ answers: TermAnswer[]; entry: Entry | null }> {
    const parts = await Promise.all(s.manifest.segments.map((_, k) => lookupIn(s, term, k)));
    return { answers: parts.map((p) => p.answer), entry: slotEntry(term, viewOf(s), parts.map((p, k) => ({ k, entry: p.entry }))) };
  }
  async function lookupIn(s: Served, term: string, k: number): Promise<{ answer: TermAnswer; entry: Entry | null }> {
    const m = s.manifest;
    const n = shardOf(term, m.segments[k]!.termShards.length);
    const c = await shard(m, k, 't', n);
    if (!c) return { answer: { term, seg: k, shard: n, missing: true }, entry: null };
    const terms = c.terms!;
    let lo = 0;
    let hi = terms.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (terms[mid]! < term) lo = mid + 1;
      else hi = mid;
    }
    const bad = o.misbehave;
    if (lo < terms.length && terms[lo] === term && !(bad?.kind === 'deny-term' && bad.term === term)) {
      let rec = c.recs[lo]!;
      let entry = decodeEntry(rec);
      if (bad?.kind === 'drop-creator') {
        // Lie: rewrite the entry without that creator's videos (its hash no longer matches).
        const lo = viewOf(s).lo(k);
        const keep = await Promise.all(entry.docs.map(async (d) => (await docOf(s, lo + d))?.e.pubkey !== bad.pubkey));
        entry = { term, docs: entry.docs.filter((_, i) => keep[i]), bits: entry.bits.filter((_, i) => keep[i]) };
        rec = reencode(entry);
      }
      return { answer: { term, seg: k, shard: n, found: proofOf(c, lo, rec) }, entry };
    }
    // Absent: the neighbours around where it would be (a lying node shows the ones around the real entry).
    const i = lo < terms.length && terms[lo] === term ? lo + 1 : lo;
    const before = lo > 0 ? proofOf(c, lo - 1) : undefined;
    const after = i < terms.length ? proofOf(c, i) : undefined;
    return { answer: { term, seg: k, shard: n, before, after }, entry: null };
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
  async function docProof(s: Served, no: number): Promise<DocAnswer | undefined> {
    const d = await docAt(s, no);
    return d ? { no, proof: proofOf(d.c, d.i) } : undefined;
  }

  /**
   * Take a request's payment: a token for at least `price` (plus the mint's
   * fee for taking it in), at our mint and unit, redeemed at the mint before
   * anything is answered, so a token already spent is refused.
   */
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
      if (meta.mint.replace(/\/+$/, '') !== o.mintUrl.replace(/\/+$/, '') || meta.unit !== unit) return (stats.refused++, [400, 'token from another mint or unit']);
      proofs = purse.wallet.decodeToken(token).proofs;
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

  async function handle(req: IncomingMessage, path: string, send: (s: number, b: string | Uint8Array, h?: Record<string, string>) => Promise<void>) {
    if (path === '/dsearch/info' && req.method === 'GET')
      return send(200, JSON.stringify({ name: o.name, pubkey: pubkeyOf(o.nostrSk), mint: o.mintUrl, unit, prices: o.prices, indexes: [...served.values()].map((s) => ({ x: s.manifestSha, packs: [...held(s.manifest)] })) }), json);
    if (path === '/dsearch/serve' && req.method === 'POST') {
      let body: { event: NostrEvent; manifest: Manifest };
      try {
        body = JSON.parse(await readBody(req, 64 << 20)) as typeof body;
      } catch {
        return send(400, 'expected {"event", "manifest"}');
      }
      const c = parseIndexEvent(body.event);
      if (!c || sha256Hex(manifestBytes(body.manifest)) !== c.manifestSha) return send(400, 'the manifest is not the one the signed index event names');
      served.set(c.manifestSha, { manifest: body.manifest, manifestSha: c.manifestSha, event: body.event });
      await writeFile(servedFile, JSON.stringify([...served.values()]));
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
    const m = /^\/dsearch\/([0-9a-f]{64})\/(manifest|lookup|docs|pack\/(\d+))$/.exec(path);
    if (!m) return send(404, 'not found');
    let s = served.get(m[1]!);
    if (!s) return send(404, 'not serving that index');
    const what = m[2]!;
    if (what === 'manifest') return send(200, manifestBytes(s.manifest), json);
    // (A stale node hands out the right manifest, then answers from its old shards.)
    if (o.misbehave?.kind === 'stale' && served.has(o.misbehave.manifestSha)) s = served.get(o.misbehave.manifestSha)!;

    if (what === 'lookup' && req.method === 'POST') {
      let body: { terms: string[]; words?: [string, boolean][]; limit?: number };
      try {
        body = JSON.parse(await readBody(req, 64 << 10)) as typeof body;
        if (!Array.isArray(body.terms) || body.terms.length > 32 || body.terms.some((t) => typeof t !== 'string' || t.length > 100)) throw new Error();
        if (body.words !== undefined && (!Array.isArray(body.words) || body.words.length > 32 || body.words.some((w) => !Array.isArray(w) || typeof w[0] !== 'string' || !body.terms.includes(w[0]) || typeof w[1] !== 'boolean'))) throw new Error();
      } catch {
        return send(400, 'expected {"terms": [up to 32 words], "words"?: [[word, tag only], …], "limit"?}');
      }
      const paid = await takePayment(req, o.prices.lookup);
      if (paid) return send(...paid);
      stats.lookups++;
      const out = await Promise.all(body.terms.map((t) => lookup(s, t).then((r) => ({ term: t, ...r }))));
      // The documents the client will need to rank: computed as the client will (it checks them).
      let docs: DocAnswer[] = [];
      if (body.words?.length) {
        const terms = body.words.map(([t, tagOnly]) => ({ t, tagOnly }));
        const entries = new Map(out.map((x) => [x.term, x.entry]));
        const cs = candidates(terms, entries);
        const limit = Math.min(100, Math.max(1, body.limit ?? 20));
        docs = (await Promise.all(docsNeeded(cs, limit, terms.length > 1).map((no) => docProof(s, no)))).filter((d): d is DocAnswer => !!d);
        if (o.misbehave?.kind === 'invent-doc') docs.unshift({ no: cs[0]?.no ?? 0, proof: { index: docs[0]?.proof.index ?? 0, rec: b64(new TextEncoder().encode(JSON.stringify({ e: o.misbehave.event, n: 'Invented' }))), path: docs[0]?.proof.path ?? [] } });
        if (o.misbehave?.kind === 'reorder') docs.reverse();
      }
      return send(200, padJson(JSON.stringify({ terms: out.flatMap((x) => x.answers), docs })), json);
    }
    if (what === 'docs' && req.method === 'POST') {
      let nos: number[];
      try {
        nos = (JSON.parse(await readBody(req, 64 << 10)) as { nos: number[] }).nos;
        if (!Array.isArray(nos) || nos.length > 200 || nos.some((n) => !Number.isSafeInteger(n))) throw new Error();
      } catch {
        return send(400, 'expected {"nos": [up to 200 document numbers]}');
      }
      const paid = await takePayment(req, o.prices.docs);
      if (paid) return send(...paid);
      stats.docRequests++;
      const docs = (await Promise.all(nos.map((n) => docProof(s, n)))).filter((d): d is DocAnswer => !!d);
      return send(200, padJson(JSON.stringify({ docs })), json);
    }
    if (m[3] && req.method === 'GET') {
      const pack = s.manifest.packs[Number(m[3])];
      if (!pack) return send(404, 'no such pack');
      const bytes = await readFile(pieceFile(pack[0])).catch(() => undefined);
      if (!bytes) return send(404, 'not holding that pack');
      const paid = await takePayment(req, o.prices.pack);
      if (paid) return send(...paid);
      stats.packs++;
      return send(200, new Uint8Array(bytes), { 'Content-Type': 'application/octet-stream' });
    }
    return send(405, 'method not allowed');
  }

  const server: Server = createServer(work.serve(async (req, res) => {
    const send = async (status: number, body: string | Uint8Array, h: Record<string, string> = {}) => {
      await db.durable();
      res.writeHead(status, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-Cashu, X-PPK-Pad, X-PPK-Channel, Content-Type', 'Access-Control-Expose-Headers': 'X-Cashu, X-PPK-Price', ...h });
      res.end(body);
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
  async function route(req: IncomingMessage, path: string, send: (s: number, b: string | Uint8Array, h?: Record<string, string>) => Promise<void>) {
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
          ['price', String(o.prices.lookup), String(o.prices.docs), String(o.prices.pack), unit],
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
    if (o.relays) await o.relays.publish(await offer()).catch(() => undefined);
  }
  let payer: ChannelPayer | undefined;
  await announce();
  const timer = setInterval(work.job('storage housekeeping', () => storage.tick()), 5_000);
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
     * purse cannot fund now (ShortOfFunds) is skipped and logged: what this
     * node owes it waits for the next batch, and the batch goes on.
     */
    settleRelays: async (offers: { url: string; event: NostrEvent }[]): Promise<{ relay: string; paid: number }[]> => {
      payer ??= await ChannelPayer.load(purse);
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
          // This node's purse cannot open that relay's channel: nothing was paid or signed. What it owes
          // that relay waits for the next batch; the other relays are paid now.
          if (!(e instanceof ShortOfFunds)) throw e;
          log(`${o.name}: could not pay relay ${relayUrl} now: ${e.message}; ${amount} sat kept for the next batch`);
          continue;
        }
        if (!res.ok) {
          log(`${o.name}: could not pay relay ${relayUrl}: ${res.status} ${await res.text()}`);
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
      db.close();
      await endConnections(server, listening);
    },
  };
}

/** The smallest size a lookup or document answer is padded to. */
export const ANSWER_FLOOR = 16 * 1024;
/**
 * A JSON answer padded with trailing spaces (still valid JSON) to a power of
 * two of at least ANSWER_FLOOR: the relay learns only which size class.
 */
export function padJson(text: string): string {
  let to = ANSWER_FLOOR;
  while (to < text.length) to *= 2;
  return text + ' '.repeat(to - text.length);
}

function reencode(e: Entry): Uint8Array {
  // Same format as IndexBuilder: varint term length, term, varint count, (varint delta, bits)*.
  const out: number[] = [];
  const v = (n: number) => {
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
  };
  const t = new TextEncoder().encode(e.term);
  v(t.length);
  out.push(...t);
  v(e.docs.length);
  let last = 0;
  e.docs.forEach((d, i) => {
    v(d - last);
    out.push(e.bits[i]!);
    last = d;
  });
  return new Uint8Array(out);
}
