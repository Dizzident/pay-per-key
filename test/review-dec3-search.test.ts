/**
 * Adversarial review, round 3 (review-dec3): the search fixes 5142da8..02c3595
 * (c41f2a8 "catch a false 'over'; flag a node that keeps a payment; one
 * request size; pad refusals; cap terms per event", a8f7c02, 79d3322).
 *
 * As in test/review-dec2-search.test.ts, a node is played in-process by a
 * fetch that answers as src/tube/dsearch/node.ts does; where the real node or
 * the real wallet matters, they are used against the local test mint. Each
 * test asserts what should hold, so it fails while its finding stands. The
 * assertions count requests, bytes and flags, not wall-clock time.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import type { NostrEvent } from '../src/tube/nostr.ts';
import {
  IndexView, buildIndex, compareKeys, decodeDoc, decodeHeader, decodePiece, indexEvent, manifestBytes, parseIndexEvent, pathOf, recordKey, shardOf, splitRecords, treeLevels,
  type BuildOptions, type BuiltIndex, type Manifest,
} from '../src/tube/dsearch/index.ts';
import { fillAnswer, type AnswerSource, type RecordProof, type TermAnswer } from '../src/tube/dsearch/answer.ts';
import { DSearchClient, LOOKUP_BYTES, parseNodeOffer, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const newSk = () => bytesToHex(generateSecretKey());
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const padEnd = (text: string, to: number) => text + ' '.repeat(to - Buffer.byteLength(text));
const BUILD = { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions;
type Index = { manifest: Manifest; manifestSha: string; segments: BuiltIndex['segments'] };

/** What a node answers from: the index's own records, proven as node.ts proves them (as in review-dec2-search). */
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

/**
 * A node played in-process: info page, manifest and honest 'query' answers. `refuse(n)`, for the
 * n-th lookup, may answer it instead (a refusal, padded to the one size as node.ts pads them); the
 * node never redeems a token it is sent (`tokens` lists them).
 */
function fakeNode(index: Index, url: string, refuse?: (n: number) => Response | undefined) {
  const x = index.manifestSha;
  const src = memorySource(index);
  const offer: NodeOffer = { url, pubkey: newSk(), name: url, mint: MINT, unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: [x], event: {} as NostrEvent };
  const node = { offer, lookups: 0, tokens: [] as string[], handle: async (_path: string, _body: string | undefined, _h: Headers): Promise<Response> => new Response() };
  node.handle = async (path, body, headers) => {
    if (path === '/dsearch/info') return Response.json({ indexes: [{ x, packs: index.manifest.packs.map((p) => p[0]) }] });
    if (path === `/dsearch/${x}/manifest`) return new Response(manifestBytes(index.manifest));
    if (path === `/dsearch/${x}/lookup`) {
      const n = ++node.lookups;
      const token = headers.get('X-Cashu');
      if (token) node.tokens.push(token);
      const r = refuse?.(n);
      if (r) return r;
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

function fetchFor(nodes: FakeNode[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const n = nodes.find((x) => x.offer.url === u.origin)!;
    return n.handle(u.pathname, typeof init?.body === 'string' ? init.body : undefined, new Headers(init?.headers));
  }) as typeof fetch;
}

const client = (index: Index, nodes: FakeNode[], wallet: ViewerWallet) =>
  new DSearchClient({ commitment: parseIndexEvent(indexEvent('videos', index.manifest, newSk()))!, nodes: nodes.map((n) => n.offer), wallet, mode: 'query', fetch: fetchFor(nodes) });

/** A proxy in front of the mint that can be cut (connections reset), as a mint briefly out of reach. */
async function mintProxy(target: string) {
  const p = { down: false, url: '', server: undefined as unknown as Server };
  p.server = createServer(async (req, res) => {
    if (p.down) return void req.socket.destroy();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      const r = await fetch(`${target}${req.url}`, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? 'application/json' }, body: chunks.length ? Buffer.concat(chunks) : undefined });
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch {
      req.socket.destroy();
    }
  });
  await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${(p.server.address() as AddressInfo).port}`;
  return p;
}

describe('review-dec3 search: a refusal whose token the client cannot take back (needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a node that never redeemed the token is not caught because the mint was out of reach for the take-back (it is asked again once the mint is back)', async () => {
    // client.ts request(): `if (!res.ok && refund && (await refund().catch(() => false)) === false) this.flag(...)`.
    // ViewerWallet.pay's refund returns false on any failure, not only "spent" (mintDidNothing, which the
    // token-seeder fix uses to tell the two apart). So a node that refused without touching the token
    // (busy, or the request reached it as the viewer's mint blinked) is caught as if it had kept it, and
    // left out for the rest of the session.
    const proxy = await mintProxy(MINT);
    try {
      const wallet = await ViewerWallet.open(proxy.url);
      await wallet.topUp(20);
      const cat = catalogue(120, 3);
      const built = buildIndex(cat.videos, cat.names, BUILD);
      // Its first lookup: the mint blinks as the node refuses (503, padded, token untouched).
      const node = fakeNode(built, 'http://honest.invalid', (n) => {
        if (n !== 1) return undefined;
        proxy.down = true;
        return new Response(padEnd('busy', built.manifest.answer), { status: 503 });
      });
      // (The node takes tokens of the mint the wallet pays at, here through the proxy: a client asks no node of another mint.)
      node.offer.mint = proxy.url;
      const c = client(built, [node], wallet);
      const before = wallet.balance + wallet.interruptedBalance;
      const first = await c.search('fractal').then((r) => `${r.hits.length} hits`, (e: Error) => e.message);
      proxy.down = false;
      const states = await wallet.wallet.checkProofsStates(wallet.wallet.decodeToken(node.tokens[0]!).proofs);
      const unspent = states.every((s) => s.state === 'UNSPENT');
      const second = await c.search('fractal').then((r) => `${r.hits.length} hits, caught ${r.caught.length}`, (e: Error) => `refused: ${e.message}`);
      const after = wallet.balance + wallet.interruptedBalance;
      assert.deepEqual(
        [...c.flagged.keys()],
        [],
        `the node was caught ("${c.flagged.get('http://honest.invalid')}") though its token is ${unspent ? 'still UNSPENT at the mint (it never redeemed it)' : 'spent'}; ` +
          `first search: ${first}; second search, mint back, node answering: ${second}; lookups the node got: ${node.lookups}; ` +
          `wallet (held + set aside) ${before} -> ${after} sat`,
      );
    } finally {
      await new Promise((r) => proxy.server.close(r));
    }
  });

  it('a node that refuses without redeeming (the token taken back) is not asked, and the viewer not charged a take-back, on every search', async () => {
    // Existing (client.ts lookup: `if (!res.ok) continue;`): a refusal whose token comes back is not
    // held against the node, and the node list is in a fixed order, so a node that always refuses is
    // asked first on every search: each search pays its take-back's swap (the viewer's fees), sends a
    // second lookup the relay sees, and gives the words to the refusing node and a second one.
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const cat = catalogue(120, 3);
    const built = buildIndex(cat.videos, cat.names, BUILD);
    const refuser = fakeNode(built, 'http://refuser.invalid', () => new Response(padEnd('busy', built.manifest.answer), { status: 503 }));
    const honest = fakeNode(built, 'http://honest.invalid');
    const c = client(built, [refuser, honest], wallet);
    const start = wallet.balance;
    const searches = ['fractal', 'piano lesson', 'retro', 'chess opening', 'jazz'];
    for (const q of searches) await c.search(q);
    // What reached the honest node is what the searches paid for; the rest of the drop is take-backs' fees.
    const toHonest = honest.tokens.reduce((t, x) => t + wallet.wallet.decodeToken(x).proofs.reduce((s, p) => s + Number(p.amount), 0), 0);
    const lost = start - wallet.balance - toHonest;
    assert.ok(
      refuser.lookups <= 1,
      `${searches.length} searches asked the node that always refuses ${refuser.lookups} times (each a second lookup through the relay, the words to two nodes); ` +
        `the wallet paid ${lost} sat beyond what reached the node that answered (take-back and token swaps), never flagged or backed off`,
    );
  });
});

describe('review-dec3 search: refusals padded to the answer size (needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a request no client sends (no token, or no body) is not answered with more than a lookup returns for its size: no free amplification', async () => {
    // c41f2a8 pads and holds takePayment's 402/400 (as 8241209 already did the malformed 400): every
    // refusal is the index's answer size (256 KiB). The client always pays and always sends
    // LOOKUP_BYTES (20 KiB), so a refusal of what no client sends protects no one, and anyone can ask
    // for 256 KiB with a request of ~100 bytes, free, as often as they like (no limit), and the node
    // holds the padded bytes in memory for the hold.
    const root = await mkdtemp(join(tmpdir(), 'ppk-revdec3-amp-'));
    const cat = catalogue(60, 4);
    const built = buildIndex(cat.videos, cat.names, BUILD);
    const ev = indexEvent('videos', built.manifest, newSk());
    const nodeOpts = {
      name: 'amp', nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 }, ohttp: false,
    } as const;
    const node = await startSearchNode({ ...nodeOpts, dir: join(root, 'node') });
    // The same node with a long hold, so that every refusal is pending at once and its memory can be read.
    let arrived = 0;
    const slow = await startSearchNode({ ...nodeOpts, dir: join(root, 'slow'), answerMs: 8_000, inspect: (r) => void (r.path.endsWith('/lookup') && arrived++) });
    const sockets: ReturnType<typeof connect>[] = [];
    try {
      for (const n of [node, slow]) await new IndexFunder({ payer: {} as ChannelPayer, index: built, event: ev }).place(n.url);
      const raw = (base: string, body: string) => {
        const u = new URL(`${base}/dsearch/${built.manifestSha}/lookup`);
        const req = `POST ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
        return { u, req };
      };
      const send = (base: string, body: string) =>
        new Promise<{ sent: number; got: number; status: string }>((resolve, reject) => {
          const { u, req } = raw(base, body);
          let got = 0;
          let head = '';
          const s = connect(Number(u.port), u.hostname, () => s.write(req));
          s.on('data', (d: Buffer) => {
            if (!head) head = d.toString('latin1').split('\r\n')[0]!;
            got += d.length;
          });
          s.on('end', () => resolve({ sent: Buffer.byteLength(req), got, status: head }));
          s.on('error', reject);
        });
      const cases = {
        'no body': '',
        'no token': JSON.stringify({ terms: ['fractal'] }),
      };
      const out: string[] = [];
      for (const [label, body] of Object.entries(cases)) {
        const rs = await Promise.all(Array.from({ length: 20 }, () => send(node.url, body)));
        const sent = rs.reduce((t, r) => t + r.sent, 0);
        const got = rs.reduce((t, r) => t + r.got, 0);
        out.push(`${label}: 20 requests of ${rs[0]!.sent} B -> "${rs[0]!.status}", ${got} B back (${Math.round(got / sent)}x)`);
      }
      // Memory: 200 unpaid requests pending at once at the node with the long hold.
      const N = 200;
      const base = process.memoryUsage().arrayBuffers;
      for (let i = 0; i < N; i++) {
        const { u, req } = raw(slow.url, '');
        const s = connect(Number(u.port), u.hostname, () => s.write(req));
        s.on('error', () => undefined);
        sockets.push(s);
      }
      const t0 = Date.now();
      while (arrived < N && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 200));
      const held = process.memoryUsage().arrayBuffers - base;
      // An honest lookup: LOOKUP_BYTES (plus its headers and token) up, the answer down: about 12.8x.
      const honest = built.manifest.answer / LOOKUP_BYTES;
      const worst = Math.max(...out.map((x) => Number(/\((\d+)x\)/.exec(x)![1])));
      assert.ok(
        worst <= Math.ceil(honest),
        `free amplification: ${out.join('; ')} (a paid lookup: ${honest.toFixed(1)}x). ${arrived} unpaid requests pending at once held ${(held / 2 ** 20).toFixed(1)} MiB in the node (${Math.round(held / Math.max(1, arrived) / 1024)} KiB each)`,
      );
    } finally {
      for (const s of sockets) s.destroy();
      await node.close();
      await slow.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
