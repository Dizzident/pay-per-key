/**
 * Adversarial review, round 2 (review-dec2): the search fixes c29b9a8..5142da8
 * (8241209 "accept only the one right 'query' answer", d635529, 08876a5).
 *
 * As in test/review-dec-search.test.ts, a node is played in-process by a
 * fetch that answers as src/tube/dsearch/node.ts does (fillAnswer over the
 * index's own records); a lying node is the honest answer changed in one way.
 * Each test asserts what should hold, so it fails while its finding stands.
 * The first test is a control that should pass: the client's replay of the
 * fill never flags an honest node.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { bytesToHex } from '../src/lib/iso.ts';
import { parseVideo, sign, videoEvent, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import {
  IndexView, buildIndex, compareKeys, decodeDoc, decodeHeader, decodePiece, indexEvent, manifestBytes, parseIndexEvent, pathOf, recordKey, sha256Hex, shardOf, splitRecords, treeLevels,
  type BuildOptions, type BuiltIndex, type Manifest,
} from '../src/tube/dsearch/index.ts';
import { fillAnswer, headerBound, type AnswerSource, type LookupAnswer, type RecordProof, type TermAnswer } from '../src/tube/dsearch/answer.ts';
import { DSearchClient, LOOKUP_BYTES, parseNodeOffer, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { QUERIES, catalogue } from './lib/dsearch-fixture.ts';
import { synthCatalogue } from '../scripts/lib/dsearch-synth.ts';

const newSk = () => bytesToHex(generateSecretKey());
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const bytesOf = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const padEnd = (text: string, to: number) => text + ' '.repeat(to - Buffer.byteLength(text));

/** What a node answers from: the index's own records, proven as node.ts proves them. */
function memorySource(index: { manifest: Manifest; segments: BuiltIndex['segments'] }): AnswerSource & { view: IndexView } {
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

type Index = { manifest: Manifest; manifestSha: string; segments: BuiltIndex['segments'] };
type Lie = (honest: LookupAnswer) => string;

/**
 * A node played in-process: its info page (holding every pack), the manifest, and 'query' answers
 * filled as node.ts fills them. `lie` turns the honest answer into what it sends; `status` answers
 * every lookup with that status instead (padded to the one size, as node.ts pads its refusals).
 */
function fakeNode(index: Index, url: string, o: { lie?: Lie; status?: number } = {}) {
  const x = index.manifestSha;
  const src = memorySource(index);
  const offer: NodeOffer = { url, pubkey: newSk(), name: url, mint: 'http://mint.invalid', unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: [x], event: {} as NostrEvent };
  const handle = async (path: string, body: string | undefined): Promise<Response> => {
    if (path === '/dsearch/info') return Response.json({ indexes: [{ x, packs: index.manifest.packs.map((p) => p[0]) }] });
    if (path === `/dsearch/${x}/manifest`) return new Response(manifestBytes(index.manifest));
    if (path === `/dsearch/${x}/lookup`) {
      if (o.status) return new Response(padEnd('internal error', index.manifest.answer), { status: o.status });
      const req = JSON.parse(body!.trim()) as { terms: string[]; words?: [string, boolean][]; limit?: number; loose?: boolean };
      const words = req.words?.length ? req.words.map(([t, tagOnly]) => ({ t, tagOnly })) : req.terms.map((t) => ({ t, tagOnly: false }));
      const { out } = await fillAnswer(src.view, words, Math.min(100, Math.max(1, req.limit ?? 20)), src, { loose: req.loose === true });
      return new Response(o.lie ? o.lie(out) : padEnd(JSON.stringify(out), index.manifest.answer));
    }
    return new Response('not found', { status: 404 });
  };
  return { offer, handle };
}

type Seen = { node: string; url: string; bytes: number; paid: boolean };
function fetchFor(nodes: ReturnType<typeof fakeNode>[], seen: Seen[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const n = nodes.find((x) => x.offer.url === u.origin)!;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    seen.push({ node: u.origin, url: u.pathname, bytes: body === undefined ? 0 : Buffer.byteLength(body), paid: new Headers(init?.headers).has('X-Cashu') });
    return n.handle(u.pathname, body);
  }) as typeof fetch;
}

/** A wallet paying with a made-up token. `kept`: a refused token cannot be taken back (the node redeemed it). */
function fakeWallet(o: { kept?: boolean } = {}) {
  const w = { paid: 0, refunds: 0, pay: async (n: number) => ((w.paid += n), { token: `cashuBfake${'A'.repeat(300)}`, cost: n, refund: async () => (w.refunds++, !o.kept) }) };
  return w;
}

const client = (index: Index, nodes: ReturnType<typeof fakeNode>[], wallet = fakeWallet(), seen?: Seen[]) =>
  new DSearchClient({ commitment: parseIndexEvent(indexEvent('videos', index.manifest, newSk()))!, nodes: nodes.map((n) => n.offer), wallet, mode: 'query', fetch: fetchFor(nodes, seen) });

/** The same records under another answer size (only the manifest changes; every record, root and bound stays). */
function withAnswer(index: Index, answer: number): Index {
  const manifest = { ...index.manifest, answer };
  return { manifest, manifestSha: sha256Hex(manifestBytes(manifest)), segments: index.segments };
}

// ------------------------------------------------------------------ control: the replay never flags an honest node

describe('review-dec2 search: the client replays the fill', () => {
  it('control: an honest node is never flagged (three segments, edited and removed videos, tags, prefixes, accents, phrases, two answer sizes)', async () => {
    const cat = catalogue(400, 5);
    const BUILD = { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000, pieceBytes: 256, answerBytes: 48 * 1024 } as BuildOptions;
    const v1 = buildIndex(cat.videos.slice(0, 340), cat.names, BUILD);
    // Version 2: video 3 edited, video 4 removed, 40 new. Version 3: video 10 edited, 20 new.
    const edit = (v: VideoInfo, title: string, dt: number) => {
      const owner = cat.creators.find((c) => c.pubkey === v.event.pubkey)!;
      return parseVideo(sign({ ...videoEvent({ ...v, contentId: v.d, title, manifestUrls: v.manifestUrls, thumbnailUrls: [], dim: '640x360', keyServer: v.keyServer, mint: v.mint }), created_at: v.event.created_at + dt }, owner.sk))!;
    };
    const two = [...cat.videos.slice(0, 380).filter((_, i) => i !== 3 && i !== 4), edit(cat.videos[3]!, 'Edited: pixel art over the river', 5000)];
    const v2 = buildIndex(two, cat.names, { ...BUILD, previous: v1, createdAt: 1_760_400_000 } as BuildOptions);
    const three = [...two.filter((v) => v !== cat.videos[10]), edit(cat.videos[10]!, 'Edited again: fractal café night', 9000), ...cat.videos.slice(380, 400)];
    const v3 = buildIndex(three, cat.names, { ...BUILD, previous: v2, createdAt: 1_760_500_000 } as BuildOptions);
    assert.ok(v3.manifest.segments.length >= 3 && v3.manifest.dead.length >= 2, `segments ${v3.manifest.segments.length}, dead ${v3.manifest.dead.length}`);
    const queries = [
      ...QUERIES, 'art', 'art art', '#art art', 'art #art', 'pixel art', 'pixel#art', 'fractal#sierpinski', 'river pixel', 'edited', 'café zürich', 'Sierpiński', 'sierp', 'ca', 'zü',
      'pixel art tutorial live concert jazz guitar chords', 'game game game', 'fractal sierpinski triangle drifting across retro palettes colour speedrun dungeon',
    ];
    const problems: string[] = [];
    for (const answer of [48 * 1024, 12 * 1024]) {
      const idx = withAnswer(v3, answer);
      for (const q of queries) {
        const c = client(idx, [fakeNode(idx, 'http://honest.invalid')]);
        try {
          const r = await c.search(q);
          if (r.caught.length) problems.push(`${answer} "${q}": ${r.caught[0]!.why}`);
        } catch (e) {
          if (!/more than one answer can hold/.test((e as Error).message)) problems.push(`${answer} "${q}": ${(e as Error).message}`);
        }
      }
    }
    assert.deepEqual(problems, [], 'an honest node flagged');
  });
});

// ------------------------------------------------------------------ 'over' said falsely

describe("review-dec2 search: a node that says the headers do not fit ('over') when they do", () => {
  it('is caught, or another node answers: the search is not given up', async () => {
    // The client takes 'over' if, with the headers sent, the next one *might* not fit: it measures
    // that with headerBound (client.ts / answer.ts replayOver), which allows for the shard's largest
    // record twice (an absence proof's two neighbours), about 11 KB at 4 KiB pieces, whatever the
    // next header's real size (a few hundred bytes). So whenever the headers come within that much
    // of the answer size, a node may stop one header short and say 'over'. The client accepts it,
    // asks no other node (every node "would say the same") and ends the search. Here: an index of
    // 3,000 videos, and two words whose headers fit with room for what proves the top results.
    const N = 3000;
    const s = synthCatalogue(N);
    const videos: VideoInfo[] = [];
    for (let i = 0; i < N; i++) videos.push(s.video(i));
    const base = buildIndex(videos, s.names, { createdAt: 1_790_000_000 });
    const src = memorySource(base);
    // Two words that co-occur: a common one and a rarer one.
    let pick: { words: string[]; answer: number; H: number; L: number } | undefined;
    for (let ci = 0; ci < 40 && !pick; ci++) {
      for (let ri = 300; ri < 3000 && !pick; ri += 37) {
        const words = [s.words[ci]!, s.words[ri]!].sort();
        const [ha, hb] = [await src.header(words[0]!, 0), await src.header(words[1]!, 0)];
        if (!ha.header || !hb.header) continue;
        const H = bytesOf({ terms: [ha.answer, hb.answer], pieces: [], docs: [] }); // every header, as an honest answer starts
        const L = bytesOf({ terms: [ha.answer], pieces: [], docs: [], over: true }) + headerBound(base.manifest, words[1]!, 0);
        const idx = withAnswer(base, L - 1); // the largest answer size at which stopping one header short passes
        const at = memorySource(idx);
        const { ev } = await fillAnswer(at.view, words.map((t) => ({ t, tagOnly: false })), 20, at);
        if (L - 1 >= H && (ev?.proven ?? 0) >= 1) pick = { words, answer: L - 1, H, L };
      }
    }
    assert.ok(pick, 'found two words whose headers fit with room to prove a result');
    const idx = withAnswer(base, pick.answer);
    const q = pick.words.join(' ');
    const want = await client(idx, [fakeNode(idx, 'http://honest.invalid')]).search(q);
    assert.ok(want.proven >= 1 && want.caught.length === 0, `honest: ${want.hits.length} hits, ${want.proven} proven`);
    // The liar: the first header only, and 'over'.
    const lie: Lie = (h) => padEnd(JSON.stringify({ terms: h.terms.slice(0, 1), pieces: [], docs: [], over: true }), pick!.answer);
    const seen: Seen[] = [];
    const nodes = [fakeNode(idx, 'http://liar.invalid', { lie }), fakeNode(idx, 'http://honest.invalid')];
    const got = await client(idx, nodes, fakeWallet(), seen).search(q).then(
      (r) => `${r.hits.length} hits, ${r.proven} proven, caught ${r.caught.map((x) => x.node).join(',') || 'nobody'}`,
      (e: Error) => `the search was given up: ${e.message}`,
    );
    assert.equal(
      got,
      `${want.hits.length} hits, ${want.proven} proven, caught http://liar.invalid`,
      `"${q}": every header fits (${pick.H} of ${pick.answer} bytes, ${pick.answer - pick.H} to spare, honest: ${want.proven} proven) yet the liar's 'over' was taken; lookups sent: ${seen.filter((x) => x.url.endsWith('/lookup')).map((x) => x.node).join(', ')}`,
    );
  });
});

// ------------------------------------------------------------------ a node that keeps the payment and refuses

describe('review-dec2 search: a node that redeems the token, then refuses (an error padded to the one size)', () => {
  it('is paid once, not on every search', async () => {
    // client.ts lookup: `if (!res.ok) continue;` after request() tried to take the token back. A node
    // that redeemed it keeps it, is not flagged, and is asked (and paid) first again next search.
    const cat = catalogue(120, 3);
    const built = buildIndex(cat.videos, cat.names, { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions);
    const keeper = fakeNode(built, 'http://keeper.invalid', { status: 500 });
    const honest = fakeNode(built, 'http://honest.invalid');
    const seen: Seen[] = [];
    const wallet = fakeWallet({ kept: true });
    const c = client(built, [keeper, honest], wallet, seen);
    for (const q of ['fractal', 'piano lesson', 'retro', 'chess opening', 'jazz']) await c.search(q);
    const paidKeeper = seen.filter((x) => x.node === 'http://keeper.invalid' && x.url.endsWith('/lookup') && x.paid).length;
    assert.ok(paidKeeper <= 1, `five searches paid the node that keeps each token and answers 500 ${paidKeeper} times (never flagged: ${[...c.flagged.keys()].join(',') || 'none'}; the wallet tried ${wallet.refunds} take-backs, each failed)`);
  });
});

// ------------------------------------------------------------------ what the relay sees of a request

describe('review-dec2 search: the size of a request', () => {
  it('a long query the client sends (up to 32 words of up to 100 letters) is the same size as a short one', async () => {
    // REVEALS.query: "one request and one answer per search, each of one fixed size". client.ts pads
    // the body to a multiple of 2048 bytes (now in UTF-8, finding 19), so a body past 2048 bytes goes
    // as 4096 or more. A Japanese query is one token per run of text without spaces, 3 bytes a
    // letter, so a few phrases are enough; any long query in any script crosses too.
    const cat = catalogue(120, 3);
    const built = buildIndex(cat.videos, cat.names, { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions);
    const sizes: Record<string, number> = {};
    // Five pasted sentences, each one run of under 100 letters (the client sends words up to 100).
    const sentences = [
      '東京の夜景をドローンで撮影した四時間のノーカット映像です高層ビルの灯りと首都高速の車の流れを真上から静かに眺める',
      '大阪城の桜と天守閣を一日かけて歩いて巡る旅の記録です朝の堀端から夜のライトアップまで季節の移ろいを追いかけます',
      '京都の古い町並みと寺院の静かな朝を歩く散歩の記録です石畳の路地と苔むした庭園と鐘の音をそのまま収めました',
      '北海道の雪原を走る列車の窓から眺める冬の景色です地平線まで続く白い大地と小さな駅の灯りをゆっくりと映します',
      '沖縄の青い海と珊瑚礁を潜って撮影した水中映像です色とりどりの魚と海亀が泳ぐ様子を穏やかな音楽とともに届けます',
    ];
    const long = sentences.map((x) => (x + x).slice(0, 96)); // as long as the client sends
    assert.ok(long.every((x) => x.length <= 100));
    for (const q of ['fractal', long.join(' ')]) {
      const seen: Seen[] = [];
      await client(built, [fakeNode(built, 'http://honest.invalid')], fakeWallet(), seen).search(q).catch(() => undefined);
      sizes[q.slice(0, 12)] = seen.find((x) => x.url.endsWith('/lookup'))!.bytes;
    }
    assert.equal(new Set(Object.values(sizes)).size, 1, `request bodies in bytes: ${JSON.stringify(sizes)}`);
  });
});

// ------------------------------------------------------------------ refusals of the payment, at a real node

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review-dec2 search: a lookup whose payment the node refuses (needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('is answered at the one answer size and held, as node.ts says of whatever it answers', async () => {
    // node.ts: "Whatever is answered (an answer, a refusal, an error) is the index's one answer size,
    // and leaves no sooner than answerMs after the payment (a refusal: after it arrived)". But
    // `if (paid) return send(...paid)` sends takePayment's refusals (402, 400: another mint, too
    // little, malformed, refused by the mint) at once and unpadded. The client pays any node with its
    // wallet's mint whatever the node's offer names (DSearchClient does not compare them).
    // (Since review-dec3 7: of a lookup as a client sends it, LOOKUP_BYTES long and with a token. A
    // request without a token, which no client sends, is refused at once, small:
    // test/review-dec3-search.test.ts.)
    const root = await mkdtemp(join(tmpdir(), 'ppk-revdec2-pay-'));
    const cat = catalogue(60, 4);
    const built = buildIndex(cat.videos, cat.names, { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions);
    const ev = indexEvent('videos', built.manifest, newSk());
    const node = await startSearchNode({
      name: 'pay', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 }, ohttp: false,
    });
    try {
      await new IndexFunder({ payer: {} as ChannelPayer, index: built, event: ev }).place(node.url);
      const offer = parseNodeOffer(await node.offer())!;
      // A token at another mint (as a viewer's wallet at its own mint would send to this node).
      const other = getEncodedToken({ mint: 'http://other-mint.invalid', unit: 'sat', proofs: [{ id: '00ad268c4d1f5826', amount: 4 as unknown as Proof['amount'], secret: 'a'.repeat(64), C: `02${'11'.repeat(32)}` }] });
      const body = JSON.stringify({ terms: ['fractal'], words: [['fractal', false]], limit: 20 });
      const out: string[] = [];
      // A token of this mint's keyset the mint never signed, worth too little after the fee. (One that does
      // not decode, which no client sends, is refused at once and small since review-dec4 5.)
      const keyset = ((await (await fetch(`${MINT}/v1/keysets`)).json()) as { keysets: { id: string; unit: string; active: boolean }[] }).keysets.find((k) => k.unit === 'sat' && k.active)!.id;
      const little = getEncodedToken({ mint: MINT, unit: 'sat', proofs: [{ id: keyset, amount: 1 as unknown as Proof['amount'], secret: 'b'.repeat(64), C: `02${'22'.repeat(32)}` }] });
      for (const [label, headers] of [['token at another mint', { 'X-Cashu': other }], ['token too little', { 'X-Cashu': little }]] as const) {
        const t0 = performance.now();
        const res = await fetch(`${offer.url}/dsearch/${built.manifestSha}/lookup`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body + ' '.repeat(LOOKUP_BYTES - body.length) });
        const bytes = (await res.arrayBuffer()).byteLength;
        out.push(`${label}: ${res.status}, ${bytes} bytes after ${Math.round(performance.now() - t0)} ms`);
        if (!(bytes === built.manifest.answer && performance.now() - t0 >= 250)) continue;
        out.pop();
      }
      assert.deepEqual(out, [], `refusals sent at once and unpadded (the one size is ${built.manifest.answer} bytes, the hold 250 ms)`);
    } finally {
      await node.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

