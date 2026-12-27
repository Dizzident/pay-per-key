/**
 * One command for each part of a network (src/cli/start.ts, docs/guide/): a site, a creator who puts a video in a folder,
 * a seeder. Started as people do, as programs of their own. Needs a test mint (PPK_MINT) and ffmpeg.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseVideo, KIND, RelayPool, type VideoInfo } from '../src/tube/nostr.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, noMint, until } from './reviewret-lib.ts';

/** The first of ten ports in a row that are free now. */
async function tenPorts(): Promise<number> {
  const free = (port: number) => new Promise<boolean>((r) => { const s = createServer().once('error', () => r(false)).listen(port, '127.0.0.1', () => s.close(() => r(true))); });
  for (;;) {
    const at = 20_000 + Math.floor(Math.random() * 1000) * 10;
    if ((await Promise.all(Array.from({ length: 10 }, (_, i) => free(at + i)))).every(Boolean)) return at;
  }
}

describe('a network made by its parts, one command each', { skip: noMint, timeout: 240_000 }, () => {
  it('a site, a creator who drops a video in a folder, and a seeder; and each starts again without options', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-start-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const start = (role: string, ...more: string[]) => {
      const p: ChildProcess & { said?: string } = spawn(process.execPath, ['--import', 'tsx', 'src/cli/start.ts', role, '--dir', join(root, role), ...more], { cwd: new URL('..', import.meta.url).pathname });
      p.said = '';
      for (const s of [p.stdout!, p.stderr!]) s.on('data', (d) => (p.said += d));
      const over = new Promise<number | null>((r) => p.once('exit', r));
      clean.add(() => void p.kill());
      return { p, over, said: () => p.said!, says: async (re: RegExp, ms = 60_000) => assert.ok(await until(() => re.test(p.said!) || p.exitCode !== null, ms) && re.test(p.said!), `${role} did not say ${re}:\n${p.said}`), end: async () => (p.kill(), await over) };
    };
    const ports = await tenPorts();
    const at = `http://127.0.0.1:${ports}`;

    // Each says what is missing.
    const [lost, unnamed] = [start('creator', '--name', 'Ada', '--join', at), start('site')];
    assert.equal(await lost.over, 1);
    assert.match(lost.said(), /No site answers at .* Is it running\?/);
    assert.equal(await unnamed.over, 1);
    assert.match(unnamed.said(), /--name/);

    const site = start('site', '--name', 'Corner', '--mint', MINT, '--port', String(ports));
    await site.says(/Corner is up: /);
    assert.equal((await fetch(`${at}/`)).status, 200);
    const config = (await (await fetch(`${at}/config.json`)).json()) as { relays: { url: string }[]; ohttp?: { relay: string }; vault?: string };
    assert.ok(config.ohttp?.relay && config.vault, 'viewers’ addresses are hidden, and their money is apart, without asking for it');

    const creator = start('creator', '--name', 'Ada', '--join', at, '--port', String(ports + 7));
    await creator.says(/Put videos in: /);
    assert.match(creator.said(), /Keep a copy of \S+/, 'told what to keep safe: the whole folder');
    assert.match(creator.said(), /write down the twelve words in this file and delete it[^]*?: \S+recovery\.json/);
    const folder = join(root, 'creator', 'videos');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'waves.json'), JSON.stringify({ title: 'Waves at dusk', price: 2, tags: ['nature'] }));
    // (Under another name while it is written: as a browser or a camera does.)
    await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine', '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-f', 'mp4', join(folder, 'waves.part')]);
    await rename(join(folder, 'waves.part'), join(folder, 'waves.mp4'));
    await creator.says(/published "Waves at dusk": 2 sat/);

    // A seeder whose money is of another mint does not start here, and its folder stays as it is.
    await mkdir(join(root, 'elsewhere'));
    const theirs = JSON.stringify({ name: 'Eve', join: at, ecashOf: 'http://127.0.0.1:1' });
    await writeFile(join(root, 'elsewhere', 'settings.json'), theirs);
    const elsewhere = start('seeder', '--dir', join(root, 'elsewhere'));
    assert.equal(await elsewhere.over, 1);
    assert.match(elsewhere.said(), /ecash of the mint http:\/\/127\.0\.0\.1:1/);
    assert.equal(await readFile(join(root, 'elsewhere', 'settings.json'), 'utf8'), theirs);

    // A viewer finds it on the network's relay, and buys a key.
    const pool = new RelayPool(config.relays.map((r) => r.url));
    clean.add(() => pool.close());
    const find = async () => (await pool.query([{ kinds: [KIND.video] }])).events.map(parseVideo).filter((v): v is VideoInfo => !!v);
    const [video, ...others] = await find();
    assert.equal(others.length, 0);
    assert.equal(video!.title, 'Waves at dusk');
    const w = await ViewerWallet.open(MINT);
    await w.topUp(20);
    const buy = async () => (await fetch(`${video!.keyServer}/content/${video!.d}/key/0`, { headers: { 'X-Cashu': (await w.pay(2)).token } })).status;
    assert.equal(await buy(), 200);

    const seeder = start('seeder', '--name', 'Sam', '--join', at, '--port', String(ports + 8));
    await seeder.says(/Sam is up at/);

    // All again, with nothing said but where.
    assert.equal(await seeder.end(), 0);
    assert.equal(await creator.end(), 0);
    const again = start('creator');
    await again.says(/Ada is up, and holds [1-9]\d* sat/);
    assert.doesNotMatch(again.said(), /NEW KEYS/);
    assert.equal(await buy(), 200);
    assert.equal(Object.keys(JSON.parse(await readFile(join(root, 'creator', 'published.json'), 'utf8')) as object).length, 1);
    assert.equal((await find()).length, 1, 'published once');
    assert.equal(await again.end(), 0);
    assert.equal(await site.end(), 0);
  });
});
