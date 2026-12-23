/**
 * Review (live): a comment posted on a stream's watch page is tagged with the
 * stream's address (30311:<pk>:<d>, from liveAsVideo in app.ts), but the
 * page loads comments for identities.addresses(pk, d), whose kind defaults to
 * 34235 (video). Comments on a stream are saved but never shown; the query
 * still names the stream to the relay.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { commentEvent, liveEvent, parseLive, sign, type VideoInfo } from '../src/tube/nostr.ts';
import { IdentityBook } from '../src/tube/identity.ts';

describe('review: comments on a live stream', () => {
  it('a comment posted on a stream is found by the query the watch page makes for its comments', () => {
    const sk = bytesToHex(generateSecretKey());
    const streamId = randomBytes(16).toString('hex');
    const ev = sign(
      {
        ...liveEvent({ streamId, title: 't', summary: '', hashtags: [], status: 'live', starts: 1, startSha256: 'a'.repeat(64), startUrls: ['http://m/x.json'], price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer: 'http://ks', mint: 'http://mint' }),
        created_at: 1,
      },
      sk,
    );
    const live = parseLive(ev)!;
    // As app.ts's liveAsVideo: the stream in a video's shape, with its own (30311) address.
    const v = { event: live.event, address: live.address, pubkey: live.pubkey, d: live.d } as unknown as VideoInfo;
    const posted = commentEvent(v, 'hello').tags.find((t) => t[0] === 'A')![1];
    // As app.ts's loadComments: pool.query([{ kinds: [KIND.comment], '#A': identities.addressesOf(v) }]).
    const queried = new IdentityBook().addressesOf(v);
    assert.deepEqual(commentEvent(v, 'hello').tags.filter((t) => t[0] === 'K' || t[0] === 'k').map((t) => t[1]), ['30311', '30311'], "the root's kind is the stream's");
    assert.ok(queried.includes(posted!), `posted under ${posted}, queried under ${queried.join(', ')}`);
  });
});
