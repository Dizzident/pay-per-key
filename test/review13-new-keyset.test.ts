/**
 * REVIEW13: a mint changes its keyset while a key server runs that nobody asks for a channel or a key (its viewers buy
 * from release agents). What agents hold for it in the new keyset must be collected: the key server has to read the mint's
 * keysets again. Needs a test mint (PPK_MINT).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serializeProofs, type Proof } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';

it('payments in a keyset that the mint has had only since the start', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const hits: string[] = [];
  const mint = await listen(async (req, res) => {
    const body = (await bodyOf(req)).toString();
    hits.push(req.url!);
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
  });
  clean.add(mint.close);
  const w = await ViewerWallet.open(MINT);
  await w.topUp(8);
  const proofs = (w as unknown as { proofs: Proof[] }).proofs.map((p) => ({ ...p, id: '00' + randomBytes(7).toString('hex') }));
  let asked = 0;
  const agent = await listen((_req, res) => (asked++, void res.end(JSON.stringify({ proofs: serializeProofs(proofs) }))));
  clean.add(agent.close);
  const out = await mkdtemp(join(tmpdir(), 'ppk-review13-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const log: string[] = [];
  const ks = await startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: ':memory:', locked: { privkey: newSecpKey().sk }, releaseAgents: { urls: () => [agent.url], everyMs: 300 }, log: (m) => void log.push(m) });
  clean.add(() => ks.close());
  const before = hits.length;
  assert.ok(await until(() => asked >= 3), 'control: the agent is asked');
  await sleep(500);
  t.diagnostic(`asked the agent ${asked} times; the mint since then: ${hits.slice(before).join(' ') || 'nothing'}; log: ${log.slice(-2).join(' | ')}`);
  assert.ok(hits.slice(before).some((x) => x.startsWith('/v1/keysets')), 'its keysets are not read again, and nothing is said');
});
