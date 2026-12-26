/**
 * Review of 9a5e633 (MAXREVIEW3.md): a key server that takes money at two mints starts also while the second one has a bad
 * moment, or is being shut down (src/lib/keyserver.ts, openOther). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { Cleanup, MINT, makeVideo, noMint } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor, front, type Answer } from './maxreview3-lib.ts';

describe('a key server with two mints', { skip: noMint, timeout: 60_000 }, () => {
  const keysets: Record<string, unknown>[] = [];
  const cases: [string, (path: string) => Answer | undefined][] = [
    ['starts (control)', () => undefined],
    ['starts and sells at the first while the second has retired its keys (it still pays out, and issues nothing)', (path) => (path === '/v1/keysets' ? [200, JSON.stringify({ keysets: keysets.map((k) => ({ ...k, active: false })) })] : undefined)],
    ['starts and sells at the first while the second has a fault of its own', (path) => (path === '/v1/keysets' ? [400, '{"detail":"failed to acquire database locks","code":0}'] : undefined)],
  ];
  for (const [title, instead] of cases)
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      keysets.splice(0, keysets.length, ...((await (await fetch(`${MINT}/v1/keysets`)).json()) as { keysets: Record<string, unknown>[] }).keysets);
      const second = await front(clean);
      second.instead = instead;
      const out = await dirFor(clean);
      const v = makeVideo({ segments: 2, bytes: 16 });
      await putVideo(out, v);
      const ks = await startKeyServer({ outDir: out, mintUrl: MINT, mints: [second.url], stateFile: ':memory:', log: () => undefined }).catch((e: Error) => e);
      if (!(ks instanceof Error)) clean.add(() => ks.close());
      const status = ks instanceof Error ? `not up: ${ks.message}` : await fetch(`${ks.url}/content/${v.manifest.contentId}/key/0`).then((r) => r.status);
      t.diagnostic(`asked for a key: ${status}`);
      assert.equal(status, 402, 'one answer with code 0, which Nutshell gives to any fault of its own, ends the start, although the first mint works');
    });
});
