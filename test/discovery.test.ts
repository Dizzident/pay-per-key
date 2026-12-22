import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { KIND, POW, RelayPool, now, parseVideo, pubkeyOf, seedOfferEvent, sign, signWithPow, videoEvent, type Filter, type VideoInfo } from '../src/tube/nostr.ts';
import { curationEvent, curationTemplate, curatorCommission, isVideoAddress, latestLists, parseCuration } from '../src/tube/curation.ts';
import { BROAD_LIMIT, broadFilters, gatherCandidates, popularity, recommend, tagAffinity, type Candidates, type Signals } from '../src/tube/discovery.ts';
import { LocalIndex, tokens } from '../src/tube/search-index.ts';
import { startRelay } from '../src/tube/relay.ts';
import { relayWritePolicy, type SitePolicy } from '../src/tube/site.ts';
import { HISTORY_MAX, KEEP_HISTORY_BY_DEFAULT, LocalState, type KV } from '../src/web/tube/local-state.ts';

const newSk = () => bytesToHex(generateSecretKey());
const hex = (n: number) => n.toString(16).padStart(64, '0');
const DAY = 86_400;

function video(sk: string, o: { d: string; title: string; tags: string[]; summary?: string; ageDays?: number; sha?: string; commission?: { max: number; sites?: string[] } }): VideoInfo {
  const t = now() - Math.round((o.ageDays ?? 1) * DAY);
  const ev = sign(
    {
      ...videoEvent({
        contentId: o.d, title: o.title, summary: o.summary ?? '', hashtags: o.tags, duration: 30, manifestSha256: o.sha ?? hex(Math.floor(Math.random() * 1e9)),
        manifestUrls: ['http://m/x.json'], thumbnailUrls: [], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://k', mint: 'http://mint', commission: o.commission, publishedAt: t,
      }),
      created_at: t,
    },
    sk,
  );
  return parseVideo(ev)!;
}

const memKV = (): KV & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};

// ------------------------------------------------------------------ NIP-51 lists

test('curator lists: NIP-51 video curation sets, parsed and checked', () => {
  const sk = newSk();
  const a1 = `${KIND.video}:${hex(1)}:one`;
  const a2 = `${KIND.video}:${hex(2)}:two`;
  const ev = curationEvent({ d: 'picks', title: 'My picks', description: 'Good ones', videos: [a1, a2, a1, 'not-an-address', `1:${hex(3)}:x`], commission: 150 }, sk);
  assert.equal(ev.kind, 30005, 'NIP-51 video curation set');
  const l = parseCuration(ev)!;
  assert.equal(l.address, `30005:${pubkeyOf(sk)}:picks`);
  assert.equal(l.title, 'My picks');
  assert.equal(l.description, 'Good ones');
  assert.deepEqual(l.videos, [a1, a2], 'video addresses only, de-duplicated, in order');
  assert.equal(l.commission, 100, 'capped at 100%');
  assert.ok(isVideoAddress(a1) && !isVideoAddress(`${KIND.video}:nothex:x`) && !isVideoAddress(`${KIND.video}:${hex(1)}:`));
  // A list written by another client: `e` tags (NIP-51's form for kind 21 videos), `name` instead of `title`.
  const other = sign({ kind: 30005, content: '', tags: [['d', 'x'], ['name', 'Old style'], ['e', hex(9)], ['e', 'zz']] }, sk);
  assert.deepEqual(parseCuration(other)!.eventIds, [hex(9)]);
  assert.equal(parseCuration(other)!.title, 'Old style');
  // Not a list, or a list of nothing.
  assert.equal(parseCuration(sign({ kind: 30005, content: '', tags: [['d', 'x']] }, sk)), undefined);
  assert.equal(parseCuration(sign({ kind: 30004, content: '', tags: [['d', 'x'], ['a', a1]] }, sk)), undefined);
  assert.equal(parseCuration(sign({ kind: 30005, content: '', tags: [['a', a1]] }, sk)), undefined, 'no d tag');
  // Newest version of each list wins.
  const older = sign({ ...curationTemplate({ d: 'picks', title: 'Old', videos: [a1] }), created_at: ev.created_at - 10 }, sk);
  assert.deepEqual(latestLists([older, ev, other]).map((x) => x.title).sort(), ['My picks', 'Old style']);
});

test('curator commission: what the list asks, capped by the creator, only where the creator allows it', () => {
  const curator = newSk();
  const v = video(newSk(), { d: 'a', title: 'A', tags: [], commission: { max: 10 } });
  const list = parseCuration(curationEvent({ d: 'l', title: 'L', videos: [v.address], commission: 5 }, curator))!;
  assert.equal(curatorCommission(list, v).percent, 5);
  assert.equal(curatorCommission({ ...list, commission: 20 }, v).percent, 10, 'capped by the creator');
  assert.equal(curatorCommission({ ...list, commission: 0 }, v).percent, 0);
  assert.equal(curatorCommission(list, { ...v, commission: { max: 0, sites: [] } }).percent, 0, 'creator allows none');
  assert.equal(curatorCommission(list, { ...v, commission: { max: 10, sites: [hex(7)] } }).percent, 0, 'creator names other referrers');
  assert.equal(curatorCommission(list, { ...v, commission: { max: 10, sites: [pubkeyOf(curator)] } }).percent, 5);
  assert.equal(curatorCommission(list, { ...v, address: `${KIND.video}:${hex(1)}:zz` }).percent, 0, 'not on the list');
});

test("a site's relay stores lists that name a video it carries", () => {
  const carried = `${KIND.video}:${hex(1)}:a`;
  const p: SitePolicy = { name: 'S', tagline: '', accent: '', pubkey: '', topics: {}, creators: { mode: 'open' } };
  const accept = relayWritePolicy(p, (a) => a === carried);
  assert.equal(accept(curationEvent({ d: 'x', title: 'X', videos: [carried] }, newSk())), undefined);
  assert.match(accept(curationEvent({ d: 'x', title: 'X', videos: [`${KIND.video}:${hex(2)}:b`] }, newSk()))!, /only stores lists/);
});

// ------------------------------------------------------------------ ranking

function world() {
  const ada = newSk();
  const pete = newSk();
  const kit = newSk();
  const v = {
    fractal: video(ada, { d: 'fractal', title: 'Fractal', tags: ['math', 'fractals'], ageDays: 10 }),
    life: video(ada, { d: 'life', title: 'Life', tags: ['math', 'cellular-automata'], ageDays: 12 }),
    speedrun: video(pete, { d: 'speedrun', title: 'Speedrun', tags: ['gaming', 'speedrun'], ageDays: 2 }),
    dungeon: video(pete, { d: 'dungeon', title: 'Dungeon', tags: ['gaming', 'procgen'], ageDays: 20 }),
    calm: video(kit, { d: 'calm', title: 'Calm', tags: ['calm'], ageDays: 1 }),
    rule: video(kit, { d: 'rule', title: 'Rule 30', tags: ['math', 'cellular-automata'], ageDays: 30 }),
  };
  const curator = newSk();
  const list = parseCuration(signWithPow(curationTemplate({ d: 'calm', title: 'Wind down', videos: [v.calm.address, v.dungeon.address] }), curator, POW[KIND.videoCuration]!))!;
  const cands: Candidates = { videos: Object.values(v), lists: [list], seeders: new Map(), complete: true, seenOn: new Map(), profiles: [], identityOf: (p) => p };
  return { v, cands, list, ada: pubkeyOf(ada), pete: pubkeyOf(pete) };
}
const none = (): Signals => ({ subs: new Set(), lists: new Set(), history: [] });
const order = (recs: { v: VideoInfo }[]) => recs.map((r) => r.v.d);

test('ranking: with no signals, the same page for everyone (freshness and public popularity)', () => {
  const { cands } = world();
  const a = recommend(cands, none());
  const b = recommend(cands, none());
  assert.deepEqual(order(a), order(b));
  assert.equal(order(a)[0], 'calm', 'newest first when nothing else is known');
  // Seeders selling a video lift it (a costly public signal).
  const withSeeders = { ...cands, seeders: new Map([[cands.videos.find((x) => x.d === 'rule')!.manifestSha256, 3]]) };
  const r = recommend(withSeeders, none());
  assert.equal(order(r)[0], 'rule');
  assert.match(r[0]!.reasons.join(), /3 seeders selling it/);
});

test('ranking: subscriptions, followed lists and watched tags, on this device; watched videos left out', () => {
  const { v, cands, list, ada } = world();
  // Subscribed to Ada: her videos first.
  let r = recommend(cands, { ...none(), subs: new Set([ada]) });
  assert.deepEqual(order(r).slice(0, 2).sort(), ['fractal', 'life']);
  assert.match(r[0]!.reasons[0]!, /creator you subscribe to/);
  // Following a list: its videos rise, and the card goes "through" the list (for crediting the curator).
  r = recommend(cands, { ...none(), lists: new Set([list.address]) });
  assert.deepEqual(order(r).slice(0, 2).sort(), ['calm', 'dungeon']);
  assert.equal(r.find((x) => x.v.d === 'dungeon')!.via?.address, list.address);
  // Watched Life here: it is left out, and other cellular-automata videos rise (tag affinity).
  const history = [{ address: v.life.address, author: v.life.pubkey, tags: v.life.hashtags, at: now() - 3600 }];
  r = recommend(cands, { ...none(), history });
  assert.ok(!order(r).includes('life'), 'already watched');
  assert.equal(order(r)[0], 'rule', 'same tags as what was watched, despite being the oldest');
  assert.match(r[0]!.reasons.join(), /#cellular-automata, #math, which you watch|#math, #cellular-automata, which you watch/);
  // Old history fades (30-day half-life), relative to fresh history.
  const aff = tagAffinity(cands.videos, cands.lists, { ...none(), history: [...history.map((h) => ({ ...h, at: now() - 120 * DAY })), { address: 'x', author: 'y', tags: ['gaming'], at: now() }] }, now());
  assert.ok(aff.get('gaming')! > aff.get('cellular-automata')! * 10);
  assert.equal(aff.has('pay-per-key'), false);
});

test('popularity: from seeders and curators only, and only lists with proof of work count', () => {
  const { v, cands } = world();
  const cheap = parseCuration(curationEvent({ d: 'spam', title: 'Spam', videos: [v.rule.address] }, newSk()))!;
  const pop = popularity({ ...cands, lists: [...cands.lists, cheap, cheap] });
  assert.equal(pop.get(v.calm.address)!.lists, 1);
  assert.equal(pop.get(v.rule.address)!.lists, 0, 'a list without work is free to fake, so it does not count');
});

// ------------------------------------------------------------------ local search

test('local search: every word must match; title over tags over creator over description; accents ignored', () => {
  const sk = newSk();
  const idx = new LocalIndex();
  const vs = [
    video(sk, { d: '1', title: 'Drifting across a Sierpiński fractal', tags: ['math', 'fractals'], summary: 'A self-similar triangle.' }),
    video(sk, { d: '2', title: 'Rule 110, explained badly', tags: ['math', 'cellular-automata'], summary: 'Turing complete, and a fractal of sorts.' }),
    video(newSk(), { d: '3', title: 'Slow gradients', tags: ['calm'], summary: 'Nothing happens.' }),
  ];
  idx.add(vs);
  idx.setName(pubkeyOf(sk), 'Ada Lattice');
  assert.deepEqual(tokens('Sierpiński, ÉTÉ!'), ['sierpinski', 'ete']);
  assert.deepEqual(idx.search('sierpinski').map((h) => h.v.d), ['1']);
  assert.deepEqual(idx.search('fractal').map((h) => h.v.d), ['1', '2'], 'title match outranks description match');
  assert.deepEqual(idx.search('fract math').map((h) => h.v.d), ['1', '2'], 'prefixes, every word');
  assert.deepEqual(idx.search('fractal calm').map((h) => h.v.d), [], 'every word must match');
  assert.deepEqual(idx.search('#calm').map((h) => h.v.d), ['3'], '#word: tags only');
  assert.deepEqual(idx.search('#nothing').map((h) => h.v.d), []);
  assert.deepEqual(idx.search('lattice').map((h) => h.v.d).sort(), ['1', '2'], 'creator names');
  assert.deepEqual(idx.search(''), []);
  // Survives a reload, and knows whether it covers the relays' listing.
  assert.equal(idx.covers(60_000), false);
  idx.add([], { complete: true });
  const back = LocalIndex.fromJSON(JSON.parse(JSON.stringify(idx.toJSON())));
  assert.equal(back.size, 3);
  assert.ok(back.covers(60_000));
  assert.deepEqual(back.search('lattice fractal').map((h) => h.v.d), ['1', '2']);
  // Bounded: keeps the newest.
  const small = new LocalIndex(2);
  small.add([video(sk, { d: 'old', title: 'Old', tags: [], ageDays: 50 }), ...vs.slice(0, 2)]);
  assert.equal(small.size, 2);
  assert.deepEqual(small.search('old'), []);
});

// ------------------------------------------------------------------ local state

test('history: off by default, kept only when chosen, forgotten on request or when turned off', () => {
  const kv = memKV();
  const s = new LocalState(kv);
  assert.equal(KEEP_HISTORY_BY_DEFAULT, false);
  const v = { address: `${KIND.video}:${hex(1)}:a`, pubkey: hex(1), hashtags: ['math'] };
  s.recordWatch(v);
  assert.equal(kv.data.size, 0, 'nothing written while history is off');
  s.setKeepHistory(true);
  s.recordWatch(v);
  s.recordWatch(v);
  assert.equal(s.history().length, 1, 'once per video');
  for (let i = 0; i < HISTORY_MAX + 10; i++) s.recordWatch({ ...v, address: `${KIND.video}:${hex(1)}:${i}` });
  assert.equal(s.history().length, HISTORY_MAX);
  assert.equal(s.history(now() + 91 * DAY).length, 0, 'entries expire after 90 days');
  s.forgetHistory();
  assert.equal(s.history().length, 0);
  s.recordWatch(v);
  s.setKeepHistory(false);
  assert.equal(kv.data.has('tube:history'), false, 'turning it off forgets it');
  assert.equal(s.searchRelays, false, 'search stays local by default');
  assert.equal(s.creditCurators, false, 'curators are credited only if the viewer chooses');
  s.setFollowList('30005:x:y', true);
  assert.deepEqual([...new LocalState(kv).followedLists], ['30005:x:y']);
});

// ------------------------------------------------------------------ privacy of the requests

test('privacy: a recommendation page asks relays the same thing whoever the viewer is, and never for watched videos', async () => {
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  try {
    const creators = [newSk(), newSk(), newSk()];
    const vs: VideoInfo[] = [];
    for (const [i, sk] of creators.entries()) {
      await pool.publish(sign({ kind: KIND.profile, content: JSON.stringify({ name: `Creator ${i}` }), tags: [] }, sk));
      for (let j = 0; j < 3; j++) {
        const v = video(sk, { d: `v${i}${j}`, title: `Video ${i}.${j}`, tags: [['math', 'gaming', 'calm'][i]!, `t${j}`], ageDays: i + j });
        vs.push(v);
        await pool.publish(v.event);
      }
    }
    const curator = newSk();
    const list = signWithPow(curationTemplate({ d: 'picks', title: 'Picks', videos: [vs[0]!.address, vs[4]!.address, vs[8]!.address] }), curator, 8);
    await pool.publish(list);
    await pool.publish(seedOfferEvent({ manifestSha256: vs[4]!.manifestSha256, url: 'http://seeder', price: 1, unit: 'sat', mint: 'http://mint', expires: now() + 600 }, newSk()));

    // What a recommendation page does: the fixed fetch, then ranking here.
    const page = async (signals: Signals, limit?: number) => {
      const sent: Filter[][] = [];
      const recorder = { query: (f: Filter[]) => (sent.push(structuredClone(f)), pool.query(f)) };
      const c = await gatherCandidates(recorder, { limit });
      return { sent, recs: recommend(c, { ...signals, identityOf: c.identityOf }), c };
    };
    const watched = vs[4]!;
    const alice: Signals = { subs: new Set([pubkeyOf(creators[1]!)]), lists: new Set([parseCuration(list)!.address]), history: [{ address: watched.address, author: watched.pubkey, tags: watched.hashtags, at: now() - 60 }] };
    const bob: Signals = { subs: new Set([pubkeyOf(creators[2]!)]), lists: new Set(), history: [{ address: vs[0]!.address, author: vs[0]!.pubkey, tags: vs[0]!.hashtags, at: now() - 60 }] };
    const A = await page(alice);
    const B = await page(bob);
    const C = await page(none());
    assert.deepEqual(A.sent, B.sent, 'two viewers with different histories, subscriptions and lists send identical requests');
    assert.deepEqual(A.sent, C.sent, 'and the same as a viewer with no signals at all');
    assert.deepEqual(A.sent[0], broadFilters(BROAD_LIMIT), 'starting with the fixed broad request');
    const wire = JSON.stringify(A.sent);
    for (const s of [watched.address, watched.event.id, watched.manifestSha256, `"${watched.d}"`]) assert.ok(!wire.includes(s), `the watched video (${s.slice(0, 20)}…) is not named in any request`);
    // The ranking differs, as it should: it happened here.
    assert.notDeepEqual(order(A.recs), order(B.recs));
    assert.ok(!order(A.recs).includes(watched.d));
    // The candidates are complete: every video, the list and the seeder.
    assert.equal(A.c.videos.length, 9);
    assert.equal(A.c.seeders.get(watched.manifestSha256), 1);
    assert.equal(A.c.profiles.filter((e) => e.kind === KIND.profile).length, 3);

    // When the broad request is capped, the videos that public lists name are
    // fetched in a second round, built from every list: still the same for everyone.
    const A2 = await page(alice, 4);
    const B2 = await page(bob, 4);
    assert.deepEqual(A2.sent, B2.sent);
    assert.ok(A2.sent.some((fs) => fs.some((f) => f['#d'])), 'a second round for listed videos');
    assert.equal(A2.c.complete, false);
  } finally {
    pool.close();
    await relay.close();
  }
});
