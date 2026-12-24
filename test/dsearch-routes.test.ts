/**
 * Distributed search through OHTTP relays that search nodes run for each
 * other (docs/DISTRIBUTED_SEARCH.md, "The OHTTP baseline in depth").
 *
 * - A node can relay for other nodes: as a relay it sees the searcher's
 *   address and no words; the node asked sees the words and no address.
 * - The client never sends a search through a relay of the node's own
 *   operator (the same key, a declared family, the same host), and sends
 *   nothing when only such a route exists.
 * - Relays are paid by the nodes they bring paid requests to, in batches by
 *   channel: nothing a relay is paid carries anything from the searcher.
 * - Collusion, measured with the linkability model (test/linkability-model.ts):
 *   three operators each run a node and a relay; three devices search; what
 *   can each operator, and each pair of operators, link and expose (the
 *   searcher's address joined to their words, by timing)? Four ways of
 *   choosing routes: one operator's relay and node (nothing stops today's
 *   client), a fixed pair of two operators, a guard relay with the node
 *   chosen per search, and both chosen per search.
 *
 * Every node, relay and device has its own loopback address (127.0.0.21–23
 * for the operators, .31–.33 for the devices), so the addresses each party
 * records are real. Needs the local test mint.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { GATEWAY_PATH, OhttpClient, pinScope, pinsFromTags } from '../src/lib/ohttp.ts';
import { buildIndex, indexEvent, parseIndexEvent, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { DSearchClient, parseNodeOffer, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { Router, relayOf, sameOperator, type RelayOffer, type RoutePolicy } from '../src/tube/dsearch/routes.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { links, type Ev } from './linkability-model.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
type Node = Awaited<ReturnType<typeof startSearchNode>>;
/** A seeded generator, so each run chooses the same routes. */
const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
};

/** A fetch that connects from `address`: one device's side of the relay hop. */
const fetchFrom =
  (address: string): typeof fetch =>
  async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
    return new Promise<Response>((resolve, reject) => {
      const r = httpRequest(req.url, { method: req.method, headers: Object.fromEntries(req.headers), localAddress: address }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
      });
      r.on('error', reject);
      r.end(body);
    });
  };

/** What a relay recorded: the address it came from, the gateway, when it arrived and when it was answered. */
interface RelayRec { op: string; from?: string; gateway: string; arrived: number; done: number; bytes: string; tag?: string }
/** What a node's handler recorded. */
interface NodeRec { op: string; at: number; path: string; body: string; headers: string; address?: string; tag?: string }

describe('distributed search through relays the nodes run (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const cat = catalogue(60, 5);
  let index: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  const OPS = ['A', 'B', 'C'] as const;
  const HOST: Record<string, string> & { A: string } = { A: '127.0.0.21', B: '127.0.0.22', C: '127.0.0.23' };
  const nodes = new Map<string, Node>();
  const offers = new Map<string, NodeOffer>();
  const relayRecs: RelayRec[] = [];
  const nodeRecs: NodeRec[] = [];
  /** Ground truth: the activity running now (activities run one at a time). */
  let current: string | undefined;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-routes-'));
    index = buildIndex(cat.videos, cat.names, { termShardBytes: 1024, docsPerShard: 8, packBytes: 24 * 1024 });
    event = indexEvent('videos', index.manifest, newSk());
    const funder = await ViewerWallet.open(MINT);
    await funder.topUp(200);
    for (const op of OPS) {
      const n = await startSearchNode({
        name: op, dir: join(root, op), host: HOST[op], nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT,
        prices: { lookup: 2, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 },
        answerMs: 0, // (the fixed answer time is test/dsearch-privacy.test.ts's; here only routes matter)
        relay: {},
        relayShare: 0.5,
        relayInspect: (e) => relayRecs.push({ op, from: e.remoteAddress, gateway: e.gateway, arrived: e.arrived, done: performance.now(), bytes: Buffer.from(e.request).toString('latin1'), tag: current }),
        inspect: (r) => {
          if (r.path.startsWith('/dsearch/') && r.path !== '/dsearch/serve') nodeRecs.push({ op, at: performance.now(), path: r.path, body: r.body, headers: JSON.stringify(r.headers), address: r.address, tag: current });
        },
      });
      nodes.set(op, n);
      await new IndexFunder({ payer: await ChannelPayer.load(funder), index, event }).place(n.url);
      offers.set(op, parseNodeOffer(await n.offer())!);
    }
  });
  after(async () => {
    for (const n of nodes.values()) await n.close();
    await rm(root, { recursive: true, force: true });
  });

  /** OHTTP through `relay`, from `address`, with every node's gateway key from its signed offer. */
  function through(relay: string, address: string): typeof fetch {
    const keys = Object.fromEntries([...offers.values()].map((o) => [`${o.url}${GATEWAY_PATH}`, pinsFromTags(o.event.tags, pinScope(o.event)).get(o.url)!]));
    const c = new OhttpClient({ relay, fetch: fetchFrom(address), keys, check: 'off' });
    return c.fetch.bind(c);
  }
  const relays = () => OPS.map((op) => relayOf(offers.get(op)!)!);

  it("a node's offer names the relay it runs; through it, the node asked sees the words and not the address, and the relay the address and not the words", async () => {
    for (const op of OPS) assert.ok(relayOf(offers.get(op)!), `node ${op} offers a relay`);
    const a = relayOf(offers.get('A')!)!;
    assert.equal(new URL(a.url).hostname, HOST.A, "on its node's own address");
    relayRecs.length = nodeRecs.length = 0;
    const me = '127.0.0.31';
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(20);
    const c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offers.get('B')!], wallet, mode: 'query', fetch: through(a.url, me) });
    assert.ok((await c.search('piano lesson')).hits.length > 0);
    assert.ok(relayRecs.length > 0 && relayRecs.every((r) => r.op === 'A' && r.from === me), "A relayed, and saw the searcher's address");
    assert.ok(!relayRecs.some((r) => /piano|lesson/.test(r.bytes)), 'and no words');
    const atB = nodeRecs.filter((r) => r.op === 'B');
    assert.ok(atB.some((r) => r.body.includes('piano') && r.body.includes('lesson')), 'B read the words');
    assert.ok(atB.every((r) => r.address !== me && !r.headers.includes(me)), "B never saw the searcher's address");
  });

  it('the client never routes a search through a relay of the operator of the node it asks, and sends nothing when no other route exists', () => {
    const fake = (pubkey: string, url: string, family: string[] = [], relay?: string): NodeOffer =>
      ({ url, pubkey, name: url, mint: MINT, unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: ['x'], event: { tags: [...(relay ? [['relay', relay]] : []), ...(family.length ? [['family', ...family]] : [])] } as never });
    const [k1, k2, k3, k4] = [newSk(), newSk(), newSk(), newSk()] as [string, string, string, string]; // (stand-ins for public keys)
    const n1 = fake(k1, 'http://10.0.0.1:80', [], 'http://10.0.0.1:81');
    const n2 = fake(k2, 'http://10.0.0.2:80', [k3], 'http://10.0.0.2:81');
    const n3 = fake(k3, 'http://10.0.0.3:80', [], 'http://10.0.0.3:81'); // n2 declares n3 as its family
    const n4 = fake(k4, 'http://10.0.0.1:90', [], 'http://10.0.0.4:81'); // another key, but on n1's host
    const rs = [n1, n2, n3, n4].map((n) => relayOf(n)!);
    assert.ok(sameOperator(rs[0]!, n1), 'the same key');
    assert.ok(sameOperator(rs[1]!, n3) && sameOperator(rs[2]!, n2), 'a declared family, either way');
    assert.ok(sameOperator(rs[0]!, n4), 'the same host');
    assert.ok(!sameOperator(rs[0]!, n2));
    for (const policy of ['guard', 'spread'] as RoutePolicy[])
      for (let seed = 1; seed <= 20; seed++) {
        const r = new Router({ relays: rs, policy, random: rng(seed), fetchVia: () => fetch });
        for (let s = 0; s < 5; s++) {
          r.begin();
          const plan = r.order([n1, n2, n3, n4]);
          for (const n of plan) assert.ok(!sameOperator(r.relayFor(n)!, n), `${policy}: ${n.url} through ${r.relayFor(n)?.url}`);
          assert.ok(plan.length > 0);
        }
      }
    // Only n1's own relay: no route to n1 at all (not direct, not through itself).
    const only = new Router({ relays: [rs[0]!], policy: 'spread', random: rng(1), fetchVia: () => fetch });
    only.begin();
    assert.deepEqual(only.order([n1]).map((n) => n.url), []);
    assert.equal(only.relayFor(n1), undefined);
  });

  it('a relay is paid by the nodes it brings paid searches to, in a batch by channel, and nothing it is paid carries anything from the searcher', async () => {
    const [A, B] = [nodes.get('A')!, nodes.get('B')!];
    const a = relayOf(offers.get('A')!)!;
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(30);
    const tokens: string[] = [];
    const spy = { pay: async (n: number) => { const p = await wallet.pay(n); tokens.push(p.token); return p; } };
    const c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offers.get('B')!], wallet: spy, mode: 'query', fetch: through(a.url, '127.0.0.32') });
    for (const q of ['fractal', 'piano', 'chess opening']) await c.search(q);
    assert.ok((B.relayCredits().get(HOST.A) ?? 0) >= 3, `B owes A for the paid searches A brought: ${[...B.relayCredits()]}`);
    await B.purse.topUp(100); // (its earnings would do; topped up so the channel can open at once: every channel is 16 keys' worth, here 64 sat and its fees)
    nodeRecs.length = 0;
    const paid = await B.settleRelays([...offers.values()]);
    assert.deepEqual(paid.map((p) => p.relay), [a.url]);
    assert.ok(A.stats.relayEarned >= 3, `A was paid: ${A.stats.relayEarned}`);
    assert.ok((B.relayCredits().get(HOST.A) ?? 0) < 1, 'and the debt is cleared (but for a fraction of a sat)');
    const settlement = nodeRecs.filter((r) => r.op === 'A');
    assert.ok(settlement.length > 0, 'the settlement was recorded at A');
    for (const r of settlement) {
      assert.ok(r.address !== '127.0.0.32', "not from the searcher's address");
      for (const t of tokens) assert.ok(!r.headers.includes(t.slice(10, 60)) && !r.body.includes(t.slice(10, 60)), 'no token of the searcher');
      assert.ok(!/fractal|piano|chess/.test(r.body + r.path + r.headers), 'no words');
    }
  });

  it("a node short of funds for one relay's channel still pays the others in the batch, and keeps what it owes that one", async () => {
    const C = nodes.get('C')!;
    const [a, b] = [relayOf(offers.get('A')!)!, relayOf(offers.get('B')!)!];
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(120);
    // C comes to owe B's relay at least 7 sat (a channel of 16 times that: 112), then A's relay a little (a channel of 64).
    const viaB = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offers.get('C')!], wallet, mode: 'query', fetch: through(b.url, '127.0.0.33') });
    const words = ['fractal', 'piano', 'chess opening', 'river', 'garden', 'violin', 'harbour', 'comet', 'lantern', 'meadow'];
    for (let i = 0; (C.relayCredits().get(HOST.B!) ?? 0) < 7 && i < 30; i++) await viaB.search(words[i % words.length]!);
    const viaA = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offers.get('C')!], wallet, mode: 'query', fetch: through(a.url, '127.0.0.33') });
    await viaA.search('piano');
    const owedB = C.relayCredits().get(HOST.B!) ?? 0;
    const owedA = C.relayCredits().get(HOST.A) ?? 0;
    assert.ok(owedB >= 7 && owedB < 30 && owedA >= 1 && owedA < 4, `owed: ${[...C.relayCredits()]}`);
    // C's purse holds enough for A's channel, not for B's.
    if (C.purse.balance < 90) await C.purse.topUp(90 - C.purse.balance);
    assert.ok(C.purse.balance < 16 * 7, `C holds ${C.purse.balance}`);
    const paid = await C.settleRelays([...offers.values()]);
    assert.deepEqual(paid.map((p) => p.relay), [a.url], "A's relay is paid; B's, first in the batch, could not be");
    assert.equal(C.relayCredits().get(HOST.B!), owedB, "what C owes B's relay waits for the next batch");
    assert.ok((C.relayCredits().get(HOST.A) ?? 0) < 1);
  });

  // ---------------------------------------------------------------- collusion, measured

  const SEARCHES: Record<string, string[]> = {
    me: ['piano', 'piano lesson', 'fractal', 'sourdough', 'sourdough bread', 'orbit'],
    c1: ['piano', 'fractal', 'jazz guitar', 'chess', 'garden', 'bike repair'],
    c2: ['piano lesson', 'retro', 'quantum', 'calm river', 'chess opening', 'bread'],
  };
  const ADDR: Record<string, string> = { me: '127.0.0.31', c1: '127.0.0.32', c2: '127.0.0.33' };
  const SEED: Record<string, number> = { me: 11, c1: 12, c2: 13 };
  type Policy = 'one-operator' | 'fixed-pair' | RoutePolicy;

  async function scenario(policy: Policy) {
    relayRecs.length = nodeRecs.length = 0;
    const route: Record<string, { relay: string; node: string }[]> = {};
    for (const [dev, qs] of Object.entries(SEARCHES)) {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const all = OPS.map((op) => offers.get(op)!);
      let c: DSearchClient;
      if (policy === 'one-operator') c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offers.get('A')!], wallet, mode: 'query', fetch: through(relayOf(offers.get('A')!)!.url, ADDR[dev]!) });
      else if (policy === 'fixed-pair') c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offers.get('B')!], wallet, mode: 'query', fetch: through(relayOf(offers.get('A')!)!.url, ADDR[dev]!) });
      else {
        const router = new Router({ relays: relays(), policy, random: rng(SEED[dev]!), fetchVia: (r: RelayOffer) => through(r.url, ADDR[dev]!) });
        c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: all, wallet, mode: 'query', router });
      }
      for (let i = 0; i < qs.length; i++) {
        current = dev === 'me' ? `S${i + 1}` : `${dev}:S${i + 1}`;
        await c.search(qs[i]!);
      }
      current = undefined;
    }
    return analyse();
  }

  /**
   * The colluders' timing join: a node's request belongs to the relay request
   * to that node's gateway that was in flight when it arrived (if exactly one).
   */
  function timingJoin(r: RelayRec[], n: NodeRec[]) {
    const out = new Map<NodeRec, RelayRec>();
    for (const x of n) {
      const gw = `${nodes.get(x.op)!.url}${GATEWAY_PATH}`;
      const cands = r.filter((y) => y.gateway === gw && y.arrived <= x.at && x.at <= y.done);
      if (cands.length === 1) out.set(x, cands[0]!);
    }
    return out;
  }

  function analyse() {
    // Every record as the linkability model's events: relays see an address, nodes the (normalised) words.
    const evs: Ev[] = [];
    const wordsOf = (body: string) => {
      try {
        const b = JSON.parse(body) as { terms?: string[] };
        return (b.terms ?? []).map((t) => `word:${t}`);
      } catch {
        return [];
      }
    };
    // The node also receives the numbers of the documents asked for (the results).
    const docsOf = (body: string) => {
      try {
        return ((JSON.parse(body) as { nos?: number[] }).nos ?? []).map((n) => `doc:${n}`);
      } catch {
        return [];
      }
    };
    for (const r of relayRecs) evs.push({ to: `relay-${r.op}` as never, by: 'viewer', tag: r.tag, t: r.arrived, what: 'POST /relay', ids: [`addr:${r.from}`], features: [] });
    for (const n of nodeRecs) evs.push({ to: `search-${n.op}` as never, by: 'viewer', tag: n.tag, t: n.at, what: n.path.replace(/[0-9a-f]{64}/, ':x'), ids: [...wordsOf(n.body), ...docsOf(n.body)], features: [] });
    const joined = timingJoin(relayRecs, nodeRecs);
    const correct = [...joined].filter(([n, r]) => n.tag === r.tag).length;
    const views: string[] = [];
    for (const x of OPS) views.push(`relay-${x}`, `search-${x}`, `relay-${x}+search-${x}`);
    for (const [x, y] of [['A', 'B'], ['A', 'C'], ['B', 'C']] as const) views.push(`relay-${x}+search-${x}+relay-${y}+search-${y}`);
    const out: Record<string, { pairs: number; exposed: string[] }> = {};
    for (const v of views) {
      const who = v.split('+');
      const pairs = links(evs, v).size;
      // Exposed: a search of "me" whose words reached a node in the view, joined by timing to a relay in the view that saw its address.
      const exposed = new Set<string>();
      for (const [n, r] of joined) if (who.includes(`search-${n.op}`) && who.includes(`relay-${r.op}`) && n.tag && !n.tag.includes(':') && wordsOf(n.body).length) exposed.add(n.tag);
      out[v] = { pairs, exposed: [...exposed].sort() };
    }
    return { out, join: { nodeRequests: nodeRecs.length, joined: joined.size, correct } };
  }

  const results = new Map<Policy, ReturnType<typeof analyse>>();
  const single = (r: ReturnType<typeof analyse>) => OPS.flatMap((x) => [`relay-${x}`, `search-${x}`, `relay-${x}+search-${x}`]).map((v) => r.out[v]!);

  it("collusion: one operator's relay and node (nothing stops today's client) see every search with the searcher's address, joined by timing", async () => {
    const r = await scenario('one-operator');
    results.set('one-operator', r);
    assert.equal(r.join.correct, r.join.joined, 'the timing join is never wrong here');
    assert.ok(r.join.joined >= r.join.nodeRequests * 0.9, `and finds nearly every request: ${JSON.stringify(r.join)}`);
    assert.deepEqual(r.out['relay-A+search-A']!.exposed, ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
    assert.equal(r.out['relay-A+search-A']!.pairs, 15, 'all six linked to each other');
  });

  it('collusion: a fixed pair of two operators exposes nothing to either alone; the relay alone links every search by address; together they see everything', async () => {
    const r = await scenario('fixed-pair');
    results.set('fixed-pair', r);
    for (const v of single(r)) assert.deepEqual(v.exposed, []);
    assert.equal(r.out['relay-A']!.pairs, 15, 'the relay links all six by address (without their words)');
    assert.ok(r.out['search-B']!.pairs < 15, 'the node alone links only searches sharing a word nobody else searched');
    assert.equal(r.out['relay-A+search-A+relay-B+search-B']!.exposed.length, 6);
  });

  for (const policy of ['guard', 'spread'] as RoutePolicy[])
    it(`collusion, routes chosen per search ('${policy}'): no single operator ever has both ends of a search; two colluding operators see a share`, async () => {
      const r = await scenario(policy);
      results.set(policy, r);
      for (const v of single(r)) assert.deepEqual(v.exposed, [], `no single operator joins address and words (${JSON.stringify(r.out)})`);
      const pairs = OPS.flatMap((x) => OPS.filter((y) => y > x).map((y) => r.out[`relay-${x}+search-${x}+relay-${y}+search-${y}`]!.exposed.length));
      assert.ok(pairs.every((k) => k < 6), `no two operators see every search: ${pairs}`);
    });

  it('(the table, for docs/DISTRIBUTED_SEARCH.md)', () => {
    const rows: string[] = [];
    for (const [p, r] of results) {
      const exp = (v: string) => r.out[v]!.exposed.length;
      const worstSingle = Math.max(...single(r).map((v) => v.exposed.length));
      const twoOps = [['A', 'B'], ['A', 'C'], ['B', 'C']].map(([x, y]) => exp(`relay-${x}+search-${x}+relay-${y}+search-${y}`));
      const relayLinks = OPS.map((x) => r.out[`relay-${x}`]!.pairs);
      const nodeLinks = OPS.map((x) => r.out[`search-${x}`]!.pairs);
      rows.push(`| ${p} | ${worstSingle} of 6 | ${twoOps.join(', ')} | ${relayLinks.join(', ')} | ${nodeLinks.join(', ')} |`);
    }
    console.log(['| routes | exposed to one operator (worst) | exposed to two operators (AB, AC, BC) | pairs linked by relay A, B, C | pairs linked by node A, B, C |', '|---|---|---|---|---|', ...rows].join('\n'));
  });
});
