/**
 * Refusals, take-backs and the forms of an index (review-dec3 5, 7, 11 and the manifest's
 * version), beside test/review-dec3-search.test.ts:
 * - a node whose offer names another mint is not asked: it would read the words, then refuse
 *   the token;
 * - a token whose take-back the mint could not settle (out of reach just then) is set aside and
 *   taken back once the mint answers, and the node is not caught;
 * - a node holds at most `maxHeld` lookups at once; past it, it refuses at once, small, its
 *   token not redeemed;
 * - a manifest of another form or tokenizer (an earlier build) is not read, and an update does
 *   not start from one: the publisher is not blamed for what an earlier build made.
 * The assertions count requests, bytes, states at the mint and flags, not wall-clock time (but for
 * the hold, which is a lower bound).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import type { NostrEvent } from '../src/tube/nostr.ts';
import { TOKENIZER, buildIndex, indexEvent, manifestBytes, parseIndexEvent, sha256Hex, type BuildOptions, type BuiltIndex, type Manifest } from '../src/tube/dsearch/index.ts';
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
const BUILD = { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions;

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

/** Real nodes serving one small index, at `mintUrl`; `lookups(i)`: the lookups node i was sent. */
async function nodes(root: string, count: number, mintUrl: string, extra: Partial<Parameters<typeof startSearchNode>[0]> = {}) {
  const cat = catalogue(60, 4);
  const built = buildIndex(cat.videos, cat.names, BUILD);
  const ev = indexEvent('videos', built.manifest, newSk());
  const seen: { path: string; paid: boolean }[][] = [];
  const ns = [];
  for (let i = 0; i < count; i++) {
    const got: { path: string; paid: boolean }[] = [];
    seen.push(got);
    const n = await startSearchNode({
      name: `n${i}`, dir: join(root, `n${i}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl, prices: { lookup: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 }, ohttp: false,
      inspect: (r) => void got.push({ path: r.path, paid: typeof r.headers['x-cashu'] === 'string' }),
      ...extra,
    });
    await new IndexFunder({ payer: {} as ChannelPayer, index: built, event: ev }).place(n.url);
    ns.push(n);
  }
  const offers = await Promise.all(ns.map(async (n) => parseNodeOffer(await n.offer())!));
  return { built, ev, ns, offers, lookups: (i: number) => seen[i]!.filter((x) => x.path.endsWith('/lookup')) };
}

describe('dsearch refusals: nodes of another mint, take-backs, held lookups (needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a node whose offer names another mint is not asked: no words and no token go to it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-dsr-mint-'));
    const { ev, ns, offers, lookups } = await nodes(root, 2, MINT);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(10);
      // Node 0 says it takes another mint's tokens (it would refuse these, after reading the words).
      const other: NodeOffer = { ...offers[0]!, mint: 'http://another-mint.invalid' };
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [other, offers[1]!], wallet, mode: 'query' });
      const r = await c.search('fractal');
      assert.ok(r.hits.length > 0, 'the node of this mint answered');
      assert.deepEqual(lookups(0), [], 'no lookup (no words, no token) went to the node of another mint');
      assert.equal(lookups(1).length, 1);
      // With none of this mint: nothing is sent or paid.
      const alone = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [other], wallet, mode: 'query' });
      const before = wallet.balance;
      await assert.rejects(alone.search('fractal'));
      assert.deepEqual(lookups(0), []);
      assert.equal(wallet.balance, before, 'nothing paid');
    } finally {
      for (const n of ns) await n.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('a token refused as the mint blinks is set aside and taken back once the mint answers; the node is not caught', async () => {
    const proxy = await mintProxy(MINT);
    const root = await mkdtemp(join(tmpdir(), 'ppk-dsr-blink-'));
    // A node that refuses every lookup at once, its token untouched (it holds none at a time: maxHeld 0).
    const { ev, ns, offers } = await nodes(root, 1, proxy.url, { maxHeld: 0 });
    try {
      const wallet = await ViewerWallet.open(proxy.url);
      await wallet.topUp(10);
      const tokens: string[] = [];
      const paying = { mintUrl: wallet.mintUrl, unit: wallet.unit, pay: async (n: number) => {
        const p = await wallet.pay(n);
        tokens.push(p.token);
        return p;
      } };
      // The mint is out of reach from the moment the node's refusal arrives (as the take-back goes).
      const blinking = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await fetch(input, init);
        if (String(input).endsWith('/lookup')) proxy.down = true;
        return res;
      }) as typeof fetch;
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: offers, wallet: paying, mode: 'query', fetch: blinking });
      const start = wallet.balance;
      await assert.rejects(c.search('fractal'), /no node answered/);
      proxy.down = false;
      assert.equal(tokens.length, 1);
      const proofs = wallet.wallet.decodeToken(tokens[0]!).proofs;
      // Tried again 2 s later, apart from any search.
      const t0 = Date.now();
      while ((await wallet.wallet.checkProofsStates(proofs)).some((s) => s.state !== 'SPENT') && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 250));
      const states = (await wallet.wallet.checkProofsStates(proofs)).map((s) => s.state);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(
        { states, earned: ns[0]!.stats.earned, flagged: [...c.flagged.keys()], aside: c.stats.aside, takenBack: c.stats.takenBack },
        { states: proofs.map(() => 'SPENT'), earned: 0, flagged: [], aside: 0, takenBack: 1 },
        'the token was spent by the take-back (the node earned nothing), the node was not caught',
      );
      assert.ok(wallet.balance > start - proofs.reduce((t, p) => t + Number(p.amount), 0), `the token's value is back, less fees (${start} -> ${wallet.balance})`);
    } finally {
      for (const n of ns) await n.close();
      await new Promise((r) => proxy.server.close(r));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('a node holds at most maxHeld lookups at once: past it, it refuses at once, small, the token not redeemed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-dsr-held-'));
    let held!: () => void;
    const firstHeld = new Promise<void>((r) => (held = r));
    const { built, ns } = await nodes(root, 1, MINT, { maxHeld: 1, answerMs: 1500, paid: () => held() });
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(10);
      const body = JSON.stringify({ terms: ['fractal'], words: [['fractal', false]], limit: 20 });
      const ask = async () => {
        const { token } = await wallet.pay(1);
        const t0 = performance.now();
        const res = await fetch(`${ns[0]!.url}/dsearch/${built.manifestSha}/lookup`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cashu': token }, body: body + ' '.repeat(LOOKUP_BYTES - body.length) });
        const bytes = (await res.arrayBuffer()).byteLength;
        return { status: res.status, bytes, ms: performance.now() - t0, token };
      };
      const first = ask();
      await firstHeld; // paid, and held for 1.5 s from now
      const second = await ask();
      const one = await first;
      const states = (await wallet.wallet.checkProofsStates(wallet.wallet.decodeToken(second.token).proofs)).map((s) => s.state);
      assert.deepEqual(
        { first: [one.status, one.bytes], second: [second.status, second.bytes < 1024, second.ms < one.ms], states, busy: ns[0]!.stats.busy },
        { first: [200, built.manifest.answer], second: [503, true, true], states: states.map(() => 'UNSPENT'), busy: 1 },
        `second lookup: ${second.status}, ${second.bytes} bytes after ${Math.round(second.ms)} ms`,
      );
    } finally {
      for (const n of ns) await n.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('dsearch refusals: an index of an earlier form', () => {
  const cat = catalogue(40, 5);
  const built = buildIndex(cat.videos, cat.names, BUILD);
  /** Signed by its publisher and served as it is, by a node that refuses every lookup. */
  const serve = (m: Manifest) => {
    const sha = sha256Hex(manifestBytes(m));
    const ev = indexEvent('videos', m, newSk());
    const url = 'http://node.invalid';
    const offer: NodeOffer = { url, pubkey: newSk(), name: url, mint: 'http://mint.invalid', unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: [sha], event: {} as NostrEvent };
    const asked: string[] = [];
    const f = (async (input: RequestInfo | URL) => {
      const p = new URL(String(input)).pathname;
      asked.push(p);
      if (p === '/dsearch/info') return Response.json({ indexes: [{ x: sha, packs: m.packs.map((x) => x[0]) }] });
      if (p === `/dsearch/${sha}/manifest`) return new Response(manifestBytes(m));
      return new Response(' '.repeat(m.answer), { status: 503 });
    }) as typeof fetch;
    const wallet = { pay: async (n: number) => ({ token: `cashuBfake${'A'.repeat(300)}`, cost: n, refund: async () => true }) };
    return { c: new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [offer], wallet, mode: 'query', fetch: f }), asked };
  };

  for (const [label, m] of [
    ['manifest v2', { ...built.manifest, v: 2 }],
    ['tokenizer ppk-tokens-2', { ...built.manifest, tokenizer: 'ppk-tokens-2' }],
  ] as const) {
    it(`a signed index of another form (${label}) is not searched, and nobody is blamed for it`, async () => {
      const { c, asked } = serve(m as unknown as Manifest);
      const e = await c.search('fractal').then(() => undefined, (x: Error) => x);
      assert.match(e?.message ?? 'searched', /built by another version/);
      assert.deepEqual([...c.flagged.keys()], [], 'no node caught');
      assert.deepEqual(asked.filter((p) => p.endsWith('/lookup')), [], 'no lookup sent');
    });
  }

  it('an update does not start from an index of another form', () => {
    for (const previous of [{ ...built, manifest: { ...built.manifest, v: 2 } }, { ...built, manifest: { ...built.manifest, tokenizer: 'ppk-tokens-2' } }] as unknown as BuiltIndex[])
      assert.throws(() => buildIndex(cat.videos, cat.names, { ...BUILD, previous, createdAt: BUILD.createdAt! + 1 } as BuildOptions), /build the index anew/);
    assert.equal(built.manifest.v, 3);
    assert.equal(built.manifest.tokenizer, TOKENIZER);
  });
});
