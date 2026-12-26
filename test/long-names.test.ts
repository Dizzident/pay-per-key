/** What strangers send as an address may be long: it costs a service no more than its length (finding 39 of the review of 2026-12-26). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { normalizeMint as asInParams } from '../src/lib/spilman/params.ts';
import { normalizeMint } from '../src/lib/multi-mint.ts';
import { IDENTITY_KIND, parseNutzapInfo } from '../src/tube/identity.ts';
import type { NostrEvent } from '../src/tube/nostr.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const long = `http://a${'/'.repeat(60_000)}x`;
/** The time of the quickest of three runs (ms): the computer may be busy. */
const ms = (run: () => unknown) => Math.min(...[0, 1, 2].map(() => {
  const from = performance.now();
  run();
  return performance.now() - from;
}));

describe('an address with many slashes in it', () => {
  for (const [name, run] of [['in channel parameters', () => asInParams(long)], ['of a mint', () => normalizeMint(long)], ['in a nutzap announcement', () => parseNutzapInfo({ kind: IDENTITY_KIND.nutzapInfo, tags: [['mint', long]] } as unknown as NostrEvent)]] as const)
    it(`is read at once, ${name}`, () => assert.ok(ms(run) < 50, `took ${ms(run).toFixed(0)} ms`));

  it('is still the same without those at its end', () => {
    for (const f of [asInParams, normalizeMint]) assert.deepEqual(['http://a/b//', 'http://a', '///', '', 'http://a/ b'].map(f), ['http://a/b', 'http://a', '', '', 'http://a/ b']);
  });

  it('is cut nowhere by an expression that looks at each run of slashes from each of its slashes', () => {
    const files = readdirSync(new URL('../src', import.meta.url), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length > 50);
    assert.deepEqual(files.filter((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').includes('/\\/+$/')), []);
  });

  it('does not keep a key server from its other clients', { skip: !mintUp && `no mint at ${MINT}`, timeout: 60_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-long-'));
    const ks = await startKeyServer({ outDir: dir, mintUrl: MINT, port: 0, channels: { privkey: newSecpKey().sk }, stateFile: ':memory:' });
    t.after(async () => {
      await new Promise((r) => ks.server.close(r));
      await rm(dir, { recursive: true, force: true });
    });
    const open = fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify({ params: { mint: `http://a${'/'.repeat(100_000)}x` } }) });
    // (In this process, so its own clock shows how long it stood still.)
    let [last, still] = [performance.now(), 0];
    const beat = setInterval(() => ([still, last] = [Math.max(still, performance.now() - last), performance.now()]), 5);
    const res = await open;
    await new Promise((r) => setTimeout(r, 20));
    clearInterval(beat);
    assert.equal(res.status, 400);
    assert.ok((await res.text()).length < 2_000, 'nor is all of it sent back');
    assert.ok(still < 1_000, `it stood still for ${still.toFixed(0)} ms`);
  });
});
