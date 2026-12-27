/**
 * REVIEW13: programs that work at several mints, while one mint takes the connection and never answers (a frozen
 * process, a proxy whose back end is gone). What should hold: only what is of that mint waits. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, now, sleep, until } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

/** The mint, behind something that can be made to hang. */
async function hangable(clean: Cleanup, target: string) {
  const s = { hang: false, url: '', swaps: [] as number[] };
  const h = await listen(async (req, res) => {
    const body = (await bodyOf(req)).toString();
    if (s.hang) return; // (no answer, ever)
    if (req.url === '/v1/swap') s.swaps.push(Date.now());
    const r = await fetch(target + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
  });
  clean.add(h.close);
  return Object.assign(s, { url: h.url, close: h.close });
}
const hex = (n: number) => randomBytes(n).toString('hex');
const dirFor = async (clean: Cleanup) => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-review13-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

describe('one of two mints takes connections and never answers', { skip: noMint, timeout: 120_000 }, () => {
  for (const hang of [false, true])
    it(`the watchtower hands in a close at the other in time (${hang ? 'hanging' : 'control: both answer'})`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const [a, b] = [await hangable(clean, MINT), await hangable(clean, (await ownMint(clean, 2)).url)];
      const tower = await startWatchtower({ name: 'T', dir: await dirFor(clean), mintUrl: a.url, mints: [b.url], fee: 0, checkMs: 300 });
      clean.add(() => tower.close());
      const sk = newSecpKey().sk;
      const leave = async (mint: string, closeBy: number) => {
        const id = hex(32);
        const swap = { inputs: [{ id: '00' + hex(7), amount: 1, secret: hex(32), C: '02' + hex(32) }], outputs: [{ id: '00' + hex(7), amount: 1, B_: '02' + hex(32) }] };
        const r = await fetch(`${tower.url}/tower/${towerAccount(sk)}/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(signTowerUpload(sk, id, { balance: 5, closeBy, swap, mint })) });
        assert.equal(r.status, 200, await r.text());
      };
      a.hang = hang;
      await leave(a.url, now());
      await sleep(1500); // (a look begins, at the first mint)
      const due = now() + 1;
      await leave(b.url, due);
      const ok = await until(() => b.swaps.length > 0, 45_000);
      a.close(); // (refused now, so that the tower can be ended)
      t.diagnostic(ok ? `handed in ${((b.swaps[0]! - due * 1000) / 1000).toFixed(1)} s after it was due` : 'not handed in within 45 s');
      assert.ok(ok, 'the close at the mint that answers waits for the one that does not');
    });

  it('a release agent and a watchtower start at the other', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [a, b] = [await hangable(clean, MINT), await ownMint(clean, 2)];
    a.hang = true;
    const started: string[] = [];
    void startReleaseAgent({ name: 'A', dir: await dirFor(clean), mintUrl: a.url, mints: [b.url], sk: newSecpKey().sk, fee: 1, ohttp: false }).then((x) => (started.push('agent'), clean.add(() => x.close())), () => undefined);
    void startWatchtower({ name: 'T', dir: await dirFor(clean), mintUrl: a.url, mints: [b.url], fee: 1 }).then((x) => (started.push('tower'), clean.add(() => x.close())), () => undefined);
    await until(() => started.length === 2, 30_000);
    const intime = [...started].sort();
    a.close(); // (refused now, so that both start and can be ended)
    await until(() => started.length === 2, 30_000);
    assert.deepEqual(intime, ['agent', 'tower'], 'not started within 30 s');
  });
});
