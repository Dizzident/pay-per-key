/** REVIEW13: smaller points. The last test needs a test mint (PPK_MINT). */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Hls from 'hls.js';
import { newSecpKey } from '../src/lib/locked.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { leaveOutPaying } from '../src/web/paying-loader.ts';
import { Cleanup, MINT, noMint, now } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

it('the time that a segment waits for its key does not count as its download', () => {
  let parsed: ((e: string, d: unknown) => void) | undefined;
  leaveOutPaying({ on: (e: string, f: typeof parsed) => e === Hls.Events.FRAG_PARSED && (parsed = f) } as unknown as Hls);
  const after = (loadEnd: number, start: number, end: number) => {
    const stats = { loading: { start: 1000, first: 1010, end: loadEnd }, parsing: { start, end } };
    parsed!('', { frag: { stats } });
    return stats.parsing.end;
  };
  assert.equal(after(1050, 1450, 1460), 1060, '400 ms for the key, 10 ms to parse');
  assert.equal(after(1050, 1050, 1060), 1060, 'no wait: as it was');
});

it('closes held from before a watchtower knew several mints stay at their mint, whichever is named first', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const other = await ownMint(clean, 2);
  const dir = await mkdtemp(join(tmpdir(), 'ppk-review13-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  const sk = newSecpKey().sk;
  const id = randomBytes(32).toString('hex');
  const { keysets } = (await (await fetch(`${MINT}/v1/keysets`)).json()) as { keysets: { id: string }[] };
  const point = '02' + randomBytes(32).toString('hex');
  const swap = { inputs: [{ id: keysets[0]!.id, amount: 1, secret: randomBytes(32).toString('hex'), C: point }], outputs: [{ id: keysets[0]!.id, amount: 1, B_: point }] };
  const first = await startWatchtower({ name: 'T', dir, mintUrl: MINT, fee: 0 });
  const up = await fetch(`${first.url}/tower/${towerAccount(sk)}/${id}`, { method: 'POST', body: JSON.stringify(signTowerUpload(sk, id, { balance: 5, closeBy: now() + 3600, swap })) });
  assert.equal(up.status, 200, await up.text());
  await first.close();
  const db = new StateDb(join(dir, 'state.db'));
  db.scoped('fees:').table('mints').keys().forEach((k) => db.scoped('fees:').table('mints').delete(k)); // (as that version left it)
  db.close();
  const tower = await startWatchtower({ name: 'T', dir, mintUrl: other.url, mints: [MINT], fee: 0 });
  clean.add(() => tower.close());
  assert.equal(((await (await fetch(`${tower.url}/tower/info`)).json()) as { mint: string }).mint, MINT, 'the mint of those that name none');
});
