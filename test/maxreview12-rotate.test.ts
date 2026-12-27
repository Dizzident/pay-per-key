/**
 * A creator's move to a new key (MAXREVIEW3.md, finding 38): there can be only one, so two runs at once must not make
 * two; a run ended at any step is gone on with; and when the old key stops counting is what its owner said. Says what
 * should hold.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, cp, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { nostrKeyFromWords } from '../src/tube/creator-keys.ts';
import { IDENTITY_KIND, resolveChain, validIn } from '../src/tube/identity.ts';
import { KIND, matchFilter, newestVersions, pubkeyOf, sign, tagValue, type Filter, type NostrEvent, type RelayPool } from '../src/tube/nostr.ts';
import { creatorDir, identityOf, loadOrCreateCreator, publishProfile, recoveryFile, rotateCreator, type Creator } from '../src/tube/publish.ts';
import { Cleanup } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const URLS = ['ws://a', 'ws://b'];
/** Two relays, and a creator they know. A line to them can be cut at the nth thing asked: the answer never comes (the program was ended then), and only the first `reached` relays got it. */
async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await dirFor(clean);
  const at: NostrEvent[][] = [[], []];
  const line = (cut = Infinity, reached = 0, on = async (_n: number) => {}) => {
    let n = 0;
    const call = async <T>(answer: () => T, partly = () => {}): Promise<T> => {
      if (++n < cut) {
        const [said, nth] = [answer(), n];
        await on(nth); // (an answer can be long on its way)
        return said;
      }
      if (n === cut) partly();
      return new Promise<T>(() => {});
    };
    const take = (ev: NostrEvent, k: number) => void (at[k]!.some((e) => e.id === ev.id) || at[k]!.push(ev));
    const relays: RelayPool = {
      urls: URLS,
      queryAll: (filter: Filter) => relays.query([filter]),
      query: (filters: Filter[]) => call(() => ({ events: newestVersions(at.flat().filter((e) => filters.some((f) => matchFilter(f, e)))), seenOn: new Map(), errors: new Map() })),
      publish: (ev: NostrEvent) => call(() => new Map(URLS.map((u, k) => (take(ev, k), [u, { ok: true, message: '' }]))), () => { for (let k = 0; k < reached; k++) take(ev, k); }),
    } as unknown as RelayPool;
    return { relays, asked: () => n };
  };
  const { creator: first } = await loadOrCreateCreator(root, 'Ada', 'draws');
  await publishProfile(first, line().relays, []);
  // (An hour ago: what is as new as the move is not the old key's any more.)
  const profile = sign({ kind: KIND.profile, content: JSON.stringify({ name: 'Ada', about: 'draws' }), tags: [], created_at: Math.floor(Date.now() / 1000) - 3600 }, first.nostrSk);
  for (const events of at) events.splice(events.findIndex((e) => e.kind === KIND.profile), 1, profile);
  const words = async (r = root) => (JSON.parse(await readFile(recoveryFile(r, first.slug), 'utf8')) as { words: string }).words;
  const creator = async (r = root) => JSON.parse(await readFile(join(creatorDir(r, first.slug), 'creator.json'), 'utf8')) as Creator;
  const moves = () => at.map((r) => r.filter((e) => e.kind === IDENTITY_KIND.migrate).length);
  /** Viewers of either relay follow the key that this folder has; its recovery words are on disk; nothing is left over. */
  const whole = async (what: string, r = root) => {
    const c = await creator(r);
    for (const [k, events] of at.entries()) {
      const chain = resolveChain(identityOf(first), events);
      assert.equal(chain.contested, undefined, `${what}: relay ${k}`);
      assert.equal(chain.current, pubkeyOf(c.nostrSk), `${what}: relay ${k} follows the key that is on disk`);
      assert.ok(events.some((e) => e.kind === KIND.profile && e.pubkey === chain.current), `${what}: the profile is announced under it`);
    }
    assert.notEqual(pubkeyOf(c.nostrSk), pubkeyOf(first.nostrSk), what);
    assert.equal(pubkeyOf(nostrKeyFromWords(await words(r))), tagValue(c.migration!, 'p'), `${what}: the words on disk are those of the next move`);
    assert.ok(!(await readdir(creatorDir(r, first.slug))).some((f) => f.startsWith('moving')), `${what}: the file with the words is gone`);
  };
  return { clean, root, first, at, line, words, creator, moves, whole };
}

describe('a creator who moves to a new key', { timeout: 60_000 }, () => {
  it('has one new key, though the program was started twice at the same time', async (t) => {
    const s = await scene(t);
    const words = await s.words();
    const both = await Promise.allSettled([1, 2].map(() => rotateCreator(s.root, s.first, words, { relays: s.line().relays })));
    t.diagnostic(`moves at each relay: ${s.moves().join(', ')}; ${both.map((r) => (r.status === 'fulfilled' ? `went to ${r.value.successor.slice(0, 8)}` : (r.reason as Error).message)).join('; ')}`);
    assert.ok(both.some((r) => r.status === 'fulfilled'));
    await s.whole('two at once');
    // One hears late what the relays knew at first: by then the other is through, and its file gone.
    const z = await scene(t);
    const w = await z.words();
    const late = rotateCreator(z.root, z.first, w, { relays: z.line(Infinity, 0, async (n) => void (n === 1 && (await rotateCreator(z.root, z.first, w, { relays: z.line().relays })))).relays });
    t.diagnostic(`the late one: ${await late.then(() => 'moved', (e: Error) => e.message)}`);
    await z.whole('one after the other');
  });

  it('has one new key, the one on disk, at whatever step the first run was ended', async (t) => {
    let steps = 0;
    for (let cut = 1; ; cut++) {
      let over = false;
      for (const reached of [0, 1, 2]) {
        const s = await scene(t);
        const line = s.line(cut, reached);
        const words = await s.words();
        const run = rotateCreator(s.root, s.first, words, { relays: line.relays });
        over = await Promise.race([run.then(() => true), new Promise<boolean>((r) => { const look = setInterval(() => { if (line.asked() >= cut) clearInterval(look), setTimeout(r, 20, false); }, 2); void run.then(() => clearInterval(look)); })]);
        if (over) break;
        await rotateCreator(s.root, await s.creator(), words, { relays: s.line().relays });
        await s.whole(`ended at the ${cut}. thing asked of the relays, which ${reached} got`);
        assert.deepEqual(s.moves(), [1, 1]);
        steps++;
      }
      if (over) break;
    }
    // After the last thing asked: its new words, then creator.json, then the file of the move goes.
    for (const written of [['recovery.json'], ['recovery.json', 'creator.json']]) {
      const s = await scene(t);
      const [then, folder] = [await dirFor(s.clean), creatorDir(s.root, s.first.slug)];
      const words = await s.words();
      await rotateCreator(s.root, s.first, words, { relays: s.line(Infinity, 0, async () => void (await cp(s.root, then, { recursive: true }))).relays });
      for (const f of written) await copyFile(join(folder, f), join(creatorDir(then, s.first.slug), f));
      await rotateCreator(then, await s.creator(then), words, { relays: s.line().relays });
      await s.whole(`ended when ${written.join(' and ')} had been written`, then);
      steps++;
    }
    t.diagnostic(`${steps} ways to be ended`);
    assert.ok(steps > 12);
  });

  it('is not made to believe that what a thief signed is void, when the time given is not one, or comes too late', async (t) => {
    const now = Math.floor(Date.now() / 1000);
    // (A date, as people write one; milliseconds; a time to come.)
    for (const asOf of [Number('2026-12-20'), (now - 86_400) * 1000, now + 86_400]) {
      const s = await scene(t);
      const made = await rotateCreator(s.root, s.first, await s.words(), { relays: s.line().relays, asOf }).then(() => true, (e: Error) => (t.diagnostic(`${asOf}: ${e.message}`), false));
      assert.ok(!made, `${asOf}: it moved, and what the old key signed counts until ${resolveChain(identityOf(s.first), s.at[0]!).keys[0]!.until} (it is ${now}); that cannot be changed any more`);
      assert.deepEqual(s.moves(), [0, 0]);
      assert.deepEqual(pubkeyOf((await s.creator()).nostrSk), pubkeyOf(s.first.nostrSk));
    }
    // Begun as of now, ended, and run again with the time of the theft.
    const s = await scene(t);
    const words = await s.words();
    void rotateCreator(s.root, s.first, words, { relays: s.line(3, 1).relays });
    while (!s.moves()[0]) await new Promise((r) => setTimeout(r, 5));
    const stolen = now - 86_400;
    const again = await rotateCreator(s.root, s.first, words, { relays: s.line().relays, asOf: stolen }).then(() => 'moved', (e: Error) => e.message);
    t.diagnostic(`run again with another time: ${again}`);
    const chain = resolveChain(identityOf(s.first), s.at[0]!);
    assert.ok(again !== 'moved' || !validIn(chain, pubkeyOf(s.first.nostrSk), now - 3600), 'it says that it is done, and what the thief signed an hour ago still counts');
    // Without one it goes on.
    await rotateCreator(s.root, s.first, words, { relays: s.line().relays });
    await s.whole('gone on with');
  });
});
