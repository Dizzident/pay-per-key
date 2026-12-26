/**
 * Max-effort review, round four (MAXREVIEW3.md, finding 23, what was left): files that hold keys, money, or what an owner
 * decided, when they cannot be read or are damaged. Says what should hold: the program stops and says which file it is, but
 * not what is in it, and leaves the file as it is; a program that runs already goes on with what it has. Some cases need a
 * test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileStore, fileWallet } from '../src/lib/file-store.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { attachOhttpGateway, loadGatewayKeys } from '../src/lib/ohttp-gateway.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startAuditor } from '../src/tube/endowment.ts';
import { startChecker } from '../src/tube/checker.ts';
import { creatorDir, listCreators, loadOrCreateCreator, recoveryFile } from '../src/tube/publish.ts';
import { startSite } from '../src/tube/site-server.ts';
import { startStorage } from '../src/tube/storage.ts';
import { Cleanup, MINT, listen, newSk, noMint, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

const cleanup = (t: TestContext) => {
  const clean = new Cleanup();
  t.after(clean.run);
  return clean;
};
const isRoot = process.getuid?.() === 0 && 'root reads every file';
const SECRET = 'cashuB-or-a-key';
/** Whole but for its end, as a crash of an older version or a slip of the hand leaves it. */
const cut = (what: object) => JSON.stringify(what).slice(0, -1);
const program = (clean: Cleanup, file: string, ...args: string[]) =>
  new Promise<string>((r) => {
    const p = spawn(process.execPath, ['--import', 'tsx', `src/cli/${file}`, ...args], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => void p.kill('SIGKILL'));
    let out = '';
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (out += x.toString()));
    p.once('exit', () => r(out));
  });
const site = (dir: string, log?: (m: string) => void) =>
  startSite({ dir, appDir: dir, port: 0, mirrors: [], mint: MINT, log, initialPolicy: { name: 'Fresh', creators: { mode: 'open' }, topics: {} } } as unknown as Parameters<typeof startSite>[0]);

/** What, the file, what is in it, and what reads it. */
type Case = [title: string, file: string, content: object, open: (dir: string, clean: Cleanup) => Promise<unknown>, mint?: true];
const CASES: Case[] = [
  ['a creator’s keys', 'creators/ada/creator.json', { slug: 'ada', nostrSk: SECRET }, (d) => listCreators(d)],
  ['the keys of a creator that `npm run package` signs with', 'creator.json', { publicKey: 'x', privateKeyPem: SECRET }, async (d, clean) => { throw new Error(await program(clean, 'package.ts', '--creator-key', join(d, 'creator.json'), '--out', join(d, 'out'))); }],
  ['the keys of an OHTTP gateway', 'ohttp-gateway.key', { keys: [{ id: 1, seed: SECRET, expires: 9e9 }] }, (d) => loadGatewayKeys(join(d, 'ohttp-gateway.key'))],
  ['a wallet, channels, or a backup’s record', 'wallet.json', [SECRET], (d) => fileStore(join(d, 'wallet.json')).load()],
  ['the wallet of a program', 'wallet.json.db', [SECRET], async (d, clean) => { const w = await fileWallet(join(d, 'wallet.json')); clean.add(() => w.close()); }],
  ['what a storage host has contracts for', 'contracts.json', [{ sha256: 'ab', token: SECRET }], (d) => startStorage({ dir: d, unit: 'sat', mintUrl: MINT, pricePerGBMonth: 1, periodSec: 60 } as Parameters<typeof startStorage>[0]), true],
  ['what a checker was given to do', 'jobs.json', [{ id: 'x', token: SECRET }], async (d, clean) => { const c = await startChecker({ name: 'C', dir: d, allow: () => true, ohttp: false }); clean.add(() => c.close()); }],
  ['the endowments that an auditor holds', 'auditor.json', [{ record: {}, token: SECRET }], async (d, clean) => { const a = await startAuditor({ name: 'A', dir: d, mintUrl: MINT, sk: newSk() }); clean.add(() => a.close()); }, true],
  ['a site’s rules', 'policy.json', { name: 'Mine', creators: { mode: 'open', block: [SECRET] }, topics: {} }, async (d, clean) => { const s = await site(d); clean.add(() => s.close()); }, true],
  ['payouts that a site has not claimed yet', 'payouts.json', { waiting: [{ token: SECRET }], had: {} }, async (d, clean) => { const s = await site(d); clean.add(() => s.close()); }, true],
];

describe('a file that is damaged or cannot be read stops the program, which names it, and stays as it is', { timeout: 60_000 }, () => {
  for (const [title, name, content, open, mint] of CASES)
    for (const how of ['damaged', 'unreadable'] as const)
      it(`${title}: ${how}`, { skip: (mint && noMint) || (how === 'unreadable' && isRoot) }, async (t) => {
        const clean = cleanup(t);
        const dir = await dirFor(clean);
        const file = join(dir, name);
        await mkdir(dirname(file), { recursive: true });
        const text = how === 'damaged' ? cut(content) : JSON.stringify(content);
        await writeFile(file, text);
        if (how === 'unreadable') await chmod(file, 0o000);
        const said = await open(dir, clean).then(() => 'nothing: it went on', (e: Error) => e.message);
        await chmod(file, 0o600);
        const now = await readFile(file, 'utf8');
        const line = said.split('\n').find((l) => l.includes(name)) ?? said.slice(0, 160);
        t.diagnostic(`it said: ${line.replace(dir, '…').slice(0, 160)}`);
        assert.equal(now, text, 'the file was written over');
        assert.ok(said.includes(file), `it does not name ${name}`);
        assert.match(said, /left as it (is|was)/);
        assert.ok(!said.includes(SECRET.slice(0, 6)), 'it shows what is in the file');
      });
});

describe('a program that runs already goes on when a file cannot be read for a moment', { timeout: 60_000 }, () => {
  it('an OHTTP gateway keeps its keys: records that others signed name them, and viewers use no others', { skip: isRoot }, async (t) => {
    const clean = cleanup(t);
    const keyFile = join(await dirFor(clean), 'ohttp-gateway.key');
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    let late = 0;
    Date.now = () => real() + late;
    const s = await listen((_req, res) => void res.writeHead(404).end());
    clean.add(async () => s.close());
    await attachOhttpGateway(s.server, { keyFile });
    const keys = async () => Buffer.from(await (await fetch(`${s.url}/.well-known/ohttp-gateway`)).arrayBuffer()).toString('hex');
    const [first, file] = [await keys(), await readFile(keyFile, 'utf8')];
    assert.ok(first.length > 40);
    await chmod(keyFile, 0o000); // (too many files open, a disk that is slow to come back)
    late = 61_000; // it looks at its file again each minute
    const during = await keys();
    await chmod(keyFile, 0o600);
    late = 122_000;
    const after = await keys();
    assert.equal(await readFile(keyFile, 'utf8'), file, 'new keys were written over the old');
    assert.deepEqual([during === first, after === first], [true, true], 'it offers other keys now, and every viewer who has the old ones is refused');
  });

  it('a key server sells nothing on terms that it could not read: a site would get no commission until the next start', { skip: noMint || isRoot }, async (t) => {
    const clean = cleanup(t);
    const outDir = await dirFor(clean);
    const id = '0123456789abcdef'.repeat(2);
    for (const [part, file, what] of [
      ['public', 'manifest.json', { manifest: { contentId: id, segments: [{ price: 10 }, { price: 10 }] } }],
      ['private', 'keys.json', { keys: ['ab'.repeat(16), 'cd'.repeat(16)] }],
      ['private', 'terms.json', { commission: { max: 50 } }],
    ] as [string, string, object][]) {
      await mkdir(join(outDir, part, id), { recursive: true });
      await writeFile(join(outDir, part, id, file), JSON.stringify(what));
    }
    const terms = join(outDir, 'private', id, 'terms.json');
    const ks = await startKeyServer({ outDir, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0 });
    clean.add(() => ks.close());
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(30);
    const buy = async (i: number) => {
      const r = await fetch(`${ks.url}/content/${id}/key/${i}`, { headers: { 'X-Cashu': (await wallet.pay(10)).token, 'X-PPK-Referrer': 'ab'.repeat(32), 'X-PPK-Commission': '50' } });
      return { status: r.status, credited: r.headers.get('X-PPK-Commission-Credited') };
    };
    await chmod(terms, 0o000);
    const during = await fetch(`${ks.url}/content/${id}/key/0`);
    await chmod(terms, 0o600);
    const after = await buy(1);
    t.diagnostic(`asked while its terms could not be read: ${during.status}; a key bought afterwards, with 50% for the site: ${JSON.stringify(after)}`);
    assert.equal(after.status, 200);
    assert.equal(after.credited, '5000', 'the site gets nothing for this video any more');
  });

  it('a site keeps its rules, and says that what its owner wrote is not in force', { skip: noMint }, async (t) => {
    const clean = cleanup(t);
    const dir = await dirFor(clean);
    const log: string[] = [];
    const s = await site(dir, (m) => log.push(m));
    clean.add(() => s.close());
    const shown = async () => ((await (await fetch(`http://127.0.0.1:${(s.server.address() as AddressInfo).port}/config.json`)).json()) as { site: { name: string } }).site.name;
    const policy = JSON.parse(await readFile(s.policyFile, 'utf8')) as { name: string };
    await writeFile(s.policyFile, cut({ ...policy, name: 'Changed' }));
    assert.ok(await until(() => log.some((m) => m.includes('policy.json')), 8_000), 'nothing is said, and the owner thinks that a creator is blocked who is not');
    assert.equal(await shown(), 'Fresh');
    await writeFile(s.policyFile, JSON.stringify({ ...policy, name: 'Changed' }));
    assert.equal(await shown(), 'Changed');
    await rm(s.policyFile); // (an editor that puts a new file in its place)
    assert.equal(await shown(), 'Changed', 'without the file it has no rules at all');
    assert.ok(await until(() => log.some((m) => m.includes(`no ${s.policyFile}`)), 8_000), 'nothing is said');
  });
});

describe('a wallet', { timeout: 60_000 }, () => {
  it('whose file is empty, because what it held is in the database now, opens at each start (guards the fix)', { skip: noMint }, async (t) => {
    const clean = cleanup(t);
    const path = join(await dirFor(clean), 'wallet.json');
    const older = await ViewerWallet.open(MINT, { store: fileStore(path) });
    await older.topUp(50);
    const said: number[] = [];
    for (let i = 0; i < 3; i++) {
      const store = await fileWallet(path);
      said.push((await ViewerWallet.open(MINT, { store })).balance);
      store.close();
    }
    assert.deepEqual([said, await readFile(path, 'utf8')], [[50, 50, 50], '']);
  });
});

describe('a creator whose creator.json is gone', { timeout: 60_000 }, () => {
  it('is not made anew, and the recovery words stay, if files of theirs are there', async (t) => {
    const root = await dirFor(cleanup(t));
    const { creator } = await loadOrCreateCreator(root, 'Ada');
    const recovery = await readFile(recoveryFile(root, creator.slug), 'utf8');
    await mkdir(join(creatorDir(root, creator.slug), 'private'));
    await rm(join(creatorDir(root, creator.slug), 'creator.json'));
    const then = await loadOrCreateCreator(root, 'Ada').then(() => 'another creator was made under the same name', (e: Error) => e.message);
    t.diagnostic(then.replace(root, '…'));
    assert.equal(await readFile(recoveryFile(root, creator.slug), 'utf8'), recovery, 'the only way back was written over');
    assert.match(then, /creator\.json is gone.*put back a copy/);
  });

  it('is made if the program was ended before anyone heard of it, with the recovery words that are there', async (t) => {
    const root = await dirFor(cleanup(t));
    const { creator } = await loadOrCreateCreator(root, 'Ada');
    const recovery = await readFile(recoveryFile(root, creator.slug), 'utf8');
    await rm(join(creatorDir(root, creator.slug), 'creator.json'));
    const again = await loadOrCreateCreator(root, 'Ada');
    assert.ok(again.created);
    assert.equal(await readFile(recoveryFile(root, creator.slug), 'utf8'), recovery);
    assert.equal(again.creator.migration!.tags.find((x) => x[0] === 'p')![1], (JSON.parse(recovery) as { pubkey: string }).pubkey, 'and they are this creator’s');
  });
});
