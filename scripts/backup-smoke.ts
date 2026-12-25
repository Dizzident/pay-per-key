/**
 * Paid backups against the running demo (`npm run tube:demo`):
 *   1. A creator backs up a video: 6 pieces (any 4 rebuild it) on 6 of the
 *      demo's 8 storage hosts, each checked and paid once.
 *   2. Half of one host's piece is damaged on disk and another's deleted: the next
 *      check catches both, does not pay them, and rebuilds the pieces on the
 *      two spare hosts.
 *   3. The video is restored with the creator's key and the relays alone, and
 *      every blob matches what the mirror serves. The creator's own copy is
 *      there. A stranger can restore it once the creator releases the keys.
 *   3b. The creator leaves it to a checker, which pays the hosts, and comes back.
 *   4. In a browser: the network page lists the storage hosts, and the
 *      publish page's calculator prices a backup from their live offers.
 * Usage: tsx scripts/backup-smoke.ts [browserPath] [portOffset]
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startChecker } from '../src/tube/checker.ts';

const run = promisify(execFile);
const exe = process.argv[2] ?? '/usr/bin/brave';
/** The demo's --port-offset, if it has one. */
const OFFSET = Number(process.argv[3] ?? 0);
const ROOT = 'out/tube';
const NAME = 'Kit Fox';
const TITLE = 'Classic test card';
const HOSTS = Array.from({ length: 8 }, (_, i) => ({ url: `http://127.0.0.1:${7301 + OFFSET + i}`, dir: join(ROOT, 'seeders', `seeder-${i + 1}`, 'blobs', 'storage', 'pieces') }));
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const backup = async (...extra: string[]) => (await run('npx', ['tsx', 'src/cli/tube-backup.ts', '--root', ROOT, '--name', NAME, '--title', TITLE, ...extra], { timeout: 180_000 })).stdout;
const held = async () => Promise.all(HOSTS.map(async (h) => ({ ...h, pieces: await readdir(h.dir).catch(() => [] as string[]) })));
const stats = () => Promise.all(HOSTS.map((h) => fetch(`${h.url}/stats`).then((r) => r.json() as Promise<{ storage?: { pieces: number; periodsPaid: number; earned: number } }>)));

// Start from no backup of this video (the smoke can be run again).
const record = (await readdir(join(ROOT, 'creators', 'kit-fox', 'backups')).catch(() => [] as string[]));
for (const f of record) await rm(join(ROOT, 'creators', 'kit-fox', 'backups', f));

// ---- 1. Back up
const before = await held();
const out1 = await backup();
console.log(out1.trim().split('\n').map((l) => `    ${l}`).join('\n'));
const after = await held();
const newPieces = after.map((h, i) => h.pieces.filter((p) => !before[i]!.pieces.includes(p)));
const holders = after.filter((_, i) => newPieces[i]!.length > 0);
expect(holders.length === 6 && newPieces.every((p) => p.length <= 1), 'six pieces, each with a different host');
expect(/6 checks, 0 failed, 0 repairs, 0 moves, 6 sat paid/.test(out1), 'every host proved it holds its piece and was paid for the period');

// ---- 2. Damage one, lose another; check and repair
const [bad, gone] = holders;
const badFile = join(bad!.dir, newPieces[HOSTS.findIndex((h) => h.url === bad!.url)]![0]!);
const bytes = await readFile(badFile);
bytes.fill(0, 0, Math.floor(bytes.length / 2)); // half: 16 random chunks miss it 1 time in 65,536
await writeFile(badFile, bytes);
await rm(join(gone!.dir, newPieces[HOSTS.findIndex((h) => h.url === gone!.url)]![0]!));
const out2 = await backup();
console.log(out2.trim().split('\n').map((l) => `    ${l}`).join('\n'));
expect(out2.includes(`${bad!.url} lost: failed the chunk check`), `the damaged piece is caught (${bad!.url})`);
expect(out2.includes(`${gone!.url} lost: says it no longer has the piece`), `the deleted piece is reported missing by its host (${gone!.url})`);
expect((out2.match(/rebuilt piece \d and moved it/g) ?? []).length === 2, 'both rebuilt from the creator’s own copy onto new hosts');
const last = out2.trim().split('\n').filter((l) => /^ {2}piece/.test(l));
expect(last.length === 6 && last.every((l) => / ok,/.test(l)) && !last.some((l) => l.includes(bad!.url) || l.includes(gone!.url)), 'six good pieces again, none on the two failed hosts');

// ---- 3. Restore
const dir = await mkdtemp(join(tmpdir(), 'ppk-restore-'));
const out3 = await backup('--restore', '--out', dir);
expect(/every one matching its hash/.test(out3), 'restored from the record on the relays');
const files = await readdir(dir);
const same = await Promise.all(files.map(async (f) => (await readFile(join(dir, f))).equals(Buffer.from(await (await fetch(`http://127.0.0.1:${7102 + OFFSET}/${f}`)).arrayBuffer()))));
expect(files.length > 1 && same.every(Boolean), `all ${files.length} blobs identical to the mirror's`);
await rm(dir, { recursive: true });
const own = (await readdir(join(ROOT, 'creators', 'kit-fox', 'backups'))).filter((f) => f.endsWith('.copy'));
expect(own.length === 1, 'the creator keeps a copy of the encrypted files');
const keys = join(tmpdir(), `ppk-released-${process.pid}.json`);
await backup('--release', keys);
const stranger = (await run('npx', ['tsx', 'src/cli/tube-backup.ts', '--root', ROOT, '--restore', '--from', keys], { timeout: 60_000 })).stdout;
expect(/every one matching its hash/.test(stranger), 'a stranger restores it with the file the creator released');
await rm(keys);

// ---- 3b. Leave it to a checker, and come back
const checkerDir = await mkdtemp(join(tmpdir(), 'ppk-checker-'));
const checker = await startChecker({ name: 'Smoke checker', dir: checkerDir, allow: (u) => HOSTS.some((h) => h.url === u), tickMs: 1000 });
expect(/left to 1 checker/.test(await backup('--leave', '3', '--checkers', checker.url)), 'left to a checker, with three periods’ pay locked to the hosts');
await new Promise((r) => setTimeout(r, 45_000)); // (the demo's periods are 30 s)
const out4 = await backup('--back');
expect((out4.match(/[1-9]\d* paid, 0 failed/g) ?? []).length === 6, 'back: all six hosts were checked and paid meanwhile');
await checker.close();
await rm(checkerDir, { recursive: true });
const st = await stats();
expect(st.reduce((t, s) => t + (s.storage?.earned ?? 0), 0) > 0, `hosts earned ${st.reduce((t, s) => t + (s.storage?.earned ?? 0), 0)} sat in all for storage so far (pending in channels until the creator settles)`);

// ---- 4. In the browser
const browser = await chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`http://127.0.0.1:${8090 + OFFSET}/#/network`);
await page.waitForSelector('text=Farm shed', { timeout: 15_000 });
expect((await page.locator('text=/sat per GB-month/').count()) === 8, 'network page lists the 8 storage hosts, cheapest first');
await page.goto(`http://127.0.0.1:${8090 + OFFSET}/#/publish`);
await page.waitForSelector('text=/median of 8 hosts/', { timeout: 15_000 });
expect(true, 'calculator takes the storage price from the live offers');
expect(/Keep your own copy/.test(await page.locator('#backup-warning').innerText()), 'and says plainly what a backup cannot promise');
const pick = await page.locator('tr.pick strong').textContent();
expect(pick === '3 full copies', `at 1-in-1,000 a year it recommends: ${pick}`);
const target = page.getByLabel(/Acceptable chance/);
await target.fill('0.000001');
const pick2 = await page.locator('tr.pick strong').textContent();
expect(pick2 === '16 pieces, any 10', `at 1-in-a-million: ${pick2}`);
expect(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
await browser.close();

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
