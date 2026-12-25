/**
 * Review of the six Nostr fixes (9b41f85): an answer its relay did not finish
 * says `more` even with no events, so a video's page offers "Older comments"
 * with none shown. Pressing it (app.ts loadComments) should then find them.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec6-nostr-older.test.ts
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { KIND, matchFilter, sign, type Filter } from '../src/tube/nostr.ts';
import { nostrServe } from '../src/tube/nostr-gateway.ts';
import { ObliviousRelayPool } from '../src/tube/nostr-ohttp.ts';
import { olderThan, readComments } from '../src/web/tube/comment-reads.ts';

it('"Older comments", offered because a relay was slow, finds the comments', async () => {
  const comment = sign({ kind: KIND.comment, content: 'hello', tags: [['A', 'video-a']], created_at: Math.floor(Date.now() / 1000) - 60 }, bytesToHex(generateSecretKey()));
  // A relay that does not answer its first comments read in time, and every later one at once.
  let slow = true;
  const asked: Filter[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.on('listening', () => r()));
  wss.on('connection', (ws) =>
    ws.on('message', (m) => {
      const [type, id, ...filters] = JSON.parse(String(m)) as [string, string, ...Filter[]];
      if (type !== 'REQ') return;
      if (filters[0]!.kinds?.includes(KIND.comment)) {
        asked.push(filters[0]!);
        if (slow) return void (slow = false);
      }
      if (filters.some((f) => matchFilter(f, comment))) ws.send(JSON.stringify(['EVENT', id, comment]));
      ws.send(JSON.stringify(['EOSE', id]));
    }),
  );
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
  const serve = nostrServe({ relays: [url] });
  const pool = new ObliviousRelayPool([url], { pollMs: 600_000, fetch: async (u, init) => (await serve(new Request(u, init)))! });
  try {
    // As app.ts loadComments: refresh(), then older.onclick if the button shows.
    const filter = { kinds: [KIND.comment], '#A': ['video-a'], limit: 200 };
    const first = await readComments(pool, filter, () => true);
    assert.equal(first.comments.length, 0, 'the first read was not answered in time');
    if (!first.more) return; // (no button)
    const older = await readComments(pool, olderThan(filter, first.comments), () => true, first.comments);
    assert.equal(older.comments.length, 1, `the button found nothing: it asked with "until": ${JSON.stringify(asked.at(-1)!.until)} (Math.min of no comments is Infinity, which JSON writes as null), which matches no event; the app then hides the button`);
  } finally {
    pool.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
});
