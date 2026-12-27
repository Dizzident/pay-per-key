/**
 * REVIEW14: a watchtower of before several mints, started with another mint named first while the mint of its closes does
 * not answer for a moment. Needs a test mint (PPK_MINT).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { Cleanup, noMint, now, sleep } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

for (const away of [false, true])
  it(`a close goes to its own mint (${away ? 'which was away at the first start only' : 'control: which answers'})`, { skip: noMint, timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    const dir = await mkdtemp(join(tmpdir(), 'ppk-review14-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const sk = newSecpKey().sk;
    const id = randomBytes(32).toString('hex');
    const point = '02' + randomBytes(32).toString('hex');
    const swap = { inputs: [{ id: a.keyset, amount: 1, secret: randomBytes(32).toString('hex'), C: point }], outputs: [{ id: a.keyset, amount: 1, B_: point }] };
    const first = await startWatchtower({ name: 'T', dir, mintUrl: a.url, fee: 0 });
    const up = await fetch(`${first.url}/tower/${towerAccount(sk)}/${id}`, { method: 'POST', body: JSON.stringify(signTowerUpload(sk, id, { balance: 5, closeBy: now() + 8, swap })) });
    assert.equal(up.status, 200, await up.text());
    await first.close();
    const db = new StateDb(join(dir, 'state.db'));
    db.scoped('fees:').table('mints').keys().forEach((k) => db.scoped('fees:').table('mints').delete(k)); // (as that version left it)
    db.close();
    const log: string[] = [];
    const start = () => startWatchtower({ name: 'T', dir, mintUrl: b.url, mints: [a.url], fee: 0, checkMs: 300, log: (m) => void log.push(m) });
    if (away) a.instead = () => [502, 'Bad gateway'];
    const starting = start();
    if (away) await sleep(1500);
    a.instead = undefined; // (back at once; and the tower is started again, to be fair)
    let tower = await starting;
    await tower.close();
    tower = await start();
    clean.add(() => tower.close());
    [a.swaps, b.swaps] = [0, 0];
    await sleep(11_000);
    t.diagnostic(`swaps asked of its own mint: ${a.swaps}, of the other: ${b.swaps}; ${log.filter((x) => /error/.test(x)).join(' | ').slice(0, 500)}`);
    assert.ok(a.swaps > 0, 'the close is handed in at the wrong mint, for good');
  });
