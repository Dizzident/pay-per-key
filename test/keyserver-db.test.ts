/**
 * One key server per state db (the re-audit's RS3, docs/AUDIT-2026-12-22.md).
 * Each key server keeps channel usage, its purses and its claim chains in
 * memory, so two of them on one db could each pay the same claim. Now:
 *
 * - (a) a key server takes an exclusive lease row in its state db at start,
 *   and a second one on the same db is refused, in this process or another,
 *   while the first runs; once it stops, or crashes, the next one starts;
 * - (b) a claim's signed event is accepted by one statement (INSERT … ON
 *   CONFLICT DO NOTHING): no other writer can come between check and insert;
 * - (c) the payout's transaction checks that the debt still covers the
 *   payout, and pays nothing (records nothing) if it does not.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { pubkeyOf, sign } from '../src/tube/nostr.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('state db: one statement for "insert if new" (RS3 b)', () => {
  it('insertNew inserts once, whichever connection asks; the second is told it was there', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-insertnew-'));
    try {
      const a = new StateDb(join(root, 'state.db'));
      const b = new StateDb(join(root, 'state.db'));
      const ta = a.table<number>('auth-seen');
      const tb = b.table<number>('auth-seen');
      assert.equal(ta.insertNew('e1', 1, 100), true, 'the first');
      assert.equal(tb.insertNew('e1', 2, 200), false, 'another connection (another process): already there');
      assert.equal(ta.insertNew('e1', 3), false, 'the same one again');
      assert.equal(tb.get('e1'), 1, 'not overwritten');
      a.close();
      b.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('one key server per state db (RS3; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  /** Every key server started here, closed at the end whatever happened. */
  const started: Awaited<ReturnType<typeof startKeyServer>>[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-ks-db-'));
  });
  after(async () => {
    for (const k of started) await k.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  const start = async (stateFile: string) => {
    const k = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile, ohttp: false, referralEpochSec: 0 });
    started.push(k);
    return k;
  };

  it('(a) a second key server on the same db, in this process, is refused while the first runs; after a stop, or a crash, the next starts', async () => {
    const file = join(root, 'a', 'state.db');
    const first = await start(file);
    await assert.rejects(start(file), /another holder has the lease "key-server"/, 'refused while the first runs');
    assert.equal((await fetch(`${first.url}/referrals/${'a'.repeat(64)}`)).status, 200, 'the first runs on');
    await first.close();
    // Stopped: the next one starts.
    const second = await start(file);
    // A crash in this process: it stops answering, and is never closed.
    second.server.closeAllConnections();
    await new Promise((r) => second.server.close(r));
    const third = await start(file);
    await third.close();
  });

  it('(a) a start that fails after taking the lease (its mint down, its port taken) lets it go: the next start on that db is not refused (audit L1)', async () => {
    const file = join(root, 'l1', 'state.db');
    // No mint at this address: it says so. (One that does not answer is waited for: test/mint-away.test.ts.)
    const dead = createServer((_, res) => void res.writeHead(400).end());
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadPort = (dead.address() as { port: number }).port;
    await assert.rejects(startKeyServer({ outDir: root, mintUrl: `http://127.0.0.1:${deadPort}`, stateFile: file, ohttp: false }));
    dead.closeAllConnections();
    await new Promise((r) => dead.close(r));
    // The port taken: an error of the start, not an 'error' event nobody hears.
    const taken = createServer();
    await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(startKeyServer({ outDir: root, mintUrl: MINT, stateFile: file, ohttp: false, port: (taken.address() as { port: number }).port }), /EADDRINUSE/);
    } finally {
      await new Promise((r) => taken.close(r));
    }
    // At once, in the same process: the lease was let go.
    const k = await start(file);
    assert.equal((await fetch(`${k.url}/referrals/${'a'.repeat(64)}`)).status, 200);
    await k.close();
  });

  it('(a) and in another process: refused while that one runs; taken over once it is killed', async () => {
    const file = join(root, 'b', 'state.db');
    const src = new URL('../src/lib/keyserver.ts', import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `const { startKeyServer } = await import(${JSON.stringify(src)});
         const ks = await startKeyServer({ outDir: ${JSON.stringify(root)}, mintUrl: ${JSON.stringify(MINT)}, stateFile: ${JSON.stringify(file)}, ohttp: false });
         console.log('ready ' + ks.url);`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      let out = '';
      child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
      for (let i = 0; i < 300 && !out.includes('ready'); i++) await sleep(100);
      assert.match(out, /ready http/, 'the other process runs a key server on the db');
      await assert.rejects(start(file), new RegExp(`process ${child.pid} on `), 'refused, naming the holder');
      child.kill('SIGKILL'); // a crash: nothing released
      await once(child, 'exit');
      const next = await start(file);
      await next.close();
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('(a) a holder on another host counts until its lease goes unrenewed', async () => {
    const file = join(root, 'c', 'state.db');
    const ks = await start(file);
    await ks.close();
    const now = Math.floor(Date.now() / 1000);
    const put = (renewed: number) => {
      const db = new DatabaseSync(file);
      db.prepare("INSERT INTO state (ns, k, v) VALUES ('lease', 'key-server', ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v").run(JSON.stringify({ id: 'x', host: 'elsewhere.invalid', pid: 1, renewed }));
      db.close();
    };
    put(now);
    await assert.rejects(start(file), /process 1 on elsewhere\.invalid/);
    put(now - 3600);
    const next = await start(file);
    await next.close();
  });

  // ---- claims

  let video10: PackageResult;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  const file = () => join(root, 'claims', 'state.db');
  /** A signed claim (NIP-98 style), with its own payout key. */
  const claimWith = (siteSk: string) => {
    const url = `${ks.url}/referrals/claim`;
    const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk]] }, siteSk);
    const header = { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` };
    return () => fetch(url, { method: 'POST', headers: header }).then(async (r) => ({ status: r.status, ...((await r.json()) as { paid?: number; error?: string; token?: string; owedMsat?: number }) }));
  };
  /** A 10-sat key bought with a token through `site` at 10%: 1 sat owed to it, and 10 sat in the purse. */
  const owe = async (site: string) => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(15);
    const { token } = await wallet.pay(10);
    const res = await fetch(`${ks.url}/content/${video10.contentId}/key/0`, { headers: { 'X-Cashu': token, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } });
    assert.equal(res.status, 200);
  };
  const owedAt = (site: string) => fetch(`${ks.url}/referrals/${site}`).then(async (r) => ((await r.json()) as { owedMsat: number }).owedMsat);

  it('(b) one signed claim event sent twice at once: accepted once', async () => {
    ks = await start(file());
    video10 = await packageContent({ generateSeconds: 4, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 10, title: 'claims' });
    await writeFile(join(root, 'private', video10.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
    const siteSk = bytesToHex(generateSecretKey());
    await owe(pubkeyOf(siteSk));
    const send = claimWith(siteSk);
    const answers = await Promise.all([send(), send()]);
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 401]);
    assert.equal(answers.find((a) => a.status === 401)!.error, 'authorization already used');
    assert.equal(answers.reduce((t, a) => t + (a.paid ?? 0), 0), 1);
  });

  it('(c) a debt that no longer covers the payout when it is made (another writer paid it meanwhile): nothing paid, nothing recorded, the purse right', async () => {
    const siteSk = bytesToHex(generateSecretKey());
    const site = pubkeyOf(siteSk);
    await owe(site);
    assert.equal(await owedAt(site), 1000);
    const purse = ks.purse();
    // Another writer of this db (what a second key server was) pays the site's debt while
    // this one's payout is at the mint: the swap request is held until it has.
    const native = globalThis.fetch;
    let other = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!other && String(input).startsWith(`${MINT}/v1/swap`)) {
        other = true;
        const db = new DatabaseSync(file());
        for (let i = 0; ; i++) {
          try {
            const row = db.prepare("SELECT v FROM state WHERE ns = 'referrals' AND k = ?").get(site) as { v: string };
            const r = JSON.parse(row.v) as { owedMsat: number; paid: number };
            db.prepare("UPDATE state SET v = ? WHERE ns = 'referrals' AND k = ?").run(JSON.stringify({ ...r, owedMsat: r.owedMsat - 1000, paid: r.paid + 1 }), site);
            break;
          } catch (e) {
            if (i > 100) throw e;
            await sleep(10); // the key server's group commit
          }
        }
        db.close();
      }
      return native(input, init);
    }) as typeof fetch;
    let answer: Awaited<ReturnType<ReturnType<typeof claimWith>>>;
    try {
      answer = await claimWith(siteSk)();
    } finally {
      globalThis.fetch = native;
    }
    assert.ok(other, 'the payout reached the mint');
    assert.equal(answer.status, 503, `refused: ${JSON.stringify(answer)}`);
    assert.equal(answer.token, undefined, 'no payout handed out');
    assert.match(answer.error ?? '', /no longer covers/);
    assert.equal(await owedAt(site), 0, 'the debt stays paid once, not below zero');
    assert.ok(ks.purse() <= purse - 1 && ks.purse() >= purse - 3, `the purse holds its change from the swap (${purse} before, ${ks.purse()} now)`);
    // The key server goes on: its purse on disk is what it holds.
    const held = ks.purse();
    await ks.close();
    ks = await start(file());
    assert.equal(ks.purse(), held, 'the same after a restart');
    await ks.close();
  });
});
