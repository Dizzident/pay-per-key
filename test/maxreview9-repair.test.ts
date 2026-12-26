/**
 * Review of 46158dd (MAXREVIEW3.md): `npm run tube:backup -- --watch` (src/cli/tube-backup.ts), unattended: a host loses
 * its piece and no other host can be had in that minute; the mint is away for some seconds, or the disk is full. And a run
 * that cannot read the record of its backup. Runs the program itself, against a relay and hosts of its own. Says what should
 * hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { startChecker } from '../src/tube/checker.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, MINT, host, makeVideo, noMint, seeder, sleep, until } from './reviewret-lib.ts';
import { dirFor, front, FROM_A_PROXY } from './maxreview3-lib.ts';

/** The creator's line to the relay, which can be cut. */
async function lineTo(clean: Cleanup, port: number) {
  const open = new Set<Socket>();
  let cut = false;
  const server = createServer((c) => {
    if (cut) return void c.destroy();
    const up = connect(port, '127.0.0.1');
    for (const x of [c, up]) {
      open.add(x);
      x.on('error', () => undefined);
      x.on('close', () => (open.delete(x), c.destroy(), up.destroy()));
    }
    c.pipe(up).pipe(c);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const drop = () => open.forEach((x) => x.destroy());
  clean.add(() => (drop(), server.close()));
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, cut: (on: boolean) => ((cut = on), on && drop()) };
}

/** A creator with a video on a relay, three storage hosts, and the program. */
async function scene(t: TestContext, mint: (clean: Cleanup) => Promise<string>) {
  const clean = new Cleanup();
  t.after(clean.run);
  const mintUrl = await mint(clean);
  const root = join(await dirFor(clean), 'tube');
  await mkdir(root);
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const line = await lineTo(clean, Number(new URL(relay.url).port));
  const pool = new RelayPool([relay.url]);
  clean.add(() => pool.close());
  const add = async (pricePerGBMonth: number) => {
    const h = await seeder(root, pool, { mintUrl, storage: { pricePerGBMonth, periodSec: 4, graceSec: 600 } });
    clean.add(() => h.close());
    return h;
  };
  const hosts = [await add(10), await add(10), await add(10)];
  await writeFile(join(root, 'network.json'), JSON.stringify({ mint: mintUrl, relays: [{ url: line.url }] }));
  const { creator } = await loadOrCreateCreator(root, 'Ada');
  const video = makeVideo({ title: 'Conway', segments: 3 });
  const mirror = await host([video]);
  clean.add(async () => mirror.close());
  await pool.publish(sign(videoEvent({
    contentId: video.manifest.contentId, title: 'Conway', summary: '', hashtags: [], duration: 12, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}`],
    thumbnailUrls: [], dim: '1x1', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://127.0.0.1:1', mint: mintUrl,
  }), creator.nostrSk));
  const run = (...args: string[]) => {
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/tube-backup.ts', '--root', root, '--name', 'Ada', '--title', 'Conway', '--k', '2', '--n', '3', ...args], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => void p.kill('SIGKILL'));
    const r = { out: '', code: undefined as number | null | undefined, stop: () => p.kill('SIGINT') };
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (r.out += x.toString()));
    p.once('exit', (code) => (r.code = code));
    return r;
  };
  const file = join(creatorDir(root, creator.slug), 'backups', `${video.manifestSha256}.json`);
  const record = async () => JSON.parse(await readFile(file, 'utf8')) as { checks: number; placements: { state: string }[]; vouchers?: { state: string }[] };
  const held = async () => (await record()).placements.filter((p) => p.state === 'ok').length;
  return { clean, root, line, add, hosts, run, file, record, held };
}

const CASES: [string, 'there' | 'later' | 'relay away'][] = [
  ['if another host is there (control)', 'there'],
  ['also if another host comes only a little later', 'later'],
  ['also if the creator had no line to the relay in that minute', 'relay away'],
];

describe('a run that keeps watch over a backup at three hosts replaces the piece that one of them lost', { skip: noMint, timeout: 120_000, concurrency: true }, () => {
  for (const [title, spare] of CASES)
    it(title, async (t) => {
      const { line, add, hosts, run, held } = await scene(t, async () => MINT);
      if (spare !== 'later') await add(20); // (dearer, so not among the first three)
      const watch = run('--watch');
      assert.ok(await until(async () => watch.out.includes('checking each host') && hosts.every((h) => h.storage!.stats.periodsPaid > 0), 40_000), `control: it keeps watch: ${watch.out.slice(-400)}`);
      if (spare === 'relay away') line.cut(true);
      await hosts[0]!.storage!.wipe();
      assert.ok(await until(() => /moved it to|no new host available/.test(watch.out), 30_000), `control: it notices: ${watch.out.slice(-400)}`);
      assert.equal(watch.out.includes('no new host available'), spare !== 'there', 'control: whether there is another host at that moment');
      if (spare === 'later') await add(10);
      line.cut(false);
      const began = Date.now();
      const replaced = await until(async () => (await held()) === 3, 45_000, 500);
      const took = (Date.now() - began) / 1000;
      const alive = watch.code === undefined;
      watch.stop();
      await until(() => watch.code !== undefined, 10_000);
      const byHand = run();
      await until(() => byHand.code !== undefined, 30_000);
      t.diagnostic(`${await held()} of 3 pieces are held: ${replaced ? `replaced ${took.toFixed(0)} s` : 'not replaced within 45 s'} after there was another host to have it (periods of 4 s; still running: ${alive}); after one more run by hand (exit ${byHand.code}): ${await held()} of 3`);
      assert.ok(replaced, 'a piece that finds no new host in the round that finds it lost is not tried again until another piece is lost: check() returns new losses only, and repair() is called only for those');
    });
});

describe('a run that keeps watch over a backup, after the creator had left it to a checker and came back', { skip: noMint, timeout: 120_000, concurrency: true }, () => {
  for (const [title, away] of [['goes on looking after the pay that is left over (control)', false], ['goes on also if the mint is away for some seconds when it looks after that pay', true]] as [string, boolean][])
    it(title, async (t) => {
      let mint!: Awaited<ReturnType<typeof front>>;
      const { clean, root, hosts, run, record } = await scene(t, async (c) => (mint = await front(c)).url);
      const checker = await startChecker({ name: 'C', dir: join(root, 'checker'), allow: () => true, tickMs: 60_000, ohttp: false });
      clean.add(() => checker.close());
      for (const args of [[], ['--leave', '20', '--checkers', checker.url], ['--back']]) {
        const r = run(...args);
        await until(() => r.code !== undefined, 40_000);
        assert.equal(r.code, 0, `control: ${args[0] ?? 'the first run'}: ${r.out.slice(-400)}`);
      }
      const left = (await record()).vouchers?.filter((v) => v.state === 'held').length ?? 0;
      assert.ok(left > 30, 'control: most of the pay is left over');
      // Its own question about the mint's keys comes second, after the wallet's.
      let [asked, back] = [0, 0];
      mint.instead = (path) => (path === '/v1/info' && ++asked === 2 && away ? ((back = Date.now() + 6_000), [503, FROM_A_PROXY]) : back > Date.now() ? [503, FROM_A_PROXY] : undefined);
      const watch = run('--watch');
      await until(() => watch.code !== undefined || (asked >= 2 && back < Date.now()), 40_000);
      const [checks, paid] = [(await record()).checks, hosts.reduce((x, h) => x + h.storage!.stats.periodsPaid, 0)];
      await sleep(15_000);
      const more = [(await record()).checks - checks, hosts.reduce((x, h) => x + h.storage!.stats.periodsPaid, 0) - paid];
      t.diagnostic(`${left} payments left over; ${away ? 'the mint was away for 6 s' : 'the mint was there'}; the run ${watch.code === undefined ? 'goes on' : `ended (${watch.code}: ${/^\w*Error.*$/m.exec(watch.out)?.[0].slice(0, 120) ?? 'nothing said'})`}; in the next 15 s: ${more[0]} looks at hosts, ${more[1]} periods paid`);
      assert.equal(asked >= 2, true, 'control: it asked');
      assert.equal(watch.code, undefined, 'one question that the mint does not answer ends the program that is to keep the backup alive');
      assert.ok(more[0]! >= 3 && more[1]! >= 3, 'control: it goes on checking and paying');
    });
});

describe('a run that keeps watch over a backup while its record cannot be written', { skip: noMint || (process.getuid?.() === 0 && 'root writes to every folder'), timeout: 120_000 }, () => {
  it('goes on once that is over, and has paid no host twice', async (t) => {
    const { hosts, run, file, record } = await scene(t, async () => MINT);
    const paid = () => hosts.map((h) => h.storage!.stats.periodsPaid);
    const watch = run('--watch');
    assert.ok(await until(() => paid().every((n) => n > 0), 40_000), `control: it pays: ${watch.out.slice(-400)}`);
    const [began, before] = [Date.now(), paid()];
    await chmod(join(file, '..'), 0o500); // (stands for a full disk: no new file can be written beside the old one)
    await until(() => watch.code !== undefined, 12_000);
    await chmod(join(file, '..'), 0o700);
    const checks = (await record()).checks;
    await until(async () => (await record()).checks >= checks + 6, 20_000, 500);
    const more = (await record()).checks - checks;
    const [periods, got] = [(Date.now() - began) / 4000, paid().map((n, i) => n - before[i]!)];
    t.diagnostic(`its record could not be written for 12 s; the run ${watch.code === undefined ? 'goes on' : `ended (${watch.code}: ${/^.*Error: .*$/m.exec(watch.out)?.[0].trim().slice(0, 100) ?? 'nothing said'})`}; ${more} more looks at hosts are on record; in ${periods.toFixed(1)} periods the hosts got ${got.join(', ')} payments`);
    assert.equal(watch.code, undefined, 'one write that fails ends the program that is to keep the backup alive');
    assert.ok(more >= 6, 'it writes its record again');
    assert.ok(got.every((n) => n <= periods + 1.5), 'and what it paid meanwhile is not paid again');
  });
});

describe('a creator who had left the backup to a checker comes back', { skip: noMint || (process.getuid?.() === 0 && 'root reads every file'), timeout: 120_000, concurrency: true }, () => {
  for (const [title, unreadable] of [['and has the pay that is left over (control)', false], ['and has it also if the record could not be read at the first try', true]] as [string, boolean][])
    it(title, async (t) => {
      const { clean, root, hosts, run, file, record } = await scene(t, async () => MINT);
      const checker = await startChecker({ name: 'C', dir: join(root, 'checker'), allow: () => true, tickMs: 60_000, ohttp: false });
      clean.add(() => checker.close());
      const done = async (...args: string[]) => {
        const r = run(...args);
        await until(() => r.code !== undefined, 40_000);
        return r;
      };
      for (const args of [[], ['--leave', '20', '--checkers', checker.url]]) {
        const r = await done(...args);
        assert.equal(r.code, 0, `control: ${args[0] ?? 'the first run'}: ${r.out.slice(-400)}`);
      }
      const before = (await record()).vouchers?.length ?? 0;
      assert.equal(before, 60, 'control: pay for 20 periods at three hosts is made ahead');
      // (Stands for a file that a run with sudo left behind, or a network share that fails for a moment: it cannot be read, but the folder can be written.)
      if (unreadable) await chmod(file, 0o200);
      const first = await done('--back');
      await chmod(file, 0o600);
      const after = (await record()).vouchers?.length ?? 0;
      const pieces = hosts.reduce((x, h) => x + h.storage!.stats.pieces, 0);
      t.diagnostic(`the run ended with ${first.code}${first.code ? ` (${/^.*(?:Error|cannot read).*$/m.exec(first.out)?.[0].trim().slice(0, 140) ?? 'nothing said'})` : ''}; the record has the refund keys of ${after} of ${before} payments made ahead; the hosts hold ${pieces} pieces, for a backup of 3`);
      assert.equal(after, before, 'the only keys that can take back the pay locked ahead were written over by the record of a second backup');
      assert.equal(pieces, 3, 'and the hosts are paid for a second set of pieces');
    });
});
