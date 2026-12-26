/**
 * REVIEWRET5.md, services that start again with nobody there: one of two
 * mints is gone, or the power was cut. Each test says what should hold. Needs
 * a test mint (PPK_MINT).
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, MINT, bodyOf, noMint, now, setup } from './reviewret-lib.ts';

/** The test mint under another address, where it can go away and come back. */
async function otherMint() {
  const s = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = (await bodyOf(req)).toString();
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
  });
  const come = (port: number) => new Promise<number>((r) => s.listen(port, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const port = await come(0);
  return { url: `http://127.0.0.1:${port}`, come: () => come(port), go: () => new Promise((r) => (s.close(r), s.closeAllConnections())) };
}

describe('a key server that takes the ecash of two mints', { skip: noMint, timeout: 90_000 }, () => {
  it('starts, and sells at the first, while the second is gone for good', async (t) => {
    const clean = new Cleanup();
    const second = await otherMint();
    const starts: Promise<unknown>[] = [];
    t.after(async () => {
      await second.come(); // (a start that waits cannot be called off: only its mint ends it)
      await Promise.all(starts);
      await clean.run();
      await second.go();
    });
    const start = async (what: string) => {
      const dir = await mkdtemp(join(tmpdir(), 'ppk-reviewret5-'));
      clean.add(() => rm(dir, { recursive: true, force: true }));
      const log: string[] = [];
      const s = startKeyServer({ outDir: dir, mintUrl: MINT, mints: [second.url], port: 0, ohttp: false, log: (x) => void log.push(x) });
      starts.push(s.then((x) => clean.add(() => (x as unknown as { close(): Promise<void> }).close()), () => undefined));
      const got = await Promise.race([s.then((x) => `runs, with purses at ${Object.keys(x.balances()).length} mints`, (e: Error) => `ended: ${e.message}`), new Promise<string>((r) => setTimeout(r, 10_000, 'still waits'))]);
      return { got, log: `${what}: ${got} (its log: ${log.join('; ') || 'nothing'})` };
    };
    const both = await start('both mints there');
    assert.match(both.got, /^runs, with purses at 2 mints/, 'control: both are there');
    await second.go();
    const one = await start('the second gone, after ten seconds');
    t.diagnostic(`${both.log}; ${one.log}`);
    assert.match(one.got, /^runs/, 'WALLET.md: a mint can "vanish", and "the answer here is to spread it": but one that vanished keeps the key server from ever starting again, and nothing is sold at the other either');
  });
});

describe('the agent', { skip: noMint, timeout: 120_000 }, () => {
  it('starts again after a power cut, though another program has the process number it had', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    /** What a run leaves that was cut off: its lease, renewed so many seconds ago. */
    const cutOff = (name: string, pid: number, ago: number) => {
      const dbFile = join(c.root, `${name}.db`);
      const db = new StateDb(dbFile);
      db.table('lease').put('retainers', { id: 'ab'.repeat(16), host: hostname(), pid, renewed: now() - ago });
      db.close();
      return dbFile;
    };
    const start = (dbFile: string) => {
      const began = Date.now();
      return c.agent({}, { dbFile, sats: 0 }).then(() => 'runs', (e: Error) => `ended after ${Math.round((Date.now() - began) / 1000)} s: ${e.message}`);
    };
    // (No process has this number: the largest is 4194304.)
    assert.equal(await start(cutOff('free', 4_194_305, 5)), 'runs', 'control: its old number belongs to nobody');
    // A board without a clock of its own begins with the time it wrote down last, ten minutes back: until it has asked for the time, the lease was renewed "in ten minutes".
    const got = await start(cutOff('taken', process.ppid, -600));
    t.diagnostic(`its old process number belongs to another program, and the clock is ten minutes behind: ${got}`);
    assert.equal(got, 'runs', 'numbers are given in the same order after every start of the machine. Nobody renews that lease; the agent does not wait to see it, and ends');
  });
});
