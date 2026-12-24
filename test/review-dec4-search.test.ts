/**
 * Adversarial review, round 4 (review-dec4): the search fixes 02c3595..0033b4e
 * (adffa55 "dsearch: review-dec3 5, 7, 11 and the manifest's version").
 *
 * As in test/review-dec3-search.test.ts, a node is played in-process by a
 * fetch that answers as src/tube/dsearch/node.ts does, unless the real node
 * matters (then against the local test mint). Each test asserts what should
 * hold, so it fails while its finding stands. Assertions count lookups,
 * tokens, refusals and node order; simulated time where back-off matters.
 */
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import type { NostrEvent } from '../src/tube/nostr.ts';
import {
  IndexView, buildIndex, compareKeys, decodeDoc, decodeHeader, decodePiece, indexEvent, manifestBytes, parseIndexEvent, pathOf, recordKey, shardOf, splitRecords, treeLevels,
  type BuildOptions, type BuiltIndex, type Manifest,
} from '../src/tube/dsearch/index.ts';
import { fillAnswer, type AnswerSource, type RecordProof, type TermAnswer } from '../src/tube/dsearch/answer.ts';
import { DSearchClient, LOOKUP_BYTES, parseNodeOffer, type NodeOffer, type SearchWallet } from '../src/tube/dsearch/client.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet, type TakeBack } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const newSk = () => bytesToHex(generateSecretKey());
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const padEnd = (text: string, to: number) => text + ' '.repeat(to - Buffer.byteLength(text));
const BUILD = { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions;
type Index = { manifest: Manifest; manifestSha: string; segments: BuiltIndex['segments'] };

/** What a node answers from: the index's own records, proven as node.ts proves them (as in review-dec3-search). */
function memorySource(index: Index): AnswerSource & { view: IndexView } {
  const m = index.manifest;
  const view = new IndexView(m);
  const shards = new Map<string, { recs: Uint8Array[]; levels: Uint8Array[][] }>();
  const shard = (k: number, kind: 't' | 'd', n: number) => {
    const key = `${k}${kind}${n}`;
    let c = shards.get(key);
    if (!c) {
      const files = kind === 't' ? index.segments[k]!.termShards : index.segments[k]!.docShards;
      const recs = splitRecords(files[n]!);
      shards.set(key, (c = { recs, levels: treeLevels(recs) }));
    }
    return c;
  };
  const proof = (c: { recs: Uint8Array[]; levels: Uint8Array[][] }, i: number): RecordProof => ({ index: i, rec: b64(c.recs[i]!), path: pathOf(c.levels, i) });
  const at = new Map<string, { c: ReturnType<typeof shard>; i: number }>();
  return {
    view,
    header: async (t, k) => {
      const n = shardOf(t, m.segments[k]!.termShards.length);
      const c = shard(k, 't', n);
      const key = { term: t, part: 0 };
      let lo = 0;
      let hi = c.recs.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (compareKeys(recordKey(c.recs[mid]!), key) < 0) lo = mid + 1;
        else hi = mid;
      }
      if (lo < c.recs.length && recordKey(c.recs[lo]!).term === t) {
        at.set(`${k} ${t}`, { c, i: lo });
        return { answer: { term: t, seg: k, shard: n, found: proof(c, lo) } as TermAnswer, header: decodeHeader(c.recs[lo]!) };
      }
      return { answer: { term: t, seg: k, shard: n, before: lo > 0 ? proof(c, lo - 1) : undefined, after: lo < c.recs.length ? proof(c, lo) : undefined } as TermAnswer, header: null };
    },
    piece: async (t, k, part) => {
      const f = at.get(`${k} ${t}`)!;
      return { answer: { term: t, seg: k, proof: proof(f.c, f.i + part) }, piece: decodePiece(f.c.recs[f.i + part]!) };
    },
    doc: async (slot) => {
      const l = view.locate(slot);
      if (!l) return undefined;
      const c = shard(l.k, 'd', Math.floor(l.pos / m.docsPerShard));
      const i = l.pos % m.docsPerShard;
      return { answer: { no: slot, proof: proof(c, i) }, doc: decodeDoc(c.recs[i]!) };
    },
  };
}

/** A node played in-process: info page, manifest and honest 'query' answers (as review-dec3-search's fakeNode). */
function fakeNode(index: Index, url: string) {
  const x = index.manifestSha;
  const src = memorySource(index);
  const offer: NodeOffer = { url, pubkey: newSk(), name: url, mint: MINT, unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: [x], event: {} as NostrEvent };
  const node = { offer, lookups: 0, tokens: [] as string[], handle: async (_path: string, _body: string | undefined, _h: Headers): Promise<Response> => new Response() };
  node.handle = async (path, body, headers) => {
    if (path === '/dsearch/info') return Response.json({ indexes: [{ x, packs: index.manifest.packs.map((p) => p[0]) }] });
    if (path === `/dsearch/${x}/manifest`) return new Response(manifestBytes(index.manifest));
    if (path === `/dsearch/${x}/lookup`) {
      node.lookups++;
      const token = headers.get('X-Cashu');
      if (token) node.tokens.push(token);
      const req = JSON.parse(body!.trim()) as { terms: string[]; words?: [string, boolean][]; limit?: number; loose?: boolean };
      const words = req.words?.length ? req.words.map(([t, tagOnly]) => ({ t, tagOnly })) : req.terms.map((t) => ({ t, tagOnly: false }));
      const { out } = await fillAnswer(src.view, words, Math.min(100, Math.max(1, req.limit ?? 20)), src, { loose: req.loose === true });
      return new Response(padEnd(JSON.stringify(out), index.manifest.answer));
    }
    return new Response('not found', { status: 404 });
  };
  return node;
}
type FakeNode = ReturnType<typeof fakeNode>;

/**
 * The fetch the client reaches nodes with: in the app, through the OHTTP relay, which knows the
 * searcher's address and sees which gateway (node) each request goes to. `drop(url, n)` may lose the
 * n-th lookup to that node (as a relay can: the request or its answer is not passed on).
 * `firstAsked` lists, per search, the node its first lookup went to (what the relay sees).
 */
function relayFetch(nodes: FakeNode[], drop?: (url: string, lookup: number) => 'request' | 'answer' | undefined) {
  const log: string[] = [];
  const counts = new Map<string, number>();
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const n = nodes.find((x) => x.offer.url === u.origin)!;
    const isLookup = u.pathname.endsWith('/lookup');
    if (isLookup) {
      log.push(n.offer.url);
      const k = (counts.get(n.offer.url) ?? 0) + 1;
      counts.set(n.offer.url, k);
      const d = drop?.(n.offer.url, k);
      if (d === 'request') throw new TypeError('fetch failed (the relay did not pass the request on)');
      if (d === 'answer') {
        await n.handle(u.pathname, typeof init?.body === 'string' ? init.body : undefined, new Headers(init?.headers));
        throw new TypeError('fetch failed (the relay did not pass the answer on)');
      }
    }
    return n.handle(u.pathname, typeof init?.body === 'string' ? init.body : undefined, new Headers(init?.headers));
  }) as typeof fetch;
  return { f, log };
}

/** A wallet that pays with a fresh (fake) token; `spentBy` says which tokens the node redeemed (the take-back then finds them spent). */
function fakeWallet(spent: (token: string) => boolean = () => false): SearchWallet & { made: number } {
  const w = {
    made: 0,
    pay: async (amount: number) => {
      const token = `cashuBfake${w.made++}`;
      return { token, cost: amount, refund: async () => !spent(token), takeBack: async (): Promise<TakeBack> => (spent(token) ? { spent: true } : { back: amount }) };
    },
  };
  return w;
}

const clientOf = (index: Index, nodes: FakeNode[], wallet: SearchWallet, f: typeof fetch) =>
  new DSearchClient({ commitment: parseIndexEvent(indexEvent('videos', index.manifest, newSk()))!, nodes: nodes.map((n) => n.offer), wallet, mode: 'query', fetch: f });

describe('review-dec4 search: node back-off (turnAway) as the relay sees it', () => {
  it('a lookup the relay did not pass on does not change which node this session asks first (a relay-set mark it could know again from another address)', async () => {
    // adffa55: request() calls turnAway(node) when the fetch throws (no answer), and nodes() puts a
    // node turned away after the others, per session, 30 s doubling to 32 min. The relay sees which
    // node (gateway) every lookup goes to, and can make any one of them throw for one address: drop
    // the request, nothing paid is lost (the token comes back). From then on that session's lookups
    // skip that node, where every other session's do not: a mark the relay set, which it can read
    // again if the device's address changes (and, over several nodes, a mark of several bits). Before
    // adffa55 a lookup that got no answer left nothing behind (the next search asked in the same order).
    const cat = catalogue(120, 3);
    const built = buildIndex(cat.videos, cat.names, BUILD);
    const queries = ['fractal', 'piano lesson', 'retro', 'chess opening'];
    // A fresh session: the order everyone's lookups take (fixed order, no router).
    const xa = fakeNode(built, 'http://x.invalid');
    const ya = fakeNode(built, 'http://y.invalid');
    const fresh = relayFetch([xa, ya]);
    const cf = clientOf(built, [xa, ya], fakeWallet(), fresh.f);
    const freshFirst: string[] = [];
    for (const q of queries) {
      const at = fresh.log.length;
      await cf.search(q);
      freshFirst.push(fresh.log[at]!);
    }
    // The marked session: the relay drops one request to X, its first.
    const xb = fakeNode(built, 'http://x.invalid');
    const yb = fakeNode(built, 'http://y.invalid');
    const marked = relayFetch([xb, yb], (url, k) => (url === 'http://x.invalid' && k === 1 ? 'request' : undefined));
    const cm = clientOf(built, [xb, yb], fakeWallet(), marked.f);
    const markedFirst: string[] = [];
    for (const q of queries) {
      const at = marked.log.length;
      await cm.search(q);
      markedFirst.push(marked.log[at]!);
    }
    // The searches after the dropped one.
    freshFirst.shift();
    markedFirst.shift();
    assert.deepEqual(
      markedFirst,
      freshFirst,
      `after the relay dropped one request to X (its token taken back: nothing lost), this session's next searches went first to ${JSON.stringify(markedFirst)}, ` +
        `every other session's to ${JSON.stringify(freshFirst)}: the relay set a mark it can read on this session's lookups for 30 s, doubling to 32 min if it drops again ` +
        `(lookups the relay saw: ${marked.log.map((u) => new URL(u).hostname[0]).join(',')})`,
    );
  });

  it('a node that redeems the token and never answers is paid once, not once per back-off period (review-dec2 9 by another route)', async () => {
    // adffa55: a lookup that gets no answer is never held against the node ("the relay or the network
    // may have lost its answer"), even when the mint says the node spent the token; it is only asked
    // after the others for 30 s, doubling to 32 min. So a node that takes every token and closes the
    // connection is paid each time its back-off ends, never caught, where one that refuses after
    // redeeming is caught at once. Simulated: one search a minute for an hour.
    mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    try {
      const cat = catalogue(120, 3);
      const built = buildIndex(cat.videos, cat.names, BUILD);
      const thief = fakeNode(built, 'http://thief.invalid');
      const honest = fakeNode(built, 'http://honest.invalid');
      // The thief's every lookup: the node gets the token (and redeems it), and no answer comes back.
      const { f } = relayFetch([thief, honest], (url) => (url === 'http://thief.invalid' ? 'answer' : undefined));
      const wallet = fakeWallet((t) => thief.tokens.includes(t));
      const c = clientOf(built, [thief, honest], wallet, f);
      const qs = ['fractal', 'piano lesson', 'retro', 'chess opening', 'jazz'];
      for (let minute = 0; minute < 60; minute++) {
        await c.search(qs[minute % qs.length]!);
        mock.timers.tick(60_000);
      }
      assert.ok(
        thief.tokens.length <= 2,
        `in an hour of a search a minute, the node that redeems each token and never answers was paid ${thief.tokens.length} times ` +
          `(caught: ${c.flagged.has('http://thief.invalid') ? 'yes' : 'never'}); a node that redeems and refuses is caught at the first`,
      );
    } finally {
      mock.timers.reset();
    }
  });
});

describe('review-dec4 search: maxHeld (needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it("unpaid lookups (a token that is not one) do not take an honest searcher's place: no free lock-out", async () => {
    // adffa55: a lookup with any non-empty X-Cashu takes one of maxHeld (64) places before its token is
    // looked at, and a refusal of a lookup of LOOKUP_BYTES is padded and held answerMs, in its place.
    // So 64 requests with a junk token (no mint asked, nothing paid) hold every place for the hold;
    // an honest, paid lookup arriving then gets a small 503 at once, and the client turns the node
    // away (30 s, doubling) and takes its token back (two swap fees).
    const root = await mkdtemp(join(tmpdir(), 'ppk-revdec4-held-'));
    const cat = catalogue(60, 4);
    const built = buildIndex(cat.videos, cat.names, BUILD);
    const ev = indexEvent('videos', built.manifest, newSk());
    const node = await startSearchNode({
      name: 'held', nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 }, ohttp: false,
      dir: join(root, 'node'), answerMs: 15_000,
    });
    const sockets: ReturnType<typeof connect>[] = [];
    try {
      await new IndexFunder({ payer: {} as ChannelPayer, index: built, event: ev }).place(node.url);
      const offer = parseNodeOffer(await node.offer())!;
      const u = new URL(`${node.url}/dsearch/${built.manifestSha}/lookup`);
      const body = JSON.stringify({ terms: ['retro'], words: [['retro', false]], limit: 20 });
      const padded = body + ' '.repeat(LOOKUP_BYTES - Buffer.byteLength(body));
      const req = `POST ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Type: application/json\r\nX-Cashu: cashuBnot-a-token\r\nContent-Length: ${LOOKUP_BYTES}\r\nConnection: close\r\n\r\n${padded}`;
      const got: number[] = [];
      const done: Promise<void>[] = [];
      const JUNK = 64;
      for (let i = 0; i < JUNK; i++) {
        const s = connect(Number(u.port), u.hostname, () => s.write(req));
        let n = 0;
        s.on('data', (d: Buffer) => void (n += d.length));
        done.push(new Promise((r) => s.on('close', () => r(void got.push(n)))));
        s.on('error', () => undefined);
        sockets.push(s);
      }
      // Every junk lookup refused (its token not decodable: no mint asked), each now held in its place.
      const t0 = Date.now();
      while (node.stats.refused < JUNK && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 20));
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(10);
      const before = wallet.balance;
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [offer], wallet, mode: 'query' });
      const honest = await c.search('fractal').then((r) => `${r.hits.length} hits`, (e: Error) => `failed: ${e.message}`);
      const busy = node.stats.busy;
      const lost = before - wallet.balance;
      await Promise.all(done);
      const back = got.reduce((t, n) => t + n, 0);
      assert.ok(
        busy === 0 && !honest.startsWith('failed'),
        `${node.stats.refused} lookups with a junk token (nothing paid, no mint asked) held all ${JUNK} places for the hold; the honest, paid search then ${honest} ` +
          `(node: ${busy} turned away as busy; the searcher's wallet down ${lost} sat in take-back fees, the node turned away for 30 s). ` +
          `The junk lookups got ${back} B back for ${JUNK * req.length} B sent (${(back / (JUNK * req.length)).toFixed(1)}x, free)`,
      );
    } finally {
      for (const s of sockets) s.destroy();
      await node.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
