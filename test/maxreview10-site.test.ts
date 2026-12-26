/**
 * Max-effort review, round four (MAXREVIEW3.md, findings 25 and 26): what a
 * stranger can cost a site. Anyone may announce at its relay and ask it
 * questions, and it runs in the site's own process, on one thread: whatever
 * keeps that busy, or fills its memory, takes the whole site with it. Runs the
 * site in a program of its own. Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { IDENTITY_KIND, IdentityBook, migrateEvent, migrationKeyEvent } from '../src/tube/identity.ts';
import { KIND, PPK_MANIFEST_MIME, PPK_TAG, RelayPool, pubkeyOf, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, MINT, newSk, noMint, sleep, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
const video = (d: string, o: { tags?: string[][]; bytes?: number } = {}) =>
  sign({ kind: KIND.video, content: 'x'.repeat(o.bytes ?? 0), tags: [['d', d], ['title', d], ['imeta', `m ${PPK_MANIFEST_MIME}`, `x ${'ab'.repeat(32)}`, 'url http://127.0.0.1:1/x'], ['t', PPK_TAG], ...(o.tags ?? [])] }, newSk());

/** A site open to all, and ways to talk to its relay. */
async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await dirFor(clean);
  await mkdir(join(root, 'site'));
  const o = { dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, initialPolicy: { name: 'Open', creators: { mode: 'open' }, topics: {} } };
  const program = `import { startSite } from ${JSON.stringify(new URL('../src/tube/site-server.ts', import.meta.url).href)};
console.log('ready', (await startSite(${JSON.stringify(o)})).relayUrl);
setInterval(() => console.log('MB', Math.round(process.memoryUsage().rss / 1e6)), 100);`;
  const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { cwd: new URL('..', import.meta.url).pathname });
  clean.add(() => void p.kill('SIGKILL'));
  let [out, most, now, ended] = ['', 0, 0, false];
  p.once('exit', () => (ended = true));
  for (const from of [p.stdout, p.stderr])
    from.on('data', (x: Buffer) => {
      out = (out + x.toString()).slice(-20_000);
      for (const m of x.toString().matchAll(/^MB (\d+)$/gm)) (now = Number(m[1])), (most = Math.max(most, now));
    });
  await until(() => /ready (\S+)/.test(out) && now > 0, 30_000);
  const relay = /ready (\S+)/.exec(out)![1]!;
  const connect = async () => {
    const ws = new WebSocket(relay);
    clean.add(() => ws.terminate());
    ws.on('error', () => undefined);
    await until(() => ws.readyState === ws.OPEN, 60_000);
    const got = { oks: 0, no: new Set<string>(), events: 0, ended: [] as string[] };
    ws.on('message', (m: Buffer) => {
      const x = JSON.parse(m.toString()) as [string, string, boolean, string];
      if (x[0] === 'OK') (got.oks++, x[2] || got.no.add(x[3]));
      if (x[0] === 'EVENT') got.events++;
      if (x[0] === 'EOSE' || x[0] === 'CLOSED') got.ended.push(x[1]);
    });
    return {
      ws,
      got,
      send: async (events: NostrEvent[], ms = 100_000) => {
        const before = got.oks;
        for (const ev of events) ws.send(JSON.stringify(['EVENT', ev]));
        return until(() => got.oks - before >= events.length, ms, 5);
      },
      /** How long it takes until the question is answered. */
      ask: async (filters: object[], id = 'q', ms = 100_000) => {
        const [before, began] = [got.ended.length, Date.now()];
        ws.send(JSON.stringify(['REQ', id, ...filters]));
        await until(() => got.ended.length > before, ms, 5);
        return Date.now() - began;
      },
    };
  };
  const page = async () => {
    const began = Date.now();
    const r = await fetch(`http://127.0.0.1:${o.port}/config.json`, { signal: AbortSignal.timeout(100_000) });
    assert.ok(r.ok);
    return Date.now() - began;
  };
  return { connect, page, memory: () => ({ most, now, ended }) };
}

describe('a site that anyone may announce videos at', { skip: noMint, timeout: 170_000 }, () => {
  for (const [title, designations, claims] of [
    ['answers a viewer at once when strangers have announced 60 videos (control)', 0, 0],
    ['answers a viewer at once when 150 small key events, and 60 videos that claim that identity, came from a stranger', 150, 60],
  ] as [string, number, number][])
    it(title, async (t) => {
      const s = await scene(t);
      const [stranger, viewer] = [await s.connect(), await s.connect()];
      // One key that names a migration key again and again (each a new event, of a kind that is not replaced).
      const [sk, migration] = [newSk(), newSk()];
      await stranger.send(Array.from({ length: designations }, (_, i) => migrationKeyEvent(sk, migration, `ws://r${i}`)));
      stranger.got.no.clear();
      const sent = stranger.send(Array.from({ length: 60 }, (_, i) => video(`v${i}`, { tags: i < claims ? [['=', pubkeyOf(sk)]] : [] })));
      const page = await s.page();
      await sent;
      assert.deepEqual([...stranger.got.no], [], 'all were taken');
      const read = await viewer.ask([{ kinds: [KIND.video], limit: 20 }]);
      t.diagnostic(`while they came, the site's page took ${page} ms; afterwards one viewer's question took ${read} ms`);
      assert.equal(viewer.got.events, 20);
      assert.ok(read < 1_500, `each question keeps the whole site busy: ${read} ms`);
      assert.ok(page < 3_000, `the site stood still while they came: ${page} ms`);
    });

  for (const [title, filters] of [
    ['answers others at once while a stranger asks a question with 32 filters (control: as many as a gateway asks)', 32],
    ['answers others at once while a stranger asks a question with 80,000 filters', 80_000],
  ] as [string, number][])
    it(title, async (t) => {
      const s = await scene(t);
      const stranger = await s.connect();
      await stranger.send(Array.from({ length: 60 }, (_, i) => video(`v${i}`)));
      const asked = stranger.ask(Array.from({ length: filters }, () => ({})));
      await sleep(100);
      const page = await s.page();
      t.diagnostic(`one message, ${JSON.stringify(Array.from({ length: filters }, () => ({}))).length} bytes: the site's page took ${page} ms; the answer ${await asked} ms`);
      if (filters === 32) assert.equal(stranger.got.events, 60);
      assert.ok(page < 1_500, `one message keeps the whole site busy: ${page} ms`);
    });

  it('answers at once also when long lists of tags are asked for in events with long lists of tags', async (t) => {
    const s = await scene(t);
    const stranger = await s.connect();
    const many = (n: number, letter: string) => Array.from({ length: n }, (_, i) => `${letter}${i}`);
    for (let i = 0; i < 20; i++) await stranger.send([video(`v${i}`, { tags: many(16_000, 'a').map((x) => ['x', x]) })]);
    const asked = stranger.ask([{ '#x': many(25_000, 'b') }]);
    await sleep(100);
    const page = await s.page();
    t.diagnostic(`20 events and one question, each of at most 256 kB: the site's page took ${page} ms; the answer ${await asked} ms`);
    assert.ok(page < 1_500, `one question keeps the whole site busy: ${page} ms`);
  });

  it('answers others at once while a stranger sends forty small questions that take long, all at once', async (t) => {
    const s = await scene(t);
    const [stranger, viewer] = [await s.connect(), await s.connect()];
    for (let i = 0; i < 60; i++) await stranger.send([video(`v${i}`, { bytes: 240_000 })]);
    let bytes = 0;
    const from = Date.now();
    for (let i = 0; i < 40; i++) {
      const q = JSON.stringify(['REQ', 's', ...Array.from({ length: 32 }, (_, k) => ({ search: `z${k}` }))]);
      bytes += q.length;
      stranger.ws.send(q);
    }
    await sleep(100);
    const page = await s.page();
    const read = await viewer.ask([{ kinds: [KIND.video], limit: 1 }]);
    const [answered, after] = [stranger.got.ended.length, Date.now() - from];
    t.diagnostic(`40 questions, ${bytes} bytes, to a relay that holds 14 MB: the site's page took ${page} ms; then another viewer's question ${read} ms; by then ${answered} of the 40 were answered, after ${after} ms`);
    assert.ok(page < 1_500, `they keep the whole site busy: ${page} ms`);
    assert.ok(read < 3_000 && answered < 40, `a viewer waits until the stranger has all its answers: ${read} ms`);
  });

  it('keeps its memory when a client asks a thousand times and never reads', async (t) => {
    const s = await scene(t);
    const [honest, stranger] = [await s.connect(), await s.connect()];
    await honest.send(Array.from({ length: 60 }, (_, i) => video(`v${i}`, { bytes: 12_000 })));
    const before = s.memory().now;
    stranger.ws.pause();
    let bytes = 0;
    for (let i = 0; i < 1_000; i++) {
      const m = JSON.stringify(['REQ', `s${i}`, {}]);
      bytes += m.length;
      stranger.ws.send(m);
    }
    await sleep(6_000);
    const { most, ended } = s.memory();
    const read = await honest.ask([{ kinds: [KIND.video] }]);
    t.diagnostic(`${bytes} bytes of questions to a relay that holds 0.8 MB: the site's process went from ${before} to ${most} MB; another client was then answered in ${read} ms`);
    assert.ok(!ended);
    assert.equal(honest.got.events, 60);
    assert.ok(most - before < 300, `it holds ${most - before} MB for a client that reads nothing`);
  });

  it('answers a client that asks a hundred things at once, and tells it of new videos (guards the fix)', async (t) => {
    const s = await scene(t);
    const [creator, viewer] = [await s.connect(), await s.connect()];
    await creator.send(Array.from({ length: 30 }, (_, i) => video(`v${i}`, { bytes: 5_000 })));
    await Promise.all(Array.from({ length: 100 }, (_, i) => viewer.ask([{ kinds: [KIND.video] }], `q${i}`)));
    await until(() => viewer.got.ended.length === 100, 10_000, 5);
    assert.equal(viewer.got.events, 3_000);
    await creator.send([video('new')]);
    assert.ok(await until(() => viewer.got.events === 3_100, 10_000, 5), `told ${viewer.got.events - 3_000} times of 100`);
    // One key's own few key events are carried: the one that names its recovery key, and a second (which makes the chain contested).
    const sk = newSk();
    creator.got.no.clear();
    await creator.send([migrationKeyEvent(sk, newSk()), migrationKeyEvent(sk, newSk())]);
    await viewer.ask([{ kinds: [IDENTITY_KIND.migrationKey] }], 'keys');
    assert.deepEqual([[...creator.got.no], viewer.got.events], [[], 3_102]);
  });
});

describe('a relay', { timeout: 60_000 }, () => {
  const relayOf = async (t: TestContext) => {
    const relay = await startRelay({ name: 'R' });
    const all: WebSocket[] = [];
    t.after(async () => {
      all.forEach((ws) => ws.terminate());
      await relay.close();
    });
    return {
      relay,
      connect: async () => {
        const ws = new WebSocket(relay.url);
        all.push(ws);
        await new Promise((r) => ws.once('open', r));
        return ws;
      },
    };
  };

  it('passes an event with long lists of tags on to 40 clients with 500 questions each, and does nothing else for a moment only', async (t) => {
    const { relay, connect } = await relayOf(t);
    const clients = await Promise.all(Array.from({ length: 40 }, connect));
    let [told, asked] = [0, 0];
    for (const ws of clients) {
      ws.on('message', (m: Buffer) => (m.includes('EOSE') ? asked++ : told++));
      for (let i = 0; i < 20; i++) ws.send(JSON.stringify(['REQ', `s${i}`, ...Array.from({ length: 25 }, (_, k) => ({ '#x': [i === 0 && k === 0 ? 'x3999' : `none${k}`] }))]));
    }
    assert.ok(await until(() => asked === 40 * 20, 30_000, 5));
    let [longest, last] = [0, performance.now()];
    const beat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 5);
    clients[0]!.send(JSON.stringify(['EVENT', sign({ kind: 1, content: '', tags: Array.from({ length: 4_000 }, (_, i) => ['x', `x${i}`]) }, newSk())]));
    const all = await until(() => told === 40 + 1, 30_000, 5); // (and the sender's OK)
    clearInterval(beat);
    t.diagnostic(`20,000 filters asked of one event with 4,000 tags: nothing else was done for ${Math.round(longest)} ms at most`);
    assert.ok(all, `told ${told}`);
    assert.equal(relay.events().length, 1);
    assert.ok(longest < 250, `it stood still for ${Math.round(longest)} ms`);
  });

  it('shows viewers that a creator moved to a new key, also when a stranger sends 600 false events that name that key', async (t) => {
    const { relay, connect } = await relayOf(t);
    const [creator, recovery, next, stranger] = [newSk(), newSk(), newSk(), newSk()];
    const now = Math.floor(Date.now() / 1000);
    const real = migrateEvent(recovery, next, { asOf: now });
    const ws = await connect();
    const said: [boolean, string][] = [];
    ws.on('message', (m: Buffer) => said.push((JSON.parse(m.toString()) as [string, string, boolean, string]).slice(2) as [boolean, string]));
    for (const ev of [migrationKeyEvent(creator, recovery), real]) ws.send(JSON.stringify(['EVENT', ev]));
    // (As the real one, but made without the new key, which has not agreed to it: its proof does not hold.)
    for (let i = 0; i < 600; i++) ws.send(JSON.stringify(['EVENT', sign({ kind: IDENTITY_KIND.migrate, created_at: now + 1 + i, content: '', tags: real.tags }, stranger)]));
    assert.ok(await until(() => said.length === 602, 30_000, 5));
    assert.deepEqual(said.slice(0, 2), [[true, ''], [true, '']]);
    const pool = new RelayPool([relay.url]);
    t.after(() => pool.close());
    const book = new IdentityBook();
    await book.resolve(pool, [pubkeyOf(next)]); // (a page that lists a video of the new key)
    t.diagnostic(`${said.slice(2).filter(([ok]) => ok).length} of the 600 were taken; the new key speaks for ${book.identityOf(pubkeyOf(next)) === pubkeyOf(creator) ? 'the creator' : 'nobody that viewers know'}`);
    assert.equal(book.identityOf(pubkeyOf(next)), pubkeyOf(creator), 'viewers are not told that this is the creator whom they follow');
  });

  it('takes in order all that a client sends, also when it goes right after (guards the fix)', async (t) => {
    const { relay, connect } = await relayOf(t);
    const [busy, other] = [await connect(), await connect()];
    const sk = newSk();
    const at = (n: number) => sign({ kind: 30_078, created_at: 1_700_000_000 + n, content: `${n}`, tags: [['d', 'x']] }, sk);
    // Work for longer than a turn, then a hundred events, and gone.
    busy.send(JSON.stringify(['REQ', 'q', ...Array.from({ length: 32 }, () => ({}))]));
    const events = Array.from({ length: 100 }, (_, i) => at(i));
    for (const ev of events) other.send(JSON.stringify(['EVENT', ev]));
    other.close();
    assert.ok(await until(() => relay.events()[0]?.content === '99', 10_000, 5), `it stopped at ${relay.events()[0]?.content}`);
  });
});
