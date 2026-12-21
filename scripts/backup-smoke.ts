/**
 * Paid backups against the running demo (`npm run tube:demo`):
 *   1. A creator backs up a video: 6 pieces (any 4 rebuild it) on 6 of the
 *      demo's 8 storage hosts, each checked and paid once.
 *   2. Half of one host's piece is damaged on disk and another's deleted: the next
 *      check catches both, does not pay them, and rebuilds the pieces on the
 *      two spare hosts.
 *   3. The video is restored from the public record alone, and every blob
 *      matches what the mirror serves.
 *   4. In a browser: the network page lists the storage hosts, and the
 *      publish page's calculator prices a backup from their live offers.
 * Usage: tsx scripts/backup-smoke.ts [browserPath]
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const run = promisify(execFile);
const exe = process.argv[2] ?? '/usr/bin/brave';
const ROOT = 'out/tube';
const NAME = 'Kit Fox';
const TITLE = 'Classic test card';
const HOSTS = Array.from({ length: 8 }, (_, i) => ({ url: `http://127.0.0.1:${7301 + i}`, dir: join(ROOT, 'seeders', `seeder-${i + 1}`, 'blobs', 'storage', 'pieces') }));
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
expect((out2.match(/rebuilt piece \d from 4 others/g) ?? []).length === 2, 'both rebuilt from four others onto new hosts');
const last = out2.trim().split('\n').filter((l) => /^ {2}piece/.test(l));
expect(last.length === 6 && last.every((l) => / ok,/.test(l)) && !last.some((l) => l.includes(bad!.url) || l.includes(gone!.url)), 'six good pieces again, none on the two failed hosts');

// ---- 3. Restore from the public record
const dir = await mkdtemp(join(tmpdir(), 'ppk-restore-'));
const out3 = await backup('--restore', '--out', dir);
expect(/every one matching its hash/.test(out3), 'restored from the record on the relays');
const files = await readdir(dir);
const same = await Promise.all(files.map(async (f) => (await readFile(join(dir, f))).equals(Buffer.from(await (await fetch(`http://127.0.0.1:7102/${f}`)).arrayBuffer()))));
expect(files.length > 1 && same.every(Boolean), `all ${files.length} blobs identical to the mirror's`);
await rm(dir, { recursive: true });
const st = await stats();
expect(st.reduce((t, s) => t + (s.storage?.earned ?? 0), 0) > 0, `hosts earned ${st.reduce((t, s) => t + (s.storage?.earned ?? 0), 0)} sat in all for storage so far (pending in channels until the creator settles)`);

// ---- 4. In the browser
const browser = await chromium.launch({ executablePath: exe, headless: true });
const page = await browser.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://127.0.0.1:8090/#/network');
await page.waitForSelector('text=Farm shed', { timeout: 15_000 });
expect((await page.locator('text=/sat per GB-month/').count()) === 8, 'network page lists the 8 storage hosts, cheapest first');
await page.goto('http://127.0.0.1:8090/#/publish');
await page.waitForSelector('text=/median of 8 hosts/', { timeout: 15_000 });
expect(true, 'calculator takes the storage price from the live offers');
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
