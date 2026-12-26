/**
 * Review 55: the browser app's privacy (src/web/tube/*), run in Node with
 * stand-ins for browser APIs. No mint needed. Each test fails on the current
 * code for the reason in its name, after checking its preconditions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { verifyEvent } from 'nostr-tools/pure';

test('review55 P1: posting (a comment, a curator list, the automatic "wanted" note) makes the page fetch a script from the site at that moment', async () => {
  // A stand-in for the browser's Worker: records the script it is asked to load (from the site: the page's own origin), then fails,
  // so that mining falls back to the page's thread.
  const asked: string[] = [];
  const saved = (globalThis as { Worker?: unknown }).Worker;
  (globalThis as { Worker?: unknown }).Worker = class {
    constructor(url: URL | string) {
      asked.push(String(url));
      throw new Error('no workers here');
    }
  };
  try {
    const { signWithWork } = await import('../src/web/tube/pow-client.ts');
    assert.equal(asked.length, 0, 'loading the page’s code asks for nothing');
    const ev = await signWithWork({ kind: 1111, tags: [], content: 'a comment' }, Buffer.from(generateSecretKey()).toString('hex'), 4);
    assert.ok(verifyEvent(ev), 'control: the comment is signed, with its work');
    const fromSite = asked.filter((u) => u.endsWith('/pow-worker.js'));
    assert.deepEqual(
      fromSite,
      [],
      `the site, which sees the viewer's address, should learn nothing from a post (docs/TUBE.md: it learns the address and, for sponsored videos, which video); yet mining asked for ${fromSite.length} script(s) at that moment: ${fromSite[0]?.split('/').slice(-3).join('/')}`,
    );
  } finally {
    (globalThis as { Worker?: unknown }).Worker = saved;
  }
});
