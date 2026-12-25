/**
 * The search page of ppk·tube with the downloaded index turned on
 * (src/web/tube/discover-ui.ts), its drawing helpers stood in for:
 *
 * - a search asks no one anything: not the relays (even where "Send searches
 *   to relays too" is on), and no result's preview is fetched by itself (a
 *   mirror would see which videos the words found);
 * - results are the index's, judged by the site's rules, and the page says
 *   whose index it is;
 * - with no index to search, it falls back to the listings cached here, says
 *   why, and still sends nothing that depends on the words;
 * - with the setting off, the listings cached here are searched as before, and
 *   previews still wait for the viewer's click.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { discovery, type DiscoverContext } from '../src/web/tube/discover-ui.ts';
import { parseVideo, type VideoInfo } from '../src/tube/nostr.ts';
import { buildIndex, indexEvent, manifestBytes } from '../src/tube/dsearch/index.ts';
import type { EngineHit, HeldRecord } from '../src/web/tube/full-search.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const cat = catalogue(40, 3);
const sk = '11'.repeat(32);
const built = buildIndex(cat.videos, cat.names);
const from: HeldRecord = { event: indexEvent('videos', built.manifest, sk), manifest: manifestBytes(built.manifest), by: 'Commons' };
const hit = (i: number): EngineHit => ({ e: cat.videos[i]!.event, n: cat.names.get(cat.videos[i]!.pubkey)!, score: 3 });

type El = { tag: string; attrs: Record<string, unknown>; kids: unknown[]; onclick?: () => void; replaceChildren: (...c: unknown[]) => void; setAttribute: () => void; getAttribute: () => string };
const h = ((tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]) => {
  const el: El = { tag, attrs, kids: kids.flat(3), replaceChildren: (...c) => void (el.kids = c), setAttribute: () => undefined, getAttribute: () => '' };
  return el;
}) as unknown as DiscoverContext['h'];
const text = (x: unknown): string => (typeof x === 'string' || typeof x === 'number' ? String(x) : Array.isArray(x) ? x.map(text).join('') : x && typeof x === 'object' && 'kids' in x ? text((x as El).kids) : '');

function page(full: { search: (q: string) => Promise<{ hits: EngineHit[]; from: HeldRecord } | { why: string } | undefined>; on: boolean }, stored: Record<string, string> = {}, policy: Partial<DiscoverContext['site']> = {}, found: { v: VideoInfo; seenOn: string[] }[] = []) {
  const kv = new Map(Object.entries(stored));
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => void kv.set(k, v), removeItem: (k: string) => void kv.delete(k) };
  const asked: string[] = [];
  const cards: { title: string; preview: boolean; by?: string }[] = [];
  let shown = '';
  const d = discovery({
    h,
    show: (...c) => void (shown = text(c)),
    card: (e, _compact, o) => (cards.push({ title: e.v.title, preview: o?.preview !== false, by: o?.by }), h('div', {}, e.v.title)),
    relayErrors: () => null,
    pool: () => ({ query: async (f: unknown) => (asked.push(JSON.stringify(f)), { events: [], seenOn: new Map(), errors: new Map() }) }) as never,
    enabledRelays: () => ['ws://a'], relayName: (u) => u, subs: new Set(),
    site: { name: 'Site', tagline: '', accent: '', pubkey: '0'.repeat(64), topics: {}, creators: { mode: 'open' }, ...policy } as DiscoverContext['site'],
    remember: () => undefined, nameOf: (p) => p.slice(0, 4),
    relaySearch: async (q) => (asked.push(`relay search: ${q}`), { list: found, errors: new Map() }),
    full,
  });
  return { d, asked, cards, shown: () => shown };
}

describe('the search page with the downloaded index', () => {
  it('asks no one anything, whatever the words, even with "Send searches to relays too" on; previews are not fetched by themselves', async () => {
    for (const stored of [{}, { 'tube:search-relays': '1' }] as Record<string, string>[])
      for (const q of ['fractal', 'zzsecretword', '#math']) {
        const p = page({ on: true, search: async () => ({ hits: q === 'zzsecretword' ? [] : [hit(1), hit(2)], from }) }, stored);
        await p.d.search(q);
        assert.deepEqual(p.asked, [], `requests of a search for "${q}"`);
        assert.deepEqual(p.cards.filter((c) => c.preview), [], 'previews fetched by themselves');
        assert.equal(p.cards.length, q === 'zzsecretword' ? 0 : 2);
      }
  });

  it('says whose index was searched, how many videos it covers, and names creators from it', async () => {
    const p = page({ on: true, search: async () => ({ hits: [hit(1)], from }) });
    await p.d.search('fractal');
    assert.match(p.shown(), /40 videos/);
    assert.match(p.shown(), /Commons/);
    assert.equal(p.cards[0]!.by, hit(1).n);
  });

  it('the site’s rules hold for results from the index too', async () => {
    const p = page({ on: true, search: async () => ({ hits: [hit(1), hit(2)], from }) }, {}, { creators: { mode: 'open', block: [cat.videos[1]!.pubkey] } as never });
    await p.d.search('x');
    assert.deepEqual(p.cards.map((c) => c.title), [cat.videos[2]!.title]);
  });

  it('no index to search: it says why, searches the cached listings, and still sends nothing that depends on the words', async () => {
    const asked: string[][] = [];
    for (const q of ['fractal', 'zzsecretword']) {
      const p = page({ on: true, search: async () => ({ why: 'The index is damaged.' }) }, { 'tube:search-relays': '1', 'tube:index': JSON.stringify({ v: 1, completeAt: 0, events: cat.videos.map((v) => v.event), names: {} }) });
      await p.d.search(q);
      assert.match(p.shown(), /The index is damaged\./);
      assert.deepEqual(p.cards.filter((c) => c.preview), []);
      assert.equal(p.cards.length > 0, q === 'fractal');
      asked.push(p.asked);
    }
    assert.deepEqual(asked[0], asked[1], 'the same requests, whatever was searched');
    assert.ok(!asked.flat().some((a) => /zzsecretword|fractal/.test(a)));
  });

  it('off: cached listings, and relays only if the viewer chose; previews are still not fetched by themselves (a mirror would see which videos the words found)', async () => {
    const index = { 'tube:index': JSON.stringify({ v: 1, completeAt: Date.now(), events: cat.videos.map((v) => v.event), names: {} }) };
    const p = page({ on: false, search: async () => undefined }, index);
    await p.d.search('fractal');
    assert.deepEqual(p.asked, []);
    assert.ok(p.cards.length > 0);
    assert.deepEqual(p.cards.filter((c) => c.preview), [], 'previews fetched by themselves');
    const r = page({ on: false, search: async () => undefined }, { ...index, 'tube:search-relays': '1' }, {}, [{ v: parseVideo(hit(5).e)!, seenOn: ['ws://a'] }]);
    await r.d.search('zzsecretword');
    assert.deepEqual(r.asked, ['relay search: zzsecretword']);
    assert.deepEqual(r.cards.map((c) => c.preview), [false], 'what the relays found too: they saw the words, the mirrors need not');
  });
});
