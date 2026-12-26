/**
 * Review of 9e54bbf (MAXREVIEW3.md): a key server that takes money at two mints, one of which is gone for good
 * (src/lib/keysets.ts, onceMintAnswers; src/lib/keyserver.ts). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { Cleanup, MINT, bodyOf, listen, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

describe('a key server with two mints', { skip: noMint, timeout: 90_000 }, () => {
  it('starts again and sells at the one that works while the other is gone', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const gone = await listen(() => undefined);
    gone.close(); // (nobody listens there now)
    const out = await dirFor(clean);
    const v = makeVideo({ segments: 2, bytes: 16 });
    await putVideo(out, v);
    const log: string[] = [];
    const starting = startKeyServer({ outDir: out, mintUrl: MINT, mints: [gone.url], stateFile: ':memory:', log: (m) => void log.push(m) });
    clean.add(async () => {
      // So that this test can end: the other mint comes back.
      const back = createServer((req, res) => void bodyOf(req).then((b) => fetch(MINT + req.url, { method: req.method, ...(b.length && { body: b, headers: { 'Content-Type': 'application/json' } }) })).then(async (r) => res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text()), () => res.destroy()));
      await new Promise<void>((r) => back.listen(Number(new URL(gone.url).port), '127.0.0.1', r));
      await (await starting).close();
      back.closeAllConnections();
      back.close();
    });
    const ks = await Promise.race([starting, sleep(20_000).then(() => undefined)]);
    const status = ks && (await fetch(`${ks.url}/content/${v.manifest.contentId}/key/0`).then((r) => r.status));
    t.diagnostic(`after 20 s: ${ks ? `up, and asks ${status} for a key` : 'not up'}; its log: ${log.join(' | ').slice(0, 200)}`);
    assert.equal(status, 402, 'it waits for a mint that never comes back, and sells nothing at the other: a mint may be shut down (GAPS P6), and that is what the second one is for');
  });
});
