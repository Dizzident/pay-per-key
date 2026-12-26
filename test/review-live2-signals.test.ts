/**
 * Review round 2 (17b5ac4, M2): "Ctrl-C, a terminal closed, or a service manager's stop: the stream ends
 * properly (its last segment, the signed end record, the announcement marked ended)" (src/cli/tube-live.ts:59-68).
 *
 * Run the way LIVE.md:7 says (`npm run tube:live`), in a terminal. The CLI itself needs a demo network, so the
 * child here is the same packager (startLive) with the CLI's own signal handler (endOnSignals, src/tube/live.ts;
 * it was copied verbatim when this failed). A pty is made with python3 (skipped without it).
 *
 * Fixed: a second signal quits at once only a second or more after the first, and writes to a closed
 * terminal are ignored.
 *
 *  1. One Ctrl-C: the terminal sends SIGINT to the foreground process group (npm, tsx, node) and npm forwards
 *     its own to the child: node gets two, ~30 ms apart. The second takes the "second Ctrl-C quits at once"
 *     branch (process.exit(130)): no end record.
 *  2. The terminal closed: SIGHUP, then the handler's console.log to a tty that is gone fails with EIO, an
 *     uncaught error: the process dies before the end record.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dirname, '..');
const TSX = join(REPO, 'node_modules', '.bin', 'tsx');
/** How `npm run tube:live` starts the program (package.json), with tsx found from anywhere. */
const LAUNCH = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts['tube:live']!
  .replace(/ src\/cli\/.*/, '')
  .replace(/^tsx$/, TSX)
  .replace(/--import tsx$/, `--import ${join(REPO, 'node_modules/tsx/dist/loader.mjs')}`);
const python = spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0;
const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

const CHILD = `
import { generateCreatorKeys } from ${JSON.stringify(join(REPO, 'src/lib/crypto.ts'))};
import { startLive } from ${JSON.stringify(join(REPO, 'src/lib/live-packager.ts'))};
const root = process.argv[2]!;
const live = await startLive({ segmentSeconds: 1, title: 'signals', pricePerSegment: 1, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: ['http://127.0.0.1:3338'], creator: generateCreatorKeys(), outDir: root, log: console.log });
// ---- as src/cli/tube-live.ts does (the handler itself, not a copy)
const { endOnSignals } = await import(${JSON.stringify(join(REPO, 'src/tube/live.ts'))});
endOnSignals(() => live.stop());
// ----
await live.firstSegment;
console.log('READY');
await live.done;
console.log('ENDED');
`;

/** Runs argv in a new pty (its own session); once READY is printed, types Ctrl-C or closes the terminal. */
const DRIVER = `
import os, pty, sys, time, select, signal
action, cwd, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvp(argv[0], argv)
out = b''
def pump(t):
    global out
    end = time.time() + t
    while time.time() < end:
        try:
            r, _, _ = select.select([fd], [], [], 0.1)
            if r: out += os.read(fd, 4096)
        except OSError:
            return
        if b'READY' in out and action != 'wait': return
pump(40)
if action == 'ctrl-c':
    time.sleep(1.5)
    os.write(fd, b'\\x03')
    end = time.time() + 15
    while time.time() < end:
        try:
            r, _, _ = select.select([fd], [], [], 0.1)
            if r: out += os.read(fd, 4096)
        except OSError: break
        w, _ = os.waitpid(pid, os.WNOHANG)
        if w: break
elif action == 'hangup':
    time.sleep(1.5)
    os.close(fd)
    time.sleep(12)
try:
    os.killpg(pid, signal.SIGKILL)  # (its session: npm, tsx, node, the shell and ffmpeg, if any is left)
except ProcessLookupError:
    pass
try: os.waitpid(pid, 0)
except ChildProcessError: pass
sys.stdout.write(out.decode(errors='replace'))
`;

async function run(action: 'ctrl-c' | 'hangup') {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-review2-sig-'));
  try {
    const root = join(dir, 'out');
    const tmp = join(dir, 'tmp'); // the packager's work directory goes here, not among others' in /tmp
    await mkdir(root);
    await mkdir(tmp);
    await writeFile(join(dir, 'child.mts'), CHILD);
    await writeFile(join(dir, 'driver.py'), DRIVER);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'sig', private: true, type: 'module', scripts: { live: `${LAUNCH} child.mts ${root}` } }));
    const r = spawnSync('python3', ['-I', join(dir, 'driver.py'), action, dir, 'npm', 'run', 'live'], { env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8', timeout: 90_000 });
    const ids = await readdir(join(root, 'public')).catch(() => [] as string[]);
    const window = ids[0] ? JSON.parse(await readFile(join(root, 'public', ids[0], 'live.json'), 'utf8')) : undefined;
    return { out: r.stdout ?? '', entries: (window?.entries ?? []).length as number, end: window?.end };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('one Ctrl-C under `npm run tube:live` ends the stream with its end record', { skip: !python || !ffmpeg, timeout: 120_000 }, async () => {
  const r = await run('ctrl-c');
  assert.ok(r.entries > 0, `the stream started: ${r.out.slice(-400)}`);
  assert.ok(r.end, `no end record after one Ctrl-C (${r.entries} entries shown); the terminal printed:\n${r.out.slice(-400)}`);
});

test('closing the terminal (SIGHUP) ends the stream with its end record', { skip: !python || !ffmpeg, timeout: 120_000 }, async () => {
  const r = await run('hangup');
  assert.ok(r.entries > 0, 'the stream started');
  assert.ok(r.end, `no end record after the terminal closed (${r.entries} entries shown)`);
});
