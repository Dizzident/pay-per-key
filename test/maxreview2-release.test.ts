/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): signed uploads to release agents (src/tube/release-agent.ts,
 * src/lib/http-auth.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Wallet } from '@cashu/cashu-ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { buyKeyFromAgents, payShare, prepayAgent, splitKeys, type AgentPurse, type ReleaseBuyer, type ReleaseTerms } from '../src/lib/release.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { earnPlace, entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, bodyOf, listen, newSk, noMint, wallet } from './reviewret-lib.ts';

/**
 * Three release agents of one creator, any two of which release a key. The third passes on what the creator sends it,
 * word for word, to the other two (`passOn`): the terms name their addresses.
 */
async function threeAgents(clean: Cleanup) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-release-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  const real = await Promise.all([0, 1, 2].map((i) => startReleaseAgent({ name: `A${i}`, dir: join(root, `a${i}`), mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false })));
  for (const a of real) clean.add(() => a.close());
  const third = { passOn: false, answers: [] as string[] };
  const front = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const send = (base: string) => fetch(base + req.url, { method: req.method, headers: { ...(req.headers.authorization && { Authorization: req.headers.authorization }), ...(req.headers['x-cashu'] && { 'X-Cashu': String(req.headers['x-cashu']) }) }, ...(body.length && { body: new Uint8Array(body) }) });
    const own = await send(real[2]!.url);
    if (third.passOn && req.headers.authorization) for (const other of real.slice(0, 2)) third.answers.push(await send(other.url).then(async (r) => `${r.status} ${await r.text()}`));
    res.writeHead(own.status, { Date: new Date().toUTCString() }).end(await own.text());
  });
  clean.add(front.close);
  const agents = [real[0]!, real[1]!, { url: front.url, pubkey: real[2]!.pubkey }].map((a) => ({ url: a.url, pubkey: a.pubkey, fee: 1 }));
  const [nostrSk, lock] = [newSk(), newSecpKey()];
  const author = pubkeyOf(nostrSk);
  /** What src/tube/publish.ts (entrustKeys) does for one video. */
  const entrust = async () => {
    const keys = Array.from({ length: 4 }, () => randomBytes(16).toString('hex'));
    const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 2, creatorPubkey: lock.pk, mint: MINT, unit: 'sat', agents };
    const shares = await splitKeys(keys, 3, 2);
    const ev = keyReleaseEvent(terms, nostrSk);
    for (const [i, a] of agents.entries()) assert.equal((await entrustShares(a.url, ev, shares[i]!, nostrSk)).status, 200);
    const w = await wallet(80);
    const purses = new Map<string, AgentPurse>();
    const buyer: ReleaseBuyer = { terms, author, bad: new Set(), purseFor: async (a) => purses.get(a.pubkey) ?? (purses.set(a.pubkey, await prepayAgent(w, terms, a, 4)), purses.get(a.pubkey)) };
    return { terms, buy: (i: number) => buyKeyFromAgents(buyer, i, async (k) => Buffer.from(k).toString('hex') === keys[i]).then((x) => `key ${i} for ${x.paid} sat`, (e: Error) => e.message) };
  };
  return { real, third, lock, entrust };
}

describe('what a creator signs for one release agent', { skip: noMint, timeout: 60_000 }, () => {
  it('cannot be used by that agent to replace the shares that the other agents hold', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const a = await threeAgents(clean);
    const first = await a.entrust();
    assert.match(await first.buy(0), /^key 0/, 'control: any two of the three release a key');
    a.third.passOn = true;
    const second = await a.entrust();
    const got = [await second.buy(0), await second.buy(1)];
    t.diagnostic(`the third agent sent the creator's request on to the others: ${a.third.answers.join('; ')}; then a viewer buys: ${got.join('; ')}`);
    assert.match(got[0]!, /^key 0/, 'all three hold the third agent’s share now, and no two of them make a key: one dishonest agent of three is enough');
  });

  it('cannot be used by that agent to read what another agent sold', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const a = await threeAgents(clean);
    const v = await a.entrust();
    for (let i = 0; i < 4; i++) assert.match(await v.buy(i), /^key/);
    const sold = a.real[0]!.stats.owedNow + a.real[1]!.stats.owedNow;
    assert.ok(sold > 0, 'control: the first two sold something');
    a.third.passOn = true;
    // The creator's key server collects, as it does every minute (src/lib/keyserver.ts, collectRelease).
    const url = `${v.terms.agents[2]!.url}/release/owed/${a.lock.pk}`;
    assert.equal((await fetch(url, { headers: { Authorization: authHeader('GET', url, a.lock.sk) } })).status, 200);
    const read = a.third.answers.filter((x) => x.startsWith('200')).flatMap((x) => (JSON.parse(x.slice(4)) as { proofs: string[] }).proofs);
    t.diagnostic(`${sold} payments held by the first two agents; the third read ${read.length} of them (each names its time and its buyer's refund key)`);
    assert.equal(read.length, 0, '"the creator’s to see and nobody else’s"');
  });
});

describe('what a release agent holds for a creator', { skip: noMint, timeout: 60_000 }, () => {
  it('can be collected, however long the list has become', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-owed-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const agent = await startReleaseAgent({ name: 'A', dir: join(root, 'agent'), mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false });
    clean.add(() => agent.close());
    const [nostrSk, creator] = [newSk(), newSecpKey()];
    const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 2, creatorPubkey: creator.pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
    const shares = await splitKeys(Array.from({ length: 4 }, () => randomBytes(16).toString('hex')), 2, 2);
    assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
    const log: string[] = [];
    const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', log: (m) => void log.push(m), locked: { privkey: creator.sk, flushMs: 3_600_000 }, releaseAgents: { urls: () => [agent.url], everyMs: 3_600_000 } });
    clean.add(() => ks.close());
    const buy = (x: string) => fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/0`, { headers: { 'X-Cashu': x } }).then(async (r) => (await r.text(), r.status));
    const honest = await prepayAgent(await wallet(40), terms, terms.agents[0]!, 6);
    for (let i = 0; i < 3; i++) assert.equal(await buy(payShare(honest, terms)!), 200);
    await ks.collectRelease();
    assert.ok(ks.purse() >= 5, `control: three payments of 2 sat are collected (${ks.purse()} sat)`);
    await agent.flush();
    // While the creator's key server is away (what agents are for), someone buys the same share again and again, each time
    // with a payment as long as a header may be: what they add to a proof, the agent keeps and hands on.
    const n = 450;
    const cw = new Wallet(MINT, { unit: 'sat' });
    await cw.loadMint();
    const long = await prepayAgent(await wallet(3 * n + 200), terms, terms.agents[0]!, n);
    const padded = (x: string) =>
      'cashuA' + Buffer.from(JSON.stringify({ token: [{ mint: MINT, proofs: cw.decodeToken(x).proofs.map((p, i) => ({ id: p.id, amount: p.amount.toNumber(), secret: p.secret, C: p.C, dleq: p.dleq, ...(i === 0 && { pad: '"'.repeat(4_700) }) })) }], unit: 'sat' })).toString('base64url');
    let taken = 0;
    for (let i = 0; i < n; i += 50) taken += (await Promise.all(Array.from({ length: 50 }, () => buy(padded(payShare(long, terms)!))))).filter((x) => x === 200).length;
    assert.equal(taken, n, 'control: the agent takes them');
    for (let i = 0; i < 3; i++) assert.equal(await buy(payShare(honest, terms)!), 200);
    const before = ks.purse();
    for (let i = 0; i < 3; i++) await ks.collectRelease();
    t.diagnostic(`${agent.stats.owedNow} payments held for the creator, three of them honest; collected in three rounds: ${ks.purse() - before} sat; ${log.filter((x) => /error/.test(x)).at(-1)}`);
    assert.ok(ks.purse() > before, 'the creator gets nothing from this agent any more, and the viewers can take back what they paid once the locktime is past');
  });
});

describe('a release agent', { skip: noMint, timeout: 30_000 }, () => {
  it('has room for a creator’s shares, whatever strangers have uploaded before', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-room-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    // (Room for 8 MB here; 1 GiB unless told otherwise, which is some 290 uploads like the first of these.)
    const agent = await startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false, maxHeldBytes: 8_000_000 });
    clean.add(() => agent.close());
    let last: ReleaseTerms;
    const upload = async (sk: string, shares: string[]) => {
      const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
      last = terms;
      const r = await entrustShares(agent.url, keyReleaseEvent(terms, sk), shares, sk);
      return `${r.status} ${await r.text()}`;
    };
    const film = await splitKeys(Array.from({ length: 900 }, () => randomBytes(16).toString('hex')), 2, 2);
    const held = (author: string, t: ReleaseTerms) => fetch(`${agent.url}/release/${author}/${t.contentId}/share/0`).then((r) => r.status === 402);
    const [first, second] = [newSk(), newSk()];
    assert.match(await upload(first, film[0]!), /^200/, 'control: a creator entrusts a film of an hour');
    const unpaid = last!;
    assert.match(await upload(second, film[0]!), /^200/, 'control: so does another');
    const paid = last!;
    assert.equal(await earnPlace(await wallet(40), paid, pubkeyOf(second), paid.agents[0]!, film[0]!), 1, 'which buys one share itself, for its place');
    // Anyone, under a new key each time: no payment, no work.
    let uploads = 0;
    for (const n of [29_000, 3_000, 300, 30]) for (let i = 0; i < 6 && (await upload(newSk(), Array.from({ length: n }, () => 'ab'.repeat(64)))).startsWith('200'); i++) uploads++;
    const next = await upload(newSk(), film[0]!);
    t.diagnostic(`${uploads} free uploads by strangers; then another creator: ${next}`);
    assert.match(next, /^200/, 'nothing that is held is ever let go, so the agent takes no creator any more until someone clears it by hand');
    assert.ok(await held(pubkeyOf(second), paid), 'what has earned its place stays');
    assert.ok(!(await held(pubkeyOf(first), unpaid)), '(what has not made room: the price of taking uploads from anyone, free)');
  });

  /** Uploads by strangers, each under a new key and almost 4 MB long: no shares, and terms with something long in them, which nobody reads. */
  const junkTerms = async (agent: { url: string; pubkey: string }, n: number) => {
    const more = 'x'.repeat(3_900_000);
    const got: number[] = [];
    for (let i = 0; i < n; i++) {
      const sk = newSk();
      const terms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }], more } as ReleaseTerms;
      const r = await entrustShares(agent.url, keyReleaseEvent(terms, sk), [], sk);
      await r.arrayBuffer();
      got.push(r.status);
    }
    return got;
  };
  const sizeOnDisk = async (dir: string) => (await Promise.all((await readdir(dir)).map((f) => stat(join(dir, f))))).reduce((t, f) => t + f.size, 0);

  it('keeps no more than its limit for all uploads together', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-limit-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const agent = await startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false, maxHeldBytes: 8_000_000 });
    clean.add(() => agent.close());
    const got = await junkTerms(agent, 10);
    const size = await sizeOnDisk(dir);
    t.diagnostic(`its limit is 8 MB; ten free uploads by strangers: ${got.join(', ')}; on its disk: ${Math.round(size / 1e6)} MB`);
    assert.ok(size < 2 * 8_000_000 + 4_000_000, 'only the shares are counted; the terms, up to 4 MB each, are kept beside them');
  });

  it('can be started again, whatever strangers have uploaded', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-start-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    // (All at one twentieth of the size: Node gives a program some 4 GB of memory by itself, here it is 200 MB.)
    const start = (d: string) =>
      new Promise<string>((done) => {
        const code = `import { startReleaseAgent } from './src/tube/release-agent.ts'; const a = await startReleaseAgent({ name: 'A', dir: process.argv[1], mintUrl: ${JSON.stringify(MINT)}, sk: ${JSON.stringify(newSecpKey().sk)}, fee: 1, flushMs: 3_600_000, ohttp: false }); console.log('started'); await a.close();`;
        const p = spawn('sh', ['-c', 'ulimit -c 0; exec "$@"', 'sh', process.execPath, '--max-old-space-size=200', '--import', 'tsx', '--input-type=module', '-e', code, d], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', (x) => (out += x));
        p.stderr.on('data', (x) => (out += x));
        p.on('close', (n, signal) => done(/^started$/m.test(out) ? 'started' : `ended (${signal ?? n}): ${/FATAL ERROR: [^\n]*/.exec(out)?.[0] ?? out.slice(0, 300)}`));
      });
    const agent = await startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false });
    let got: number[] = [];
    try {
      got = await junkTerms(agent, 55);
    } finally {
      await agent.close();
    }
    const empty = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-start-'));
    clean.add(() => rm(empty, { recursive: true, force: true }));
    assert.equal(await start(empty), 'started', 'control: that much memory is enough for an agent that holds nothing');
    const then = await start(dir);
    t.diagnostic(`${got.filter((x) => x === 200).length} free uploads, ${Math.round((await sizeOnDisk(dir)) / 1e6)} MB on the disk; the next start: ${then}`);
    assert.equal(then, 'started', 'it reads all that it holds into memory at once, before it does anything else');
  });
});
