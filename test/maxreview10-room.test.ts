/**
 * Max-effort review, round four (MAXREVIEW3.md, findings 28 and 29): how a full relay makes room (src/tube/relay.ts: from the
 * day on which most arrived, the oldest of that day first). Says what should hold: strangers cannot use it against what came
 * on other days, nor against those the site names; what a relay holds is what it takes in memory; and what it could not
 * write is not said to be kept. The third case needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { jsonLines, lineFile } from '../src/lib/json-lines.ts';
import { migrateEvent, migrationKeyEvent } from '../src/tube/identity.ts';
import { KIND, PPK_MANIFEST_MIME, PPK_TAG, pubkeyOf, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay, type RelayOptions } from '../src/tube/relay.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, MINT, newSk, noMint, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const DAY = 86_400;
const T0 = Math.floor(Date.now() / 1000) - 100 * DAY;
const video = (d: string, o: { sk?: string; bytes?: number; at?: number; tags?: string[][] } = {}) =>
  sign({ kind: KIND.video, content: '', ...(o.at && { created_at: o.at }), tags: [['d', d], ['title', 'x'.repeat(o.bytes ?? 100)], ['imeta', `m ${PPK_MANIFEST_MIME}`, `x ${'ab'.repeat(32)}`, 'url http://127.0.0.1:1/x'], ['t', PPK_TAG], ...(o.tags ?? [])] }, o.sk ?? newSk());
const named = (events: NostrEvent[]) => new Set(events.map((e) => e.tags[0]![1]!));

/** A relay, days that go by when told to, and answers. */
async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const real = Date.now;
  clean.add(() => void (Date.now = real));
  let days = 0;
  Date.now = () => real() + days * DAY * 1000;
  const dir = await dirFor(clean);
  const start = async (o: Partial<RelayOptions> = {}) => {
    const r = await startRelay({ name: 'R', dataFile: join(dir, 'relay.jsonl'), crowdedPow: 0 /* (floods that did the work) */, maxBytes: 200_000, ...o });
    clean.add(() => r.close());
    return r;
  };
  return { clean, dir, start, day: (n: number) => void (days = n) };
}
/** Sends them one after another; what it says to each: '' if taken, else why not. */
async function publish(url: string, events: NostrEvent[]): Promise<string[]> {
  const ws = new WebSocket(url);
  ws.on('error', () => undefined);
  await new Promise((r) => ws.once('open', r));
  const said: string[] = [];
  for (const ev of events) {
    const answer = new Promise<string>((r) => ws.once('message', (m: Buffer) => {
      const x = JSON.parse(m.toString()) as [string, string, boolean?, string?];
      r(x[0] !== 'OK' ? x.join(' ') : x[2] ? (x[3] ?? '') : `no: ${x[3]}`);
    }));
    ws.send(JSON.stringify(['EVENT', ev]));
    said.push(await answer);
  }
  ws.terminate();
  return said;
}

describe('a full relay, and a stranger who uses its rule for making room', { timeout: 120_000 }, () => {
  it('keeps what came on other days when small events that were planted among it come again, larger', async (t) => {
    const { start, day } = await scene(t);
    const r = await start();
    const sks = Array.from({ length: 4 * 40 }, newSk);
    const honest: string[] = [];
    for (let d = 0; d < 4; d++) {
      day(d);
      const own = Array.from({ length: 5 }, (_, i) => `honest-${d}-${i}`);
      honest.push(...own);
      await publish(r.url, own.map((x) => video(x, { bytes: 1_000 })));
      await publish(r.url, sks.slice(d * 40, d * 40 + 40).map((sk, i) => video(`p${d}-${i}`, { sk, at: T0 })));
    }
    assert.equal(honest.filter((x) => named(r.events()).has(x)).length, 20, 'none is gone before the blow');
    day(10);
    await publish(r.url, sks.map((sk, i) => video(`p${Math.floor(i / 40)}-${i % 40}`, { sk, at: T0 + 1, bytes: 5_000 })));
    const left = honest.filter((x) => named(r.events()).has(x)).length;
    t.diagnostic(`20 honest announcements from four days, 160 small ones planted among them; a week later new versions of those, 5 kB each: ${left} of the 20 are left`);
    assert.equal(left, 20, 'a new version counts for the day of the old one, whatever its size: so that day is where the room is made');
  });

  it('keeps what it had before it wrote days down, through a few days of floods that are smaller than all of that', async (t) => {
    const { dir, start, day } = await scene(t);
    const old = Array.from({ length: 60 }, (_, i) => video(`old-${i}`, { bytes: 1_000, at: T0 + i * DAY }));
    await writeFile(join(dir, 'relay.jsonl'), old.map((e) => `${JSON.stringify(e)}\n`).join(''));
    const r = await start();
    assert.equal(r.events().length, 60);
    for (let d = 0; d < 6; d++) {
      day(d);
      await publish(r.url, Array.from({ length: 25 }, (_, i) => video(`flood-${d}-${i}`, { bytes: 2_000 })));
    }
    const left = old.filter((e) => named(r.events()).has(e.tags[0]![1]!)).length;
    t.diagnostic(`60 announcements of 60 days (87 kB), then six days with a flood of 60 kB each: ${left} of the 60 are left`);
    assert.equal(left, 60, 'all that came before the update counts as one day, the largest: the relay makes room from it first');
  });

  it('of a site that names a creator keeps what the creator sends after a move to a new key, and what says that it moved', { skip: noMint }, async (t) => {
    const { clean, dir } = await scene(t);
    const port = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address() as AddressInfo; s.close(() => r(p)); }); });
    const [creator, recovery, next] = [newSk(), newSk(), newSk()];
    const open = async () => {
      const s = await startSite({ dir: join(dir, 'site'), appDir: dir, port: await port(), relayPort: await port(), crowdedPow: 0, mirrors: [], mint: MINT, initialPolicy: { name: 'Open', creators: { mode: 'open', allow: [pubkeyOf(creator)] }, topics: {} } } as unknown as Parameters<typeof startSite>[0]);
      clean.add(() => s.close().catch(() => undefined));
      return s;
    };
    let s = await open();
    const events = {
      'the video of the old key': video('old', { sk: creator }),
      'which key may name a new one': migrationKeyEvent(creator, recovery),
      'the new key': migrateEvent(recovery, next),
      'the video of the new key': video('new', { sk: next, tags: [['=', pubkeyOf(creator)]] }),
    };
    assert.deepEqual(await publish(s.relayUrl!, Object.values(events)), ['', '', '', '']);
    // A flood of 75 MB on the same day.
    const flood = await publish(s.relayUrl!, Array.from({ length: 300 }, (_, i) => video(`f${i}`, { bytes: 250_000 })));
    assert.equal(flood.filter((x) => x !== '').length, 0);
    const gone = async () => {
      const ws = new WebSocket(s.relayUrl!);
      clean.add(() => ws.terminate());
      await new Promise((r) => ws.once('open', r));
      const there = new Set<string>();
      let done = false;
      ws.on('message', (m: Buffer) => {
        const x = JSON.parse(m.toString()) as [string, string, NostrEvent];
        if (x[0] === 'EVENT') there.add(x[2].id);
        if (x[0] === 'EOSE') done = true;
      });
      ws.send(JSON.stringify(['REQ', 'q', { ids: Object.values(events).map((e) => e.id) }]));
      await until(() => done, 20_000, 5);
      return Object.entries(events).filter(([, e]) => !there.has(e.id)).map(([what]) => what);
    };
    const before = await gone();
    await s.close();
    s = await open();
    const after = await gone();
    t.diagnostic(`after a flood of 75 MB, gone: ${before.join(', ') || 'nothing'}; after a restart: ${after.join(', ') || 'nothing'}`);
    assert.deepEqual([before, after], [[], []], 'the site names this creator, and still lets go of what is signed with other keys of theirs');
  });

  it('that cannot take an event gives nothing up for it', async (t) => {
    const { start } = await scene(t);
    const sk = newSk();
    const r = await start({ lasting: () => (ev: NostrEvent) => ev.pubkey === pubkeyOf(sk) });
    await publish(r.url, Array.from({ length: 5 }, (_, i) => video(`honest-${i}`, { bytes: 1_000 })));
    await publish(r.url, Array.from({ length: 5 }, (_, i) => video(`named-${i}`, { sk, bytes: 30_000 })));
    const [said] = await publish(r.url, [video('large', { bytes: 100_000 })]);
    const left = [...named(r.events())].filter((x) => x.startsWith('honest')).length;
    t.diagnostic(`it says "${said}"; ${left} of 5 others are left`);
    assert.match(said!, /full/);
    assert.equal(left, 5, 'it lets go of all that it may, and then refuses all the same');
  });
});

describe('what a relay holds', { timeout: 120_000 }, () => {
  it('is what it takes in memory: 64 MB of events with many tags do not end a site at each start', async (t) => {
    const { dir } = await scene(t);
    const file = join(dir, 'relay.jsonl');
    const one = video('x');
    const tags = Array.from({ length: 60_000 }, () => []);
    const f = lineFile(file);
    for (let i = 0; i < 330; i++) await f.add({ ...one, id: randomBytes(32).toString('hex'), pubkey: randomBytes(32).toString('hex'), created_at: T0 + i, tags: [['d', `${i}`], ...tags] });
    const program = `import { startRelay } from ${JSON.stringify(new URL('../src/tube/relay.ts', import.meta.url).href)};
const r = await startRelay({ name: 'R', dataFile: ${JSON.stringify(file)} });
globalThis.gc();
console.log('ready', r.events().length, Math.round(process.memoryUsage().heapUsed / 1e6));
process.exit(0);`;
    // (587 MB is what Node allows itself on a computer, or in a container, of 1 GB.)
    const p = spawn(process.execPath, ['--max-old-space-size=560', '--expose-gc', '--import', 'tsx', '--input-type=module', '-e', program], { cwd: new URL('..', import.meta.url).pathname });
    let out = '';
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (out += x.toString()));
    await new Promise((r) => p.once('exit', r));
    const [, held, mb] = /ready (\d+) (\d+)/.exec(out) ?? [];
    t.diagnostic(held ? `it started: ${held} of 330 events held, ${mb} MB` : `it did not start: ${/FATAL ERROR.*/.exec(out)?.[0] ?? out.slice(-200)}`);
    assert.ok(held, 'it reads the same file at each start, and ends each time, until a person deletes it');
    assert.ok(Number(mb) < 200, `${mb} MB`);
  });

  it('is on disk: an event that could not be written is refused, taken when it is sent again, and the version before it stays until then', { skip: process.getuid?.() === 0 && 'root writes everywhere' }, async (t) => {
    const { dir, start, day } = await scene(t);
    const at = join(dir, 'full-disk');
    await mkdir(at);
    const dataFile = join(at, 'relay.jsonl');
    let r = await start({ dataFile });
    const sk = newSk();
    const [v1, v2, other] = [video('v', { sk, at: T0 }), video('v', { sk, at: T0 + 1 }), video('other')];
    assert.deepEqual(await publish(r.url, [v1]), ['']);
    day(1);
    await chmod(dataFile, 0o400);
    const during = await publish(r.url, [v2, other]);
    const served = r.events().map((e) => e.id);
    await chmod(dataFile, 0o600);
    const again = await publish(r.url, [other, v2]);
    await r.close();
    r = await start({ dataFile });
    const after = r.events().map((e) => e.id);
    t.diagnostic(`while it cannot write it says "${during.join('", "')}"; sent again when it can: "${again.join('", "')}"; after a restart ${after.length} of 2 are there`);
    assert.ok(during.every((x) => x.startsWith('no: error')), 'the creator is not told, and waits for an answer');
    assert.deepEqual(served, [v1.id], 'it serves what it said it could not take, and not the version that it has on disk');
    assert.deepEqual(new Set(after), new Set([v2.id, other.id]), 'it said "duplicate", and the creator believes that it is kept');
    const days: number[] = [];
    for await (const x of jsonLines<{ day?: number; id?: string }>(dataFile)) if (x.day) days.push(x.day); else if (x.id === other.id) break;
    assert.equal(days.at(-1), Math.floor(Date.now() / (DAY * 1000)), 'the line that says on which day it came is missing: it counts for the day before');
  });

  it('leaves no half of a file behind when it cannot be written anew', async (t) => {
    const { dir } = await scene(t);
    const f = lineFile(join(dir, 'x.jsonl'));
    await f.add(1);
    await assert.rejects(f.rewrite((function* () { yield 'x'.repeat(2_000_000); throw new Error('no space left'); })()));
    await f.add(2);
    assert.deepEqual(await readdir(dir), ['x.jsonl'], 'as much as the disk has room for stays there, and keeps it full');
  });
});

describe('a relay that is killed at any moment, with its file written anew again and again', { timeout: 120_000 }, () => {
  it('has all that it said it took (guards the rule)', async (t) => {
    const { dir, start } = await scene(t);
    const file = join(dir, 'relay.jsonl');
    const program = `import { startRelay } from ${JSON.stringify(new URL('../src/tube/relay.ts', import.meta.url).href)};
console.log('ready', (await startRelay({ name: 'R', dataFile: ${JSON.stringify(file)}, maxBytes: 3_000_000 })).url);`;
    const sks = Array.from({ length: 8 }, newSk);
    /** The newest version of each that it said it took. */
    const taken = new Map<string, number>();
    let [n, anew] = [0, 0];
    for (let round = 0; round < 6; round++) {
      const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { cwd: new URL('..', import.meta.url).pathname });
      let out = '';
      p.stdout.on('data', (x: Buffer) => (out += x.toString()));
      await until(() => /ready \S+/.test(out), 20_000, 5);
      const url = /ready (\S+)/.exec(out)![1]!;
      let going = true;
      const senders = sks.map(async (sk, k) => {
        const ws = new WebSocket(url);
        ws.on('error', () => undefined);
        await new Promise((r) => ws.once('open', r));
        while (going) {
          const ev = video(`v${k}`, { sk, at: T0 + ++n, bytes: 60_000 });
          const ok = await new Promise<boolean>((r) => {
            ws.once('close', () => r(false));
            ws.once('message', (m: Buffer) => r((JSON.parse(m.toString()) as [string, string, boolean])[2] === true));
            ws.send(JSON.stringify(['EVENT', ev]));
          });
          if (!ok) break;
          taken.set(`v${k}`, ev.created_at);
        }
        ws.terminate();
      });
      const from = Date.now();
      while (Date.now() - from < 700 + 137 * round) {
        if ((await readdir(dir)).includes('relay.jsonl.new')) anew++;
        await new Promise((r) => setTimeout(r, 1));
      }
      p.kill('SIGKILL');
      await Promise.all(senders);
      going = false;
      const r = await start({ maxBytes: 3_000_000 });
      const has = new Map(r.events().map((e) => [e.tags[0]![1]!, e.created_at]));
      await r.close();
      for (const [d, at] of taken) assert.ok((has.get(d) ?? 0) >= at, `${d}: version ${at - T0} was taken, ${(has.get(d) ?? T0) - T0} is there`);
    }
    t.diagnostic(`${n} versions sent, killed 6 times; a new file was seen being written ${anew} times`);
    assert.ok(anew > 0);
  });
});
