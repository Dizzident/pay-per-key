/**
 * Max-effort review, round four (MAXREVIEW3.md, finding 24, what was left): a creator who moves to a new key can see what is
 * unfinished (`tube:rotate --status`) and tell relays that were away (`--announce`); and nothing that is left on the disk,
 * or put back there, makes a second move, which would make viewers follow neither key. Runs the programs themselves, against
 * two relays. Says what should hold.
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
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
  const [a, b] = [await startRelay({ name: 'A' }), await startRelay({ name: 'B' })];
  clean.add(() => Promise.all([a.close(), b.close()]).then(() => undefined));
  const pool = new RelayPool([a.url, b.url]);
  clean.add(() => pool.close());
  const { creator: first } = await loadOrCreateCreator(root, 'Ada', 'draws');
  await publishProfile(first, pool, []);
  const folder = creatorDir(root, first.slug);
  const at = (f: string) => join(folder, f);
  /** A run of a program; `closed`: this relay cannot be reached. */
  const run = async (args: string[] = [], o: { relays?: string[]; until?: () => boolean; program?: string } = {}) => {
    await writeFile(join(root, 'network.json'), JSON.stringify({ mint: 'http://127.0.0.1:1', relays: (o.relays ?? [a.url, b.url]).map((url) => ({ url })), mirrors: [] }));
    const p = spawn(process.execPath, ['--import', 'tsx', `src/cli/${o.program ?? 'tube-rotate'}.ts`, '--root', root, '--name', 'Ada', ...args], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => void p.kill('SIGKILL'));
    let [out, ended] = ['', undefined as string | undefined];
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (out += x.toString()));
    p.once('exit', (code, signal) => (ended = `${code ?? signal}`));
    if (o.until) {
      await until(() => o.until!() || !!ended, 30_000, 2);
      p.kill('SIGKILL');
    }
    await until(() => !!ended, 40_000);
    return { out, ended };
  };
  const now = async () => JSON.parse(await readFile(at('creator.json'), 'utf8')) as Creator;
  const key = async () => pubkeyOf((await now()).nostrSk);
  const chain = (r = a) => resolveChain(identityOf(first), r.events());
  const moves = (r = a) => r.events().filter((e) => e.kind === IDENTITY_KIND.migrate).length;
  /** Ended while the move is under way: relay A has it, B was never reached. */
  const interrupted = () => run([], { relays: [a.url], until: () => moves() === 1 });
  const files = async () => Object.fromEntries(await Promise.all((await readdir(folder)).filter((f) => f.endsWith('.json')).map(async (f) => [f, await readFile(at(f), 'utf8')] as const)));
  return { root, a, b, first: pubkeyOf(first.nostrSk), at, run, now, key, chain, moves, interrupted, files };
}
/** What was said of this relay. */
const of = (out: string, url: string) => out.split('\n').find((l) => l.startsWith(`  ${url}: `))?.slice(url.length + 4) ?? '';
const AWAY = 'ws://127.0.0.1:9';

describe('a creator who moves to a new key', { timeout: 150_000, concurrency: true }, () => {
  it('begins no move with an older copy of the keys while no relay can be asked whether there was one', async (t) => {
    const s = await scene(t);
    await copyFile(s.at('creator.json'), join(s.root, 'old.json'));
    await copyFile(s.at('recovery.json'), join(s.root, 'old-recovery.json'));
    assert.equal((await s.run()).ended, '0', 'control: moved');
    await copyFile(s.at('creator.json'), join(s.root, 'new.json'));
    await copyFile(join(s.root, 'old.json'), s.at('creator.json'));
    await copyFile(join(s.root, 'old-recovery.json'), s.at('recovery.json'));
    const offline = await s.run([], { relays: [AWAY] });
    const again = await s.run();
    t.diagnostic(`offline: ${offline.ended}, ${offline.out.trim().split('\n').at(-1)?.slice(0, 160)}; then with the relays: ${again.ended}`);
    assert.notEqual(offline.ended, '0');
    assert.equal(s.chain().contested, undefined, 'the move begun offline was gone on with, without asking the relays: viewers follow neither key');
    assert.equal(s.moves(), 1);
    await copyFile(join(s.root, 'new.json'), s.at('creator.json'));
    assert.equal((await s.run(['--status'])).ended, '0', 'and with the newest copy put back all is well');
  });

  it('sees with --status that a move was begun and is not through, and which relay has it; nothing is changed by looking', async (t) => {
    const s = await scene(t);
    const calm = await s.run(['--status']);
    assert.deepEqual([calm.ended, of(calm.out, s.a.url)], ['0', 'follows this key'], calm.out);
    await s.interrupted();
    const before = await s.files();
    assert.ok(before['moving.json'], 'the move is under way');
    const r = await s.run(['--status'], { relays: [s.a.url, s.b.url, AWAY] });
    t.diagnostic(r.out.trim().split('\n').slice(1).join(' | ').slice(0, 700));
    assert.equal(r.ended, '1', 'for whoever runs it from a script');
    assert.match(r.out, /UNFINISHED: a move to [0-9a-f]{64} was begun/);
    assert.match(of(r.out, s.a.url), /has the move already/);
    assert.match(of(r.out, s.b.url), /follows this key/);
    assert.match(of(r.out, AWAY), /cannot be asked/);
    assert.deepEqual(await s.files(), before);
    const { words } = JSON.parse(before['moving.json']!).recovery as { words: string };
    assert.ok(!r.out.includes(words) && !r.out.includes(JSON.parse(before['moving.json']!).next.nostrSk), 'and no secret is shown');
  });

  it('has one move, the same at both relays, though the first run was ended when only one of them had heard of it', async (t) => {
    const s = await scene(t);
    await s.interrupted();
    assert.deepEqual([s.moves(s.a), s.moves(s.b)], [1, 0]);
    const r = await s.run();
    assert.equal(r.ended, '0', r.out);
    assert.deepEqual([s.moves(s.a), s.moves(s.b)], [1, 1]);
    assert.deepEqual([s.chain(s.a).current, s.chain(s.b).current], [await s.key(), await s.key()]);
    assert.ok(!(await s.files())['moving.json'], 'the file with the recovery words is gone');
    const after = await s.run(['--status']);
    assert.deepEqual([after.ended, of(after.out, s.a.url), of(after.out, s.b.url)], ['0', 'follows this key', 'follows this key'], after.out);
  });

  it('is told of a relay that was away during the whole move, and can tell it afterwards', async (t) => {
    const s = await scene(t);
    assert.equal((await s.run([], { relays: [s.a.url, AWAY] })).ended, '0');
    const r = await s.run(['--status']);
    t.diagnostic(of(r.out, s.b.url));
    assert.equal(of(r.out, s.a.url), 'follows this key');
    assert.match(of(r.out, s.b.url), new RegExp(`has not heard of the last move: .*follows ${s.first}`));
    assert.match(r.out, /--announce/);
    assert.equal(s.moves(s.b), 0, 'looking changes nothing');
    const told = await s.run(['--announce']);
    assert.equal(told.ended, '0', told.out);
    assert.equal(s.chain(s.b).current, await s.key());
  });

  it('makes no second move when the program ended after creator.json was written, and is run again', async (t) => {
    const s = await scene(t);
    await s.interrupted();
    const move = (await s.files())['moving.json']!;
    assert.equal((await s.run()).ended, '0');
    const [key, recovery] = [await s.key(), (await s.files())['recovery.json']!];
    await writeFile(s.at('moving.json'), move); // (as a crash before the last step leaves it)
    const look = await s.run(['--status']);
    const r = await s.run();
    t.diagnostic(`it ended with ${r.ended}; moves on the relay: ${s.moves()}`);
    assert.deepEqual([r.ended, await s.key(), s.moves()], ['0', key, 1], 'the same key');
    assert.match(look.out, /is through, but its file was left/);
    assert.ok(r.out.includes((JSON.parse(recovery) as { words: string }).words), 'and the new recovery words are told, which the first run could not');
    assert.ok(!(await s.files())['moving.json'], 'the file with the recovery words is gone');
  });

  it('makes no second move from an older copy of creator.json that was put back', async (t) => {
    const s = await scene(t);
    for (const f of ['creator.json', 'recovery.json']) await copyFile(s.at(f), `${s.at(f)}.copy`);
    assert.equal((await s.run()).ended, '0');
    for (const f of ['creator.json', 'recovery.json']) await copyFile(`${s.at(f)}.copy`, s.at(f));
    const before = await s.files();
    const r = await s.run();
    t.diagnostic(`it ended with ${r.ended}; moves on the relay: ${s.moves()}; ${s.chain().contested ?? 'viewers still follow the new key'}`);
    assert.deepEqual([s.moves(), s.chain().contested], [1, undefined], 'viewers follow neither key any more');
    assert.notEqual(r.ended, '0');
    assert.match(r.out, /older copy/);
    assert.deepEqual(await s.files(), before);
    assert.match(of((await s.run(['--status'])).out, s.a.url), /knows another key, [0-9a-f]{64}, that is not in creator.json: is that an older copy/);
  });

  it('keeps the file of a move that began from another key than the one in creator.json', async (t) => {
    const s = await scene(t);
    await copyFile(s.at('creator.json'), s.at('creator.copy'));
    const { words } = JSON.parse((await s.files())['recovery.json']!) as { words: string };
    assert.equal((await s.run()).ended, '0');
    // The second move is interrupted; then the first creator.json is put back, and its recovery words are typed in.
    await s.run([], { relays: [s.a.url], until: () => s.moves() === 2 });
    await copyFile(s.at('creator.copy'), s.at('creator.json'));
    const before = await s.files();
    assert.ok(before['moving.json']);
    for (const args of [['--recovery', words], ['--status']]) {
      const r = await s.run(args);
      t.diagnostic(`${args[0]}: it ended with ${r.ended}; ${s.chain().contested ?? 'the chain is whole'}`);
      assert.deepEqual(await s.files(), before, 'the only copy of the newest key is where it was');
      assert.equal(s.chain().contested, undefined);
      assert.notEqual(r.ended, '0');
      assert.match(r.out, /moving\.json is a move from the key/);
    }
  });

  it('is not left to publish with the old key in the middle of a move', async (t) => {
    const s = await scene(t);
    await s.interrupted();
    const held = s.a.events().length;
    for (const program of ['tube-publish', 'tube-live']) {
      const r = await s.run(['--title', 'After', '--generate', '1'], { program });
      assert.equal(r.ended, '1', r.out);
      assert.match(r.out, /move to a new key was begun and is not through.*tube:rotate/);
    }
    assert.equal(s.a.events().length, held);
  });
});
