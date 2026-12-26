/**
 * Review of a8f2d54 (MAXREVIEW3.md): `npm run tube:backup` (src/cli/tube-backup.ts) run a second time for a video that
 * another run keeps watch over. Runs the program itself, against a relay, three hosts and a checker of its own. Says what
 * should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KIND, RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startChecker } from '../src/tube/checker.ts';
import { creatorDir, loadOrCreateCreator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, MINT, host, makeVideo, noMint, seeder, sleep, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const CASES: [string, 'alone' | 'watching' | 'paused'][] = [
  ['and what it locked for the hosts stays on record (control)', 'alone'],
  ['and what it locked for the hosts stays on record, or it says why not, while another run keeps watch (--watch)', 'watching'],
  // (The shell calls that "stopped", as the program asks for. After 30 s it no longer counts as running.)
  ['and what it locked for the hosts stays on record, also when a run that kept watch was paused (Ctrl-Z) and goes on afterwards', 'paused'],
];

describe('a creator goes away and leaves a backup to a checker (--leave)', { skip: noMint, timeout: 170_000 }, () => {
  for (const [title, other] of CASES)
    it(title, async (t) => {
      const watching = other !== 'alone';
      const clean = new Cleanup();
      t.after(clean.run);
      const root = join(await dirFor(clean), 'tube');
      await mkdir(root);
      const relay = await startRelay({ name: 'R' });
      clean.add(() => relay.close());
      const pool = new RelayPool([relay.url]);
      clean.add(() => pool.close());
      const hosts: Awaited<ReturnType<typeof seeder>>[] = [];
      for (let i = 0; i < 3; i++) hosts.push(await seeder(root, pool, { storage: { pricePerGBMonth: 10, periodSec: 8, graceSec: 600 } }));
      clean.add(async () => void (await Promise.all(hosts.map((h) => h.close()))));
      const checker = await startChecker({ name: 'C', dir: join(root, 'checker'), allow: (url: string) => hosts.some((h) => h.url === url), tickMs: 60_000 });
      clean.add(() => checker.close());
      await writeFile(join(root, 'network.json'), JSON.stringify({ mint: MINT, relays: [{ url: relay.url }] }));
      const { creator } = await loadOrCreateCreator(root, 'Ada');
      const video = makeVideo({ title: 'Conway', segments: 3 });
      const mirror = await host([video]);
      clean.add(async () => mirror.close());
      await pool.publish(sign(videoEvent({
        contentId: video.manifest.contentId, title: 'Conway', summary: '', hashtags: [], duration: 12, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}`],
        thumbnailUrls: [], dim: '1x1', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://127.0.0.1:1', mint: MINT,
      }), creator.nostrSk));
      assert.equal((await pool.query([{ kinds: [KIND.video] }])).events.length, 1, 'control: the video is published');

      const run = (...args: string[]) => {
        const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/tube-backup.ts', '--root', root, '--name', 'Ada', '--title', 'Conway', '--k', '2', '--n', '3', ...args], { cwd: new URL('..', import.meta.url).pathname });
        clean.add(async () => void p.kill('SIGKILL'));
        const r = { out: '', code: undefined as number | null | undefined, signal: (s: NodeJS.Signals) => p.kill(s) };
        for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (r.out += x.toString()));
        p.once('exit', (code) => (r.code = code));
        return r;
      };
      const file = join(creatorDir(root, creator.slug), 'backups', `${video.manifestSha256}.json`);
      const onRecord = async () => {
        const s = JSON.parse(await readFile(file, 'utf8')) as { vouchers?: { amount: number }[]; checkers?: unknown[]; checks: number };
        return { sat: (s.vouchers ?? []).reduce((x, v) => x + v.amount, 0), checkers: s.checkers?.length ?? 0, checks: s.checks };
      };

      const first = run(...(watching ? ['--watch'] : []));
      await until(() => (watching ? first.out.includes('checking each host') : first.code !== undefined), 40_000);
      assert.ok(watching ? first.code === undefined : first.code === 0, `control: the first run: ${first.out.slice(-400)}`);
      if (other === 'paused') {
        first.signal('SIGSTOP');
        await sleep(32_000);
      }
      const second = run('--leave', '20', '--checkers', checker.url);
      await until(() => second.code !== undefined, 40_000);
      const then = await onRecord();
      if (other === 'paused') first.signal('SIGCONT');
      if (watching) {
        // The other run's next look at the hosts, a period later.
        const { checks } = then;
        await until(async () => first.code !== undefined || (await onRecord().catch(() => ({ checks }))).checks !== checks, 25_000);
        await sleep(500);
      }
      const later = await onRecord();
      const lines = second.out.split('\n').map((x) => x.trim()).filter(Boolean);
      const word = (second.code === 0 ? lines.at(-1) : lines.find((x) => /Error|Held|another/.test(x) && !/^at /.test(x)))?.slice(0, 200);
      t.diagnostic(`--leave ended with ${second.code} (“${word}”); on record for the hosts, with the keys to take back what they do not claim: ${then.sat} sat and ${then.checkers} checker; a period later ${later.sat} sat and ${later.checkers}${watching ? `; the run that kept watch ${first.code === undefined ? 'goes on' : `ended with ${first.code} (“${first.out.trim().split('\n').at(-1)?.slice(0, 160)}”)`}` : ''}`);
      assert.deepEqual([later.sat, later.checkers], [then.sat, then.checkers], 'the run that keeps watch writes the same file from its own memory: the keys to that money are gone, and --back finds nothing');
      if (second.code === 0) assert.ok(then.sat >= 60, 'control: it locked the pay of 20 periods for three hosts');
      else assert.ok(watching && then.sat === 0 && /another (run|program|holder)|--watch/i.test(second.out), 'if it does not run beside the other, it says why, before it locks anything');
    });
});
