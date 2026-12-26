/**
 * Review of 46158dd (MAXREVIEW3.md): what a site keeps of the videos announced at its relay (submissions.jsonl,
 * src/tube/site-server.ts), and what a relay keeps in its file (src/tube/relay.ts). Runs the site in a program of its own.
 * Says what should hold. The first part needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, stat } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { SITES } from '../src/tube/demo-content.ts';
import { IDENTITY_KIND, migrateEvent } from '../src/tube/identity.ts';
import { KIND, RelayPool, sign } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { relayWritePolicy } from '../src/tube/site.ts';
import { Cleanup, MINT, newSk, noMint, sleep, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });

/** The demo's GameHub, with 200 MB of memory. */
async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await dirFor(clean);
  const dir = join(root, 'site');
  await mkdir(dir);
  const start = async () => {
    const o = { dir, appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, initialPolicy: SITES.find((s) => s.id === 'gamehub')!.policy(() => '') };
    const program = `import { startSite } from ${JSON.stringify(new URL('../src/tube/site-server.ts', import.meta.url).href)};\nconsole.log('ready', (await startSite(${JSON.stringify(o)})).relayUrl);`;
    const p = spawn(process.execPath, ['--max-old-space-size=200', '--import', 'tsx', '--input-type=module', '-e', program], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => void p.kill('SIGKILL'));
    const r = { out: '', ended: undefined as string | undefined, relay: () => /ready (\S+)/.exec(r.out)?.[1], kill: () => p.kill('SIGKILL') };
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (r.out = (r.out + x.toString()).slice(-20_000)));
    p.once('exit', (code, signal) => (r.ended = `${code ?? signal}`));
    await until(() => r.ended !== undefined || !!r.relay(), 30_000);
    return r;
  };
  /** Announce videos that the site refuses, one after another, as anyone may (or other events); how many were answered. */
  const announce = async (relay: string, times: number, titleBytes: number, kind: number = KIND.video) => {
    const ws = new WebSocket(relay);
    ws.on('error', () => undefined);
    await until(() => ws.readyState === ws.OPEN, 5_000);
    let [answered, refused] = [0, 0];
    ws.on('message', (m: Buffer) => {
      const [kind, , ok] = JSON.parse(m.toString()) as [string, string, boolean];
      if (kind === 'OK') (answered++, ok || refused++);
    });
    for (let i = 0; i < times && ws.readyState === ws.OPEN; i++) {
      ws.send(JSON.stringify(['EVENT', sign({ kind, content: '', tags: [['d', `v${i}`], ['title', 'x'.repeat(titleBytes)]] }, newSk())]));
      if (!(await until(() => answered > i || ws.readyState !== ws.OPEN, 10_000, 1))) break;
    }
    ws.terminate();
    return { answered, refused };
  };
  return { dir, start, announce };
}
const why = (out: string) => out.split('\n').find((x) => /heap out of memory|^\w*Error|\bE[A-Z]{4,}\b/.test(x))?.trim().slice(0, 140) ?? 'nothing said';

describe('a site at whose relay anyone may announce videos', { skip: noMint, timeout: 120_000, concurrency: 2 }, () => {
  for (const [title, bytes, kind] of [
    ['is still there after a stranger announced 1,200 with short titles, all refused (control)', 50, KIND.video],
    ['is still there after a stranger announced 1,200 with long titles, all refused', 250_000, KIND.video],
    // (Carried for anyone, as they are "small and check themselves": src/tube/site.ts, relayWritePolicy.)
    ['is still there after a stranger sent 1,200 long events of the kind that names a new key', 250_000, IDENTITY_KIND.migrationKey],
  ] as [string, number, number][])
    it(title, async (t) => {
      const s = await scene(t);
      const site = await s.start();
      assert.ok(site.relay(), `control: it runs: ${site.out.slice(-300)}`);
      const { answered, refused } = await s.announce(site.relay()!, 1_200, bytes, kind);
      await sleep(500);
      const size = (f: string) => stat(join(s.dir, f)).then((x) => x.size, () => 0);
      const kept = (await size('submissions.jsonl')) + (await size('relay.jsonl'));
      const ended = site.ended;
      site.kill();
      await until(() => site.ended !== undefined);
      const again = await s.start();
      t.diagnostic(`${answered} events of ${bytes} bytes answered, ${refused} of them refused; the site’s files have ${(kept / 1e6).toFixed(1)} MB; the site ${ended === undefined ? 'runs' : `ended (${ended}: ${why(site.out)})`}; started again it ${again.relay() ? 'runs' : `ends (${again.ended}: ${why(again.out)})`}`);
      if (kind === KIND.video) assert.equal(refused, answered, 'control: the site takes none of them');
      assert.equal(ended, undefined, 'what a stranger sends stays in memory and on disk for good, up to 256 kB each, also when it is refused');
      assert.ok(kept < 5e6, 'and the files have no limit either');
      assert.ok(again.relay(), 'it starts again');
    });

  for (const [title, file] of [['starts again after its log of announcements was cut off in the middle of a line (a power cut, a full disk)', 'submissions.jsonl'], ['starts again after its relay’s file was cut off in the middle of a line', 'relay.jsonl']] as [string, string][])
    it(title, async (t) => {
      const s = await scene(t);
      const first = await s.start();
      assert.ok(first.relay(), `control: it runs: ${first.out.slice(-300)}`);
      await s.announce(first.relay()!, 3, 50);
      first.kill();
      await until(() => first.ended !== undefined);
      const again = await s.start();
      assert.ok(again.relay(), `control: killed, it starts again: ${again.out.slice(-300)}`);
      again.kill();
      await until(() => again.ended !== undefined);
      await appendFile(join(s.dir, file), '{"at":1766');
      const last = await s.start();
      t.diagnostic(`with a last line of 10 bytes in ${file}, the site ${last.relay() ? 'starts' : `ends (${last.ended}: ${why(last.out)})`}`);
      assert.ok(last.relay(), 'one half line, and the site does not start until a person mends the file');
    });

  it('goes on when it cannot write that log (a full disk)', async (t) => {
    const s = await scene(t);
    await mkdir(join(s.dir, 'submissions.jsonl')); // (stands for the full disk: the write fails in the same place)
    const site = await s.start();
    assert.ok(site.relay(), `control: it runs: ${site.out.slice(-300)}`);
    await s.announce(site.relay()!, 1, 50);
    await sleep(1000);
    t.diagnostic(`after one refused announcement the site ${site.ended === undefined ? 'runs' : `ended (${site.ended}: ${why(site.out)})`}`);
    assert.equal(site.ended, undefined, 'the write is started and nobody looks at how it ends: an unhandled rejection ends the whole site');
  });
});

describe('a relay', { timeout: 60_000 }, () => {
  /** Version `i` of a video, about 100 kB. */
  const version = (sk: string, i: number) => sign({ kind: KIND.video, created_at: 1_760_000_000 + i, content: '', tags: [['d', 'v'], ['title', `${String(i).padStart(6)} ${'x'.repeat(100_000)}`]] } as Parameters<typeof sign>[0], sk);
  const start = async (clean: Cleanup, o: object) => {
    const relay = await startRelay({ name: 'R', ...o });
    const pool = new RelayPool([relay.url]);
    clean.add(() => (pool.close(), relay.close()));
    return { relay, publish: async (ev: ReturnType<typeof sign>) => (await pool.publish(ev)).get(relay.url)!, close: () => (pool.close(), relay.close()) };
  };

  it('has in its file about what it holds, however often one event is replaced', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dataFile = join(await dirFor(clean), 'relay.jsonl');
    const first = await start(clean, { dataFile });
    const sk = newSk();
    for (let i = 0; i < 300; i++) assert.equal((await first.publish(version(sk, i))).ok, true, 'control: taken');
    const { size } = await stat(dataFile);
    await first.close();
    const held = (await start(clean, { dataFile })).relay.events();
    t.diagnostic(`one event of 100 kB, replaced 299 times: the file has ${(size / 1e6).toFixed(1)} MB; started again, the relay holds ${held.length} event, ${held[0]?.id === version(sk, 299).id || held[0]?.created_at === 1_760_000_299 ? 'the newest' : 'an older one'}`);
    assert.deepEqual(held.map((e) => e.created_at), [1_760_000_299], 'control: the newest, and only that');
    assert.ok(size < 5e6, 'every version stays on disk for good: one event that is replaced again and again fills it, and all of it is read at each start');
  });

  it('full of what it never gives up, takes no more, says so, and still takes a newer version of what it has', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const told: boolean[] = [];
    // (Else it makes room from the day on which most arrived: test/relay-full.test.ts.)
    const r = await start(clean, { maxBytes: 1_000_000, lasting: () => true, onSubmission: (_: unknown, taken: boolean) => void told.push(taken) });
    const sks = Array.from({ length: 12 }, newSk);
    const answers = [];
    for (const sk of sks) answers.push(await r.publish(version(sk, 0)));
    const newer = await r.publish(version(sks[0]!, 1));
    t.diagnostic(`12 events of 100 kB, room for 1 MB: ${answers.filter((x) => x.ok).length} taken, then “${answers.at(-1)!.message}”; a newer version of the first: ${newer.ok ? 'taken' : 'refused'}`);
    assert.equal(answers.filter((x) => x.ok).length, 9, 'it holds what it has room for');
    assert.match(answers.at(-1)!.message, /full/, 'and says why it takes no more');
    assert.equal(newer.ok, true, 'a creator can still change what is there');
    assert.deepEqual(told, [...answers.map((x) => x.ok), true], 'and whoever keeps the log hears the same as the sender');
  });

  it('of a site carries whatever event a creator can sign to move to a new key: there can be only one (guards the fix)', (t) => {
    const refuses = relayWritePolicy({ ...SITES.find((s) => s.id === 'gamehub')!.policy(() => ''), pubkey: 'f'.repeat(64) }, () => false, () => []);
    const [carried, notSigned] = [[] as number[], [] as number[]];
    for (const n of [0, 500, 5_000, 7_000, 9_000, 100_000]) {
      let ev;
      try {
        ev = migrateEvent(newSk(), newSk(), { message: 'x'.repeat(n) });
      } catch {
        notSigned.push(n);
        continue;
      }
      assert.equal(refuses(ev), undefined, `signed with a message of ${n} characters, and the site refuses it: that creator’s viewers there never learn of the new key`);
      carried.push(n);
    }
    t.diagnostic(`messages of ${carried.join(', ')} characters: carried; of ${notSigned.join(', ') || 'no other length'}: not signed at all`);
    assert.ok(carried.includes(5_000), 'a longer message is possible');
  });
});
