/**
 * Review round 3 (77c5e6f): endOnSignals (src/tube/live.ts) quits at once on any second signal that comes 1 s
 * or more after the first, SIGHUP included. Ctrl-C and then closing the window a moment later (as people do)
 * is such a pair: the hangup quits at once whenever ending takes longer than that moment. In the CLI, ending
 * is live.stop(): ffmpeg's last segment, its upload to a mirror, the end record, then the 'ended' announcement
 * published to the relays (tube/live.ts `done`). The child models that last step as 2 s (a publish to remote
 * relays) after the packager's stop, and writes a marker once it is done.
 *
 * Run under `npm run` in a pty (python3), as review-live2-signals.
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
const { writeFileSync } = await import('node:fs');
// live.stop() as goLive's: the packager's stop, then the 'ended' announcement to the relays (here 2 s).
endOnSignals(async () => { await live.stop(); await new Promise((r) => setTimeout(r, 2000)); writeFileSync(root + '/announced-ended', '1'); });
// ----
await live.firstSegment;
console.log('READY');
// BUSY: the process is at work for a quarter of a second at a time, as on a loaded computer.
if (process.env.BUSY) setInterval(() => { const t = Date.now(); while (Date.now() - t < 250); }, 300);
await live.done;
await new Promise((r) => setTimeout(r, 2500));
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
elif action == 'ctrl-c-then-close':
    time.sleep(1.5)
    os.write(fd, b'\\x03')
    t = time.time() + 1.2
    while time.time() < t:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r: out += os.read(fd, 4096)
    os.close(fd)   # the window closed 1.2 s after Ctrl-C
    time.sleep(12)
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

async function run(action: 'ctrl-c' | 'ctrl-c-then-close', busy = false) {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-review3-sig-'));
  try {
    const root = join(dir, 'out');
    const tmp = join(dir, 'tmp'); // the packager's work directory goes here, not among others' in /tmp
    await mkdir(root);
    await mkdir(tmp);
    await writeFile(join(dir, 'child.mts'), CHILD);
    await writeFile(join(dir, 'driver.py'), DRIVER);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'sig', private: true, type: 'module', scripts: { live: `${LAUNCH} child.mts ${root}` } }));
    const r = spawnSync('python3', ['-I', join(dir, 'driver.py'), action, dir, 'npm', 'run', 'live'], { env: { ...process.env, TMPDIR: tmp, ...(busy ? { BUSY: '1' } : {}) }, encoding: 'utf8', timeout: 90_000 });
    const ids = await readdir(join(root, 'public')).catch(() => [] as string[]);
    const window = ids[0] ? JSON.parse(await readFile(join(root, 'public', ids[0], 'live.json'), 'utf8')) : undefined;
    const announced = await readFile(join(root, 'announced-ended'), 'utf8').then(() => true, () => false);
    return { out: r.stdout ?? '', entries: (window?.entries ?? []).length as number, end: window?.end, announced };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('control: Ctrl-C alone: the end record, then the announcement marked ended', { skip: !python || !ffmpeg, timeout: 120_000 }, async () => {
  const r = await run('ctrl-c');
  assert.ok(r.end, `no end record (${r.entries} entries shown): ${r.out.slice(-400)}`);
  assert.ok(r.announced, 'the ended announcement went out');
});

test('Ctrl-C, then the window closed 1.2 s later: the stream still ends, announcement included', { skip: !python || !ffmpeg, timeout: 120_000 }, async () => {
  const r = await run('ctrl-c-then-close');
  assert.ok(r.entries > 0, `the stream started: ${r.out.slice(-400)}`);
  assert.ok(r.end && r.announced, `the hangup after Ctrl-C quit at once: end record ${r.end ? 'written' : 'missing'}, ended announcement ${r.announced ? 'sent' : 'never sent'}`);
});

// The tsx command kills its program 60 ms after a Ctrl-C it has not acknowledged: a stream that was busy at that
// moment got no end record (2026-12-25). So package.json starts the programs with node itself.
test('Ctrl-C while the process is busy: the stream still ends with its end record', { skip: !python || !ffmpeg, timeout: 120_000 }, async () => {
  const r = await run('ctrl-c', true);
  assert.ok(r.end, `no end record (${r.entries} entries shown): ${r.out.slice(-400)}`);
  assert.ok(r.announced, 'the ended announcement went out');
});
