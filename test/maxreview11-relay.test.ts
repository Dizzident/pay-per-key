/**
 * Many strangers at a site's relay at once (MAXREVIEW3.md, finding 34). The
 * site runs in a program of its own, on one thread. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { KIND, PPK_MANIFEST_MIME, PPK_TAG, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { nostrServe } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, MINT, newSk, noMint, sleep, until as waitFor } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const until = async (...o: Parameters<typeof waitFor>) => assert.ok(await waitFor(...o), 'it did not come to that in time');
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => r(port)); }); });
const video = (d: string, bytes = 0, tags: string[][] = []) => sign({ kind: KIND.video, content: 'x'.repeat(bytes), tags: [['d', d], ['title', d], ['imeta', `m ${PPK_MANIFEST_MIME}`, `x ${'ab'.repeat(32)}`, 'url http://127.0.0.1:1/x'], ['t', PPK_TAG], ...tags] }, newSk());

/** A site open to all, whose relay holds this many videos already (nobody checks their signatures again). */
async function scene(t: TestContext, holds = 0) {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await dirFor(clean);
  await mkdir(join(root, 'site'));
  const [like, now, hex] = [video('v', 300), Math.floor(Date.now() / 1000), () => randomBytes(32).toString('hex')];
  const old = Array.from({ length: holds }, (_, i) => JSON.stringify({ ...like, id: hex(), pubkey: hex(), created_at: now - 86_400 - i }));
  if (holds) await writeFile(join(root, 'site', 'relay.jsonl'), `${old.join('\n')}\n`);
  const o = { dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, initialPolicy: { name: 'Open', creators: { mode: 'open' }, topics: {} } };
  const program = `import { startSite } from ${JSON.stringify(new URL('../src/tube/site-server.ts', import.meta.url).href)}; console.log('ready', (await startSite(${JSON.stringify(o)})).relayUrl);`;
  const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { cwd: new URL('..', import.meta.url).pathname });
  clean.add(() => void p.kill('SIGKILL'));
  let out = '';
  for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (out = (out + x.toString()).slice(-20_000)));
  await until(() => /ready (\S+)/.test(out), 30_000);
  const relay = /ready (\S+)/.exec(out)![1]!;
  const connect = async () => {
    const ws = new WebSocket(relay);
    clean.add(() => ws.terminate());
    ws.on('error', () => undefined);
    await until(() => ws.readyState === ws.OPEN, 60_000, 5);
    const got = { oks: 0, no: new Set<string>(), events: 0, ended: 0, bytes: 0 };
    ws.on('message', (m: Buffer) => {
      got.bytes += m.length;
      const kind = m.toString('latin1', 0, 8);
      if (kind.startsWith('["EVENT"')) got.events++;
      else if (kind.startsWith('["OK"')) { const x = JSON.parse(m.toString()) as [string, string, boolean, string]; got.oks++; if (!x[2]) got.no.add(x[3]); }
      else got.ended++;
    });
    return { ws, got, publish: (ev: NostrEvent) => ws.send(JSON.stringify(['EVENT', ev])), ask: (id: string, ...filters: object[]) => ws.send(JSON.stringify(['REQ', id, ...filters])) };
  };
  const page = async () => {
    const began = performance.now();
    assert.ok((await fetch(`http://127.0.0.1:${o.port}/config.json`, { signal: AbortSignal.timeout(100_000) })).ok);
    return performance.now() - began;
  };
  return { connect, page, relay };
}

describe('a site whose relay is open to all', { skip: noMint, timeout: 170_000 }, () => {
  it('answers what a viewer asks through a gateway while strangers ask what takes long', async (t) => {
    const s = await scene(t, 60_000);
    const served = nostrServe({ relays: [s.relay] });
    /** As the app reads a video's comments: whatever the relay has not sent after 200 ms is left out. */
    const read = async () => {
      const r = await served(new Request(relayHttpUrl(s.relay), { method: 'POST', body: JSON.stringify({ req: [{ kinds: [KIND.video], '#d': ['v'], limit: 20 }] }) }));
      const { events, eose } = (await r!.json()) as { events: unknown[]; eose: boolean };
      return eose && events.length === 20;
    };
    await read();
    const before = [await read(), await read(), await read()];
    const long = Array.from({ length: 32 }, (_, i) => ({ kinds: [KIND.video], search: `what nobody has written ${i}` }));
    const every = 1000;
    let asked = 0;
    const flood = setInterval(() => void s.connect().then((c) => (asked++, c.ask('x', ...long))).catch(() => undefined), every);
    t.after(() => clearInterval(flood));
    await sleep(1500);
    const [got, pages]: [boolean[], number[]] = [[], []];
    for (const end = performance.now() + 12_000; performance.now() < end; await sleep(130)) {
      got.push(await read());
      pages.push(await s.page());
    }
    clearInterval(flood);
    t.diagnostic(`one question of ${JSON.stringify(long).length} bytes every ${every} ms, ${asked} in all: ${got.filter(Boolean).length} of ${got.length} reads were answered in time (before: ${before.filter(Boolean).length} of 3); the site's page took at most ${Math.max(...pages).toFixed(0)} ms`);
    assert.ok(got.filter(Boolean).length > 0.8 * got.length, 'one small question a second keeps everyone else from reading');
  });

  it('answers others at once also when thousands of tag names are asked for in events that have them all', async (t) => {
    const s = await scene(t);
    const stranger = await s.connect();
    const names = Array.from({ length: 3_900 }, (_, i) => `n${i}`);
    for (let i = 0; i < 64; i++) stranger.publish(video(`v${i}`, 0, names.map((n) => [n, 'x'])));
    await until(() => stranger.got.oks === 64, 30_000);
    assert.deepEqual([...stranger.got.no], [], 'control: all were taken');
    stranger.ask('x', Object.fromEntries(names.toReversed().map((n) => [`#${n}`, ['x']])));
    await sleep(50);
    const page = await s.page();
    await until(() => stranger.got.ended === 1, 60_000);
    t.diagnostic(`one question of 60 kB, to a relay that holds 3.5 MB: the site's page took ${page.toFixed(0)} ms; ${stranger.got.events} events came`);
    assert.ok(page < 500, `one question keeps the whole site busy: ${page.toFixed(0)} ms`);
  });
});

describe('a question that a relay answers a little at a time', { timeout: 60_000 }, () => {
  /** A relay of this process, with 30,000 small events, ten a second, one in a hundred with the tag that is asked for. */
  async function scene(t: TestContext, full = true) {
    const clean = new Cleanup();
    t.after(clean.run);
    const file = join(await dirFor(clean), 'relay.jsonl');
    const [now, hex] = [Math.floor(Date.now() / 1000), () => randomBytes(32).toString('hex')];
    const old = Array.from({ length: 30_000 }, (_, i): NostrEvent => ({ id: hex(), pubkey: hex(), created_at: now - 100_000 + Math.floor(i / 10), kind: 1, tags: [['t', i % 100 ? 'hay' : 'needle']], content: 'abcdefghij', sig: hex() + hex() }));
    await writeFile(file, `${[{ day: Math.floor(now / 86_400) }, ...old].map((x) => JSON.stringify(x)).join('\n')}\n`);
    // (So many bytes does each count for: relay.ts, bytesOf.)
    const relay = await startRelay({ name: 'R', dataFile: file, crowdedPow: 0 /* (what comes did the work) */, ...(full && { maxBytes: old.reduce((sum, ev) => sum + Math.max(JSON.stringify(ev).length, 364), 0) }) });
    clean.add(() => relay.close());
    const connect = async () => {
      const ws = new WebSocket(relay.url);
      clean.add(() => ws.terminate());
      const got: { msg: [string, ...unknown[]]; at: number }[] = [];
      ws.on('message', (m: Buffer) => void got.push({ msg: JSON.parse(m.toString()) as [string, ...unknown[]], at: performance.now() }));
      await until(() => ws.readyState === ws.OPEN, 10_000, 5);
      return { ws, got, say: (...msg: unknown[]) => ws.send(JSON.stringify(msg)), end: () => got.find((x) => x.msg[0] === 'EOSE' || x.msg[0] === 'CLOSED') };
    };
    return { relay, old, now, connect };
  }
  const needles = { '#t': ['needle'] };
  const slow = (n: number) => Array.from({ length: n }, (_, i) => ({ search: `what nobody has written ${i}` }));

  for (const [title, isFull] of [['come and go', true], ['come', false]] as [string, boolean][])
    it(`has all that was held, each once, though events ${title} meanwhile`, async (t) => {
      const { relay, old, now, connect } = await scene(t, isFull);
      const sk = newSk();
      const fresh = Array.from({ length: 300 }, (_, i) => sign({ kind: 1, created_at: now - 100_000 + ((i * 7919) % 3000), tags: [['t', i % 3 ? 'hay' : 'needle']], content: `${i}` }, sk));
      const [ask, publish] = [await Promise.all(Array.from({ length: 10 }, connect)), await Promise.all(Array.from({ length: 30 }, connect))];
      fresh.forEach((ev, i) => publish[i % 30]!.say('EVENT', ev));
      const oks = () => publish.flatMap((c) => c.got);
      await until(() => oks().length > 0, 10_000, 1);
      // One filter whose matches take long to find; and one that is soon done with, followed by others that take long.
      for (const c of ask.slice(0, 8)) c.say('REQ', 'q', { search: `${'abcdefghij'.repeat(20).split('').join(' ')} needle` });
      for (const c of ask.slice(8)) c.say('REQ', 'q', needles, ...slow(30));
      const first = oks().length;
      await until(() => oks().length === fresh.length && ask.every((c) => c.end()), 40_000);
      await sleep(200);
      const held = new Set(relay.events().map((ev) => ev.id));
      const gone = old.filter((ev) => !held.has(ev.id)).length;
      assert.ok(isFull ? gone > 200 : !gone, 'control');
      const [was, came] = [old, fresh].map((evs) => evs.filter((ev) => ev.tags[0]![1] === 'needle').map((ev) => ev.id)) as [string[], string[]];
      for (const [i, c] of ask.entries()) {
        const end = c.end()!;
        assert.equal(end.msg[0], 'EOSE');
        const got = c.got.filter((x) => x.msg[0] === 'EVENT').map((x) => (x.msg[2] as NostrEvent).id);
        const during = oks().filter((x) => x.at < end.at).length - first;
        if (i > 6) t.diagnostic(`${got.length} events; ${during} others came while it was answered; ${gone} went`);
        assert.ok(during > 5, 'control: events came while it was being answered');
        const missing = was.filter((id) => held.has(id) && got.filter((x) => x === id).length !== 1);
        assert.equal(missing.length, 0, 'of those that were held all the time, so many are missing or came twice');
        if (i > 7) assert.equal(came.filter((id) => !got.includes(id)).length, 0, 'of those that came meanwhile, and were asked for, so many are missing');
        assert.equal(got.filter((id) => !was.includes(id) && !came.includes(id)).length, 0);
      }
    });

  it('has the older ones too when the event it has come to is given up for room', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const file = join(await dirFor(clean), 'relay.jsonl');
    const [now, hex] = [Math.floor(Date.now() / 1000), () => randomBytes(32).toString('hex')];
    // The newest came first, so they are the first to go; and each takes long to look at.
    const old = Array.from({ length: 4_000 }, (_, i): NostrEvent => ({ id: hex(), pubkey: hex(), created_at: now - i, kind: 1, tags: [['t', i % 10 ? 'hay' : 'needle']], content: `${'x'.repeat(1_000)}abcdefghij`, sig: hex() + hex() }));
    await writeFile(file, `${[{ day: Math.floor(now / 86_400) }, ...old].map((x) => JSON.stringify(x)).join('\n')}\n`);
    const relay = await startRelay({ name: 'R', dataFile: file, crowdedPow: 0 /* (what comes did the work) */, maxBytes: old.reduce((sum, ev) => sum + JSON.stringify(ev).length, 0) });
    clean.add(() => relay.close());
    const fresh = Array.from({ length: 34 }, (_, i) => sign({ kind: 1, created_at: now + 60, tags: [], content: `${i}`.padEnd(120_000, 'y') }, newSk()));
    const [asks, ...publish] = [0, ...fresh].map(() => new WebSocket(relay.url)) as [WebSocket, ...WebSocket[]];
    clean.add(() => [asks, ...publish].forEach((ws) => ws.terminate()));
    await until(() => [asks, ...publish].every((ws) => ws.readyState === 1), 10_000, 5);
    const [got, oks]: [string[], string[]] = [[], []];
    asks.on('message', (m: Buffer) => void got.push(((x) => (x[0] === 'EVENT' ? (x[2] as NostrEvent).id : String(x[0])))(JSON.parse(m.toString()) as unknown[])));
    for (const ws of publish) ws.on('message', (m: Buffer) => void oks.push(`${got.length} ${m.toString()}`));
    asks.send(JSON.stringify(['REQ', 'q', { search: `${'xa '.repeat(20)}needle` }]));
    fresh.forEach((ev, i) => publish[i]!.send(JSON.stringify(['EVENT', ev])));
    await until(() => oks.length === fresh.length && got.some((x) => x === 'EOSE' || x === 'CLOSED'), 40_000);
    const held = new Set(relay.events().map((ev) => ev.id));
    const stayed = old.filter((ev) => held.has(ev.id) && ev.tags[0]![1] === 'needle');
    t.diagnostic(`${old.filter((ev) => !held.has(ev.id)).length} of ${old.length} went; ${got.length - 1} were sent, ${stayed.length} of those asked for are there still; ${oks.filter((x) => x.startsWith('0 ')).length} of ${fresh.length} came before the answer`);
    assert.equal(got.at(-1), 'EOSE', 'control');
    assert.ok(stayed.length > 20 && stayed.length < 200, 'control');
    assert.equal(stayed.filter((ev) => !got.includes(ev.id)).length, 0, 'so many of those that stayed are missing');
  });

  it('comes to an end for each of many who ask at once, and nobody else waits for them', async (t) => {
    const { connect } = await scene(t);
    const many = await Promise.all(Array.from({ length: 40 }, connect));
    for (const c of many) c.say('REQ', 'q', ...slow(32));
    many[0]!.ws.terminate();
    const other = await connect();
    const began = performance.now();
    other.say('REQ', 'q', { ...needles, limit: 10 });
    await until(() => !!other.end(), 30_000, 5);
    const took = other.end()!.at - began;
    await until(() => many.slice(1).every((c) => c.end()), 50_000);
    const ends = many.slice(1).map((c) => String(c.end()!.msg[2] ?? 'EOSE'));
    t.diagnostic(`a short question took ${took.toFixed(0)} ms; the long ones ended with ${JSON.stringify(Object.fromEntries([...new Set(ends)].map((e) => [e, ends.filter((x) => x === e).length])))}`);
    assert.ok(took < 3000, `it waited for the others: ${took.toFixed(0)} ms`);
    assert.ok(ends.some((e) => e.startsWith('error: too much is asked')), 'control: there were more than are kept waiting');
  });

  it('is given up, with its client, if too much is found for it before it is answered', async (t) => {
    const { connect } = await scene(t, false);
    const [many, publish] = [await Promise.all(Array.from({ length: 19 }, connect)), await Promise.all(Array.from({ length: 4 }, connect))];
    // (Of a kind that is only passed on: the relay holds none of them.)
    const sk = newSk();
    const events = Array.from({ length: 300 }, (_, i) => sign({ kind: 20_001, content: `${i}`.padEnd(240_000, 'y'), tags: [] }, sk));
    const long = { search: `${'abcdefghij'.repeat(20).split('').join(' ')} needle` };
    for (const c of many) c.say('REQ', 'q', { kinds: [20_001] }, long, long, long);
    events.forEach((ev, i) => publish[i % 4]!.say('EVENT', ev));
    const oks = () => publish.flatMap((c) => c.got);
    await until(() => oks().length === 300, 50_000);
    const [gone, done] = [many.filter((c) => c.ws.readyState === c.ws.CLOSED).length, many.filter((c) => c.end()).length];
    t.diagnostic(`${oks().filter((x) => x.msg[2]).length} events of 240 kB came, 72 MB, while ${many.length} clients waited for their answers: ${gone} were let go, ${done} were answered`);
    assert.ok(oks().every((x) => x.msg[2]) && done < 3, 'control');
    assert.ok(gone >= 5, 'it holds for them whatever comes until they are answered, however much that is');
  });
});

describe('a relay to which more comes than it can pass on', { timeout: 60_000 }, () => {
  it('takes no more for a while, instead of keeping all of it in memory', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const relay = await startRelay({ name: 'R', crowdedPow: 0, maxBytes: 2_000_000 });
    clean.add(() => relay.close());
    const names = Array.from({ length: 60 }, (_, i) => `n${i}`);
    const connect = async () => {
      const ws = new WebSocket(relay.url);
      clean.add(() => ws.terminate());
      const got: unknown[][] = [];
      ws.on('message', (m: Buffer) => void got.push(JSON.parse(m.toString()) as unknown[]));
      await until(() => ws.readyState === ws.OPEN, 10_000, 5);
      return { ws, got };
    };
    // Questions that no event answers, but it takes a while to see that.
    const listeners = await Promise.all(Array.from({ length: 12 }, connect));
    const filter = Object.fromEntries([...names.map((n) => [`#${n}`, ['x']]), ['#z', ['z']]]);
    for (const { ws } of listeners) for (let i = 0; i < 15; i++) ws.send(JSON.stringify(['REQ', `${i}`, ...Array.from({ length: 32 }, () => filter)]));
    await until(() => listeners.every((c) => c.got.length === 15), 30_000);
    assert.ok(listeners.every((c) => c.got.every((m) => m[0] === 'EOSE')), 'control');
    const event = (i: number) => sign({ kind: 1, content: 'y'.repeat(60_000), tags: [...names.map((n) => [n, 'x']), ['i', `${i}`]] }, newSk());
    const strangers = await Promise.all(Array.from({ length: 300 }, connect));
    strangers.forEach(({ ws }, i) => ws.send(JSON.stringify(['EVENT', event(i)])));
    await until(() => strangers.every((c) => c.got.length), 50_000);
    const refused = strangers.flatMap((c) => c.got).filter((m) => !m[2]).map((m) => String(m[3]));
    t.diagnostic(`of ${strangers.length} events of 60 kB, ${refused.length} were not taken: ${[...new Set(refused)].join('; ')}`);
    assert.ok(refused.length > 50 && refused.length < 250, 'all of them wait in memory to be passed on, however many come');
    // It passes them on, and takes more.
    await until(async () => {
      strangers[0]!.got.length = 0;
      strangers[0]!.ws.send(JSON.stringify(['EVENT', event(1000)]));
      await until(() => strangers[0]!.got.length > 0, 20_000);
      return !!strangers[0]!.got[0]![2];
    }, 30_000, 500);
  });
});
