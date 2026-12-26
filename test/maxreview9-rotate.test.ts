/**
 * Review of c200821 (MAXREVIEW3.md): a creator moves to a new key (`npm run tube:rotate`, src/cli/tube-rotate.ts, `rotateCreator`
 * in src/tube/publish.ts), and the program ends before it is through, or no relay can be reached. There can be only one such
 * move: a second one makes the chain contested (src/tube/identity.ts), so neither the move nor the key that it names must be
 * lost. Runs the program itself, against a relay of its own. Says what should hold.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { IDENTITY_KIND, resolveChain } from '../src/tube/identity.ts';
import { RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { creatorDir, identityOf, loadOrCreateCreator, publishProfile, type Creator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = join(await dirFor(clean), 'tube');
  await mkdir(root);
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const pool = new RelayPool([relay.url]);
  clean.add(() => pool.close());
  const { creator } = await loadOrCreateCreator(root, 'Ada', 'draws');
  await publishProfile(creator, pool, []);
  /** A relay that takes the connection and never says a word: each question to it takes 4 s. */
  const open = new Set<Socket>();
  const mute = createServer((c) => void (open.add(c), c.on('error', () => undefined)));
  await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r));
  clean.add(() => (open.forEach((c) => c.destroy()), void mute.close()));
  const silent = `ws://127.0.0.1:${(mute.address() as AddressInfo).port}`;
  const run = async (relays = [relay.url]) => {
    await writeFile(join(root, 'network.json'), JSON.stringify({ mint: 'http://127.0.0.1:1', relays: relays.map((url) => ({ url })) }));
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/tube-rotate.ts', '--root', root, '--name', 'Ada'], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => void p.kill('SIGKILL'));
    const r = { out: '', ended: undefined as string | undefined, interrupt: () => p.kill('SIGINT') };
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (r.out += x.toString()));
    p.once('exit', (code, signal) => (r.ended = `${code ?? signal}`));
    return r;
  };
  const done = async (r: Awaited<ReturnType<typeof run>>) => (await until(() => r.ended !== undefined, 40_000), r);
  /** Whom viewers follow now, and which key the creator has. */
  const now = async () => JSON.parse(await readFile(join(creatorDir(root, creator.slug), 'creator.json'), 'utf8')) as Creator;
  const state = async (at = relay) => {
    const mine = await now();
    const chain = resolveChain(identityOf(creator), at.events());
    return { has: pubkeyOf(mine.nostrSk), first: pubkeyOf(creator.nostrSk), current: chain.current, contested: chain.contested };
  };
  const moves = () => relay.events().filter((e) => e.kind === IDENTITY_KIND.migrate).length;
  return { clean, folder: creatorDir(root, creator.slug), url: relay.url, silent, run, done, now, state, moves };
}
const said = (s: { has: string; first: string; current?: string; contested?: string }) =>
  s.contested
    ? `viewers follow no key any more (${s.contested}), and the creator has one that nobody follows`
    : s.current === s.has
      ? `viewers follow the key that the creator has${s.has === s.first ? ' (the first one)' : ' (a new one)'}`
      : `viewers follow ${s.current === s.first ? 'the first key, which the creator does not have any more' : 'a key that nobody has'}`;

describe('a creator who moves to a new key has the key that viewers follow', { timeout: 100_000, concurrency: true }, () => {
  it('if the program ran to its end (control)', async (t) => {
    const s = await scene(t);
    const r = await s.done(await s.run());
    const now = await s.state();
    t.diagnostic(`the program ended with ${r.ended}: ${said(now)}`);
    assert.equal(r.ended, '0', r.out.slice(-300));
    assert.ok(now.current === now.has && now.has !== now.first, 'control: moved');
  });

  it('also if it was ended once (Ctrl-C, a crash), and run again', async (t) => {
    const s = await scene(t);
    const first = await s.run([s.url, s.silent]); // (one of the two relays does not answer: the run takes half a minute)
    assert.ok(await until(() => s.moves() > 0 || first.ended !== undefined, 30_000, 5) && first.ended === undefined, `control: it announces the move: ${first.out.slice(-300)}`);
    first.interrupt();
    await s.done(first);
    const between = await s.state();
    const again = await s.done(await s.run());
    const now = await s.state();
    t.diagnostic(`ended once it had announced the move: ${said(between)}; run again (exit ${again.ended}): ${said(now)}`);
    assert.equal(now.contested, undefined, 'the key named in the move was only in memory; the second run names another one, and with two successors viewers follow neither: the creator’s name, subscribers and links are lost for good');
    assert.ok(now.current === now.has && now.has !== now.first, 'moved');
  });

  it('also if the disk was full, and it was run again', { skip: process.getuid?.() === 0 && 'root writes to every folder' }, async (t) => {
    const s = await scene(t);
    await chmod(s.folder, 0o500); // (stands for the full disk: nothing new can be written there)
    const first = await s.done(await s.run());
    await chmod(s.folder, 0o700);
    const between = await s.state();
    const again = await s.done(await s.run());
    const now = await s.state();
    t.diagnostic(`with a full disk it ended with ${first.ended}: ${said(between)}; run again (exit ${again.ended}): ${said(now)}`);
    assert.notEqual(first.ended, '0', 'control: it could not write');
    assert.equal(now.contested, undefined, 'the move is announced first, and the key it names written down last: with a full disk it is lost');
    assert.ok(now.current === now.has && now.has !== now.first, 'moved');
  });

  it('also if no relay could be reached, and it was run again later', async (t) => {
    const s = await scene(t);
    const first = await s.done(await s.run(['ws://127.0.0.1:1']));
    const between = await s.state();
    const again = await s.done(await s.run());
    const now = await s.state();
    t.diagnostic(`offline it ended with ${first.ended}${/now signs with/.test(first.out) ? ' (“Ada now signs with …”)' : ''}: ${said(between)}; run again (exit ${again.ended}): ${said(now)}`);
    assert.equal(between.has === between.first || between.current === between.has, true, 'nobody has heard of the move, and yet the creator’s key was replaced; the signed move was kept nowhere');
    assert.ok(now.current === now.has && now.has !== now.first, 'moved');
  });

  it('also at a relay that was away during the move, once the creator publishes there again', async (t) => {
    const s = await scene(t);
    const r = await s.done(await s.run());
    assert.equal(r.ended, '0', `control: moved: ${r.out.slice(-300)}`);
    const late = await startRelay({ name: 'L' });
    s.clean.add(() => late.close());
    const pool = new RelayPool([late.url]);
    s.clean.add(() => pool.close());
    await publishProfile(await s.now(), pool, []);
    const there = await s.state(late);
    t.diagnostic(`at that relay ${said(there)}`);
    assert.equal(there.current, there.has, 'the move is announced once and never again: whoever uses that relay stays with the key the creator left');
  });
});
