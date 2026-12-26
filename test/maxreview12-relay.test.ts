/**
 * Whether strangers can keep a creator's events out of a relay whose clients take turns, or have others let go when it
 * holds too much for its clients (MAXREVIEW3.md, finding 37). Says what should hold.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { KIND, PPK_MANIFEST_MIME, PPK_TAG, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, newSk, sleep, until } from './reviewret-lib.ts';

const video = (d: string, tags: string[][] = []) => sign({ kind: KIND.video, content: 'A film', tags: [['d', d], ['title', d], ['imeta', `m ${PPK_MANIFEST_MIME}`, `x ${'ab'.repeat(32)}`, 'url http://127.0.0.1:1/x'], ['t', PPK_TAG], ...tags] }, newSk());

async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const connect = async () => {
    const ws = new WebSocket(relay.url);
    clean.add(() => ws.terminate());
    ws.on('error', () => undefined);
    assert.ok(await until(() => ws.readyState === ws.OPEN, 20_000, 5));
    const answers = new Map<string, string>();
    ws.on('message', (m: Buffer) => {
      const kind = m.toString('latin1', 0, 8);
      if (kind === '["EVENT"') return void answers.set('events', String(Number(answers.get('events') ?? 0) + 1));
      const x = JSON.parse(m.toString()) as [string, string, boolean, string];
      answers.set(x[1], x[0] === 'OK' && !x[2] ? x[3] : x[0] === 'OK' ? 'taken' : x[0]);
    });
    return { ws, answers, publish: (ev: NostrEvent) => ws.send(JSON.stringify(['EVENT', ev])), ask: (id: string, ...filters: object[]) => ws.send(JSON.stringify(['REQ', id, ...filters])) };
  };
  return { relay, connect };
}

describe('a relay at which strangers', { timeout: 100_000 }, () => {
  it('send more large events than it can pass on takes what a creator publishes', async (t) => {
    const { relay, connect } = await scene(t);
    // Some who ask for a lot, so that passing an event on takes a while; and some who send large ones, one each at a time.
    const names = Array.from({ length: 160 }, (_, i) => `q${i}`);
    for (let i = 0; i < 14; i++) {
      const c = await connect();
      for (let q = 0; q < 15; q++) c.ask(`q${q}`, ...Array.from({ length: 32 }, () => ({ '#z': names })));
    }
    const strangers = await Promise.all(Array.from({ length: 80 }, connect));
    const creator = await connect();
    await sleep(500);
    const mine: string[] = [];
    let refused = 0;
    for (let round = 0; round < 4; round++) {
      const large = strangers.map((_, i) => video(`${round}-${i}`, Array.from({ length: 3_900 }, (_, k) => ['z', `e${k}`])));
      strangers.forEach((s, i) => s.publish(large[i]!));
      const own = video(`mine ${round}`);
      creator.publish(own);
      assert.ok(await until(() => creator.answers.has(own.id) && strangers.every((s, i) => s.answers.has(large[i]!.id)), 20_000, 5));
      mine.push(creator.answers.get(own.id)!);
      refused += strangers.filter((s, i) => s.answers.get(large[i]!.id) !== 'taken').length;
    }
    t.diagnostic(`of 4 rounds of 80 large events ${refused} were refused; what the creator sent: ${mine.join('; ')}`);
    assert.ok(refused > 0, 'control: more came than could be passed on');
    assert.deepEqual(mine, ['taken', 'taken', 'taken', 'taken']);
    assert.equal(relay.events().filter((e) => e.tags.some((x) => x[0] === 'title' && x[1]!.startsWith('mine'))).length, 4);
  });

  it('sit on a little each, on hundreds of connections, answers others whole, and loses nothing that a creator publishes', async (t) => {
    const { relay, connect } = await scene(t);
    const sk = newSk();
    const first = await connect();
    const comments = Array.from({ length: 500 }, (_, i) => sign({ kind: KIND.comment, content: 'x'.repeat(1200) + i, tags: [] }, sk));
    comments.forEach(first.publish);
    assert.ok(await until(() => comments.every((e) => first.answers.get(e.id) === 'taken'), 30_000, 5));
    // A question of 12 kB each, left open: all that this relay may hold for its clients, nearly.
    const strangers = await Promise.all(Array.from({ length: 640 }, connect));
    for (const s of strangers) s.ask('q', { '#z': Array.from({ length: 1_750 }, (_, i) => `q${1000 + i}`) });
    await sleep(1500);
    let [creator, reader, whole, taken] = [await connect(), await connect(), 0, 0];
    for (let i = 0; i < 40; i++) {
      if (reader.ws.readyState !== reader.ws.OPEN) reader = await connect();
      if (creator.ws.readyState !== creator.ws.OPEN) creator = await connect();
      const own = video(`mine ${i}`);
      reader.answers.set('events', '0');
      reader.ask(`r${i}`, { kinds: [KIND.comment], limit: 500 });
      creator.publish(own);
      await until(() => (reader.answers.has(`r${i}`) || reader.ws.readyState !== reader.ws.OPEN) && (creator.answers.has(own.id) || creator.ws.readyState !== creator.ws.OPEN), 5_000, 2);
      if (reader.answers.get(`r${i}`) === 'EOSE' && reader.answers.get('events') === '500') whole++;
      if (creator.answers.get(own.id) === 'taken') taken++;
      if (reader.ws.readyState === reader.ws.OPEN) reader.ws.send(JSON.stringify(['CLOSE', `r${i}`]));
    }
    const left = strangers.filter((s) => s.ws.readyState === s.ws.OPEN).length;
    t.diagnostic(`of 40 large answers ${whole} came whole; of 40 events ${taken} were taken; ${left} of 640 strangers are still there`);
    assert.ok(left < 640, 'control: it held too much, and let some go');
    assert.deepEqual([whole, taken, relay.events().filter((e) => e.kind === KIND.video).length], [40, 40, 40]);
  });
});
