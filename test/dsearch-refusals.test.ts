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
 *   not start from one: the publisher is not blamed for what an earlier build made;
 * - (review-dec4) a lookup that gets no answer changes nothing the relay can see in later
 *   searches; its token is taken back, and no token goes twice (a node could link the lookups it
 *   came with); a token PENDING after a node had it counts as kept, and is checked
 *   again (a later "spent" is the node's unless a take-back between may have done it: TakeBack's
 *   `unsure` without `idle`); a refusal held does not take a paid lookup's place, and a token that does not decode
 *   is refused at once and small.
 * The assertions count requests, bytes, states at the mint and flags, not wall-clock time (but for
 * the hold, which is a lower bound).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { getEncodedToken, type Proof } from '@cashu/cashu-ts';
import type { AddressInfo } from 'node:net';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import type { NostrEvent } from '../src/tube/nostr.ts';
import { TOKENIZER, buildIndex, indexEvent, manifestBytes, parseIndexEvent, sha256Hex, type BuildOptions, type BuiltIndex, type Manifest } from '../src/tube/dsearch/index.ts';
import { DSearchClient, LOOKUP_BYTES, TAKE_BACK_AGAIN_MS, parseNodeOffer, type NodeOffer, type SearchWallet } from '../src/tube/dsearch/client.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet, type TakeBack } from '../src/lib/viewer-wallet.ts';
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

describe('dsearch refusals: no answer, and PENDING tokens (review-dec4 7, 12, plausible; needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a node whose lookups get no answer is asked as before, a new token each time, each taken back: never a token twice, nothing new for the relay', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-dsr-silent-'));
    const { ev, ns, offers } = await nodes(root, 2, MINT);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const before = wallet.balance;
      // The relay loses every lookup to node 0 (it never reaches it); what it sees: which node each lookup goes to.
      const seen: { node: number; token: string }[] = [];
      const relay = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const i = offers.findIndex((o) => o.url === u.origin);
        if (u.pathname.endsWith('/lookup')) {
          seen.push({ node: i, token: new Headers(init?.headers).get('X-Cashu') ?? '' });
          if (i === 0) throw new TypeError('fetch failed (lost on the way)');
        }
        return fetch(input, init);
      }) as typeof fetch;
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: offers, wallet, mode: 'query', fetch: relay });
      const queries = ['fractal', 'retro', 'jazz', 'chess', 'piano'];
      for (const q of queries) await c.search(q);
      const toSilent = seen.filter((x) => x.node === 0).map((x) => x.token);
      const tokens = [...new Set(toSilent)];
      const sent = seen.map((x) => x.token);
      assert.deepEqual(
        { order: seen.map((x) => x.node), tokensToSilent: tokens.length, sentTwice: sent.filter((x, i) => sent.indexOf(x) !== i).length, flagged: [...c.flagged.keys()] },
        { order: queries.flatMap(() => [0, 1]), tokensToSilent: queries.length, sentTwice: 0, flagged: [] },
        'every search asks node 0 first, as every session does, each time with a new token',
      );
      // Each token to node 0 was taken back (spent by that take-back, not by the node): a fee per search.
      assert.equal(c.stats.takenBack, queries.length);
      for (const tk of tokens) {
        const proofs = wallet.wallet.decodeToken(tk).proofs;
        assert.deepEqual((await wallet.wallet.checkProofsStates(proofs)).map((x) => x.state), proofs.map(() => 'SPENT'));
      }
      assert.equal(ns[0]!.stats.earned, 0);
      // The cost: against the same searches in a session where every lookup is answered.
      const plain = await ViewerWallet.open(MINT);
      await plain.topUp(20);
      const plainBefore = plain.balance;
      const p = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: offers, wallet: plain, mode: 'query' });
      for (const q of queries) await p.search(q);
      const silent = before - wallet.balance;
      const answered = plainBefore - plain.balance;
      t.diagnostic(`${queries.length} searches cost ${silent} sat with node 0 silent, ${answered} sat with every lookup answered: ${((silent - answered) / queries.length).toFixed(1)} sat more a search`);
    } finally {
      for (const n of ns) await n.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a node whose info page got no answer is still asked, in the same order (the relay cannot leave it out of a session)", async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-dsr-info-'));
    const { ev, ns, offers, lookups } = await nodes(root, 2, MINT);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(10);
      // The relay loses this session's one request for node 0's info page.
      const relay = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.origin === offers[0]!.url && u.pathname === '/dsearch/info') throw new TypeError('fetch failed (lost on the way)');
        return fetch(input, init);
      }) as typeof fetch;
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: offers, wallet, mode: 'query', fetch: relay });
      for (const q of ['fractal', 'retro']) await c.search(q);
      assert.deepEqual([lookups(0).length, lookups(1).length], [2, 0], 'both searches asked node 0 first, as every session does');
    } finally {
      for (const n of ns) await n.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('a refusal held does not take a paid lookup\'s place; a token that does not decode is refused at once, small', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-dsr-place-'));
    const { built, ns } = await nodes(root, 1, MINT, { maxHeld: 1, answerMs: 1500 });
    try {
      const url = `${ns[0]!.url}/dsearch/${built.manifestSha}/lookup`;
      const body = JSON.stringify({ terms: ['fractal'], words: [['fractal', false]], limit: 20 });
      const ask = async (token: string) => {
        const t0 = performance.now();
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cashu': token }, body: body + ' '.repeat(LOOKUP_BYTES - body.length) });
        return { status: res.status, bytes: (await res.arrayBuffer()).byteLength, ms: performance.now() - t0 };
      };
      // A token of this mint's keyset that the mint never signed, worth too little: refused, padded and held.
      const keyset = ((await (await fetch(`${MINT}/v1/keysets`)).json()) as { keysets: { id: string; unit: string; active: boolean }[] }).keysets.find((k) => k.unit === 'sat' && k.active)!.id;
      const little = getEncodedToken({ mint: MINT, unit: 'sat', proofs: [{ id: keyset, amount: 1 as unknown as Proof['amount'], secret: 'c'.repeat(64), C: `02${'33'.repeat(32)}` }] });
      const refused = ask(little);
      // Refused (too little: no mint asked), and now held.
      for (const t0 = Date.now(); ns[0]!.stats.refused < 1 && Date.now() - t0 < 10_000; ) await new Promise((r) => setTimeout(r, 10));
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(10);
      const paid = await ask((await wallet.pay(1)).token);
      const junk = await ask('cashuBnot-a-token');
      const r = await refused;
      assert.deepEqual(
        { refused: [r.status, r.bytes], paid: [paid.status, paid.bytes], junk: [junk.status, junk.bytes < 1024, junk.ms < r.ms], busy: ns[0]!.stats.busy },
        { refused: [400, built.manifest.answer], paid: [200, built.manifest.answer], junk: [400, true, true], busy: 0 },
        `junk token: ${junk.status}, ${junk.bytes} bytes after ${Math.round(junk.ms)} ms`,
      );
    } finally {
      for (const n of ns) await n.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('dsearch refusals: a token PENDING after the node had it (review-dec4, plausible)', () => {
  const cat = catalogue(40, 5);
  const built = buildIndex(cat.videos, cat.names, BUILD);
  const ev = indexEvent('videos', built.manifest, newSk());
  /** Nodes that refuse every lookup (503), or give no answer; the wallet's take-backs and states as scripted. */
  const setup = (how: 'refuse' | 'silent', takeBacks: (TakeBack | 'PENDING')[]) => {
    const url = 'http://node.invalid';
    const offer: NodeOffer = { url, pubkey: newSk(), name: url, mint: 'http://mint.invalid', unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: [built.manifestSha], event: {} as NostrEvent };
    let lookups = 0;
    const f = (async (input: RequestInfo | URL) => {
      const p = new URL(String(input)).pathname;
      if (p === '/dsearch/info') return Response.json({ indexes: [{ x: built.manifestSha, packs: built.manifest.packs.map((x) => x[0]) }] });
      if (p.endsWith('/manifest')) return new Response(manifestBytes(built.manifest));
      lookups++;
      if (how === 'silent') throw new TypeError('fetch failed');
      return new Response(' '.repeat(built.manifest.answer), { status: 503 });
    }) as typeof fetch;
    // Every token's take-back answers from the script, in turn.
    let k = 0;
    const wallet: SearchWallet = {
      pay: async (n: number) => ({
        token: `cashuBfake${k}`, cost: n, refund: async () => false,
        takeBack: async (): Promise<TakeBack> => {
          const r = takeBacks[Math.min(k++, takeBacks.length - 1)]!;
          return r === 'PENDING' ? { unsure: 'an input is PENDING', idle: true, pending: true } : r;
        },
      }),
    };
    const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [offer], wallet, mode: 'query', fetch: f });
    return { c, url, lookups: () => lookups };
  };

  it('refused, its token PENDING, then spent: the node is caught once the mint says so', async () => {
    const { c, url, lookups } = setup('refuse', ['PENDING', { spent: true }]);
    await assert.rejects(c.search('fractal'));
    assert.deepEqual([...c.flagged.keys()], [], 'not yet: PENDING may still come back');
    const t0 = Date.now();
    while (!c.flagged.has(url) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 100));
    assert.ok(c.flagged.has(url), 'caught once its PENDING token was spent');
    await assert.rejects(c.search('retro'));
    assert.equal(lookups(), 1, 'and not asked again');
  });

  /** The checks again, every 20 ms rather than from 2 s on, for `f`. */
  const quick = async (f: () => Promise<void>) => {
    const was = TAKE_BACK_AGAIN_MS.splice(0, TAKE_BACK_AGAIN_MS.length, ...TAKE_BACK_AGAIN_MS.map(() => 20));
    try {
      await f();
    } finally {
      TAKE_BACK_AGAIN_MS.splice(0, TAKE_BACK_AGAIN_MS.length, ...was);
    }
  };

  it('refused, PENDING, a take-back between that did nothing (idle), then spent: the node is caught', () =>
    quick(async () => {
      const { c, url } = setup('refuse', ['PENDING', { unsure: 'refused: nothing signed', idle: true }, { spent: true }]);
      await assert.rejects(c.search('fractal'));
      const t0 = Date.now();
      while (c.stats.aside > 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
      assert.equal(c.stats.aside, 0, 'checked to the end');
      assert.ok(c.flagged.has(url), 'a take-back that did nothing cannot have spent it: the node did');
    }));

  it('refused, PENDING, a take-back between the mint could not settle, then spent: not caught (it may be that take-back)', () =>
    quick(async () => {
      const { c, url } = setup('refuse', ['PENDING', { unsure: 'the mint did not answer' }, { spent: true }]);
      await assert.rejects(c.search('fractal'));
      const t0 = Date.now();
      while (c.stats.aside > 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
      assert.equal(c.stats.aside, 0, 'checked to the end');
      assert.deepEqual([...c.flagged.keys()], [], 'perhaps spent by our own take-back, its answer lost');
    }));

  it('no answer, its token PENDING: counted as kept; the second catches the node', async () => {
    const { c, url, lookups } = setup('silent', ['PENDING']);
    await assert.rejects(c.search('fractal'));
    assert.deepEqual([...c.flagged.keys()], [], 'one PENDING token: counted, not caught');
    await assert.rejects(c.search('retro'));
    assert.ok(c.flagged.has(url), `caught at the second (${lookups()} lookups)`);
    assert.equal(lookups(), 2);
  });
});
