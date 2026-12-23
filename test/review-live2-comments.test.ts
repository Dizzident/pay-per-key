/**
 * Review round 2 (17b5ac4, C3): commentEvent takes K/k from the announcement's kind, and the page queries
 * identities.addressesOf(v). For a video nothing may change: the same tags as before (34235) and the same
 * addresses as identities.addresses(pk, d), predecessor keys included (GAPS D5).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { commentEvent, KIND, parseVideo, sign, videoEvent } from '../src/tube/nostr.ts';
import { IdentityBook } from '../src/tube/identity.ts';

describe('review round 2: video comments after the kind change', () => {
  it('a video comment is tagged and queried exactly as before', () => {
    const sk = bytesToHex(generateSecretKey());
    const pk = getPublicKey(Buffer.from(sk, 'hex'));
    const v = parseVideo(
      sign(
        {
          ...videoEvent({ contentId: '1'.repeat(32), title: 't', summary: '', hashtags: [], duration: 8, manifestSha256: '9'.repeat(64), manifestUrls: ['https://b1/x.json'], thumbnailUrls: [], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'https://ks', mint: 'https://mint' }),
          created_at: 1,
        },
        sk,
      ),
    )!;
    assert.ok(v, 'parsed');
    assert.equal(v.event.kind, KIND.video);
    const tags = commentEvent(v, 'hi', 'wss://r').tags;
    // The tags the code wrote before 17b5ac4 (String(KIND.video) for both kinds).
    assert.deepEqual(tags, [
      ['A', `${KIND.video}:${pk}:${v.d}`, 'wss://r'],
      ['K', String(KIND.video)],
      ['P', pk],
      ['a', `${KIND.video}:${pk}:${v.d}`, 'wss://r'],
      ['e', v.event.id, 'wss://r'],
      ['k', String(KIND.video)],
      ['p', pk],
    ]);
    const book = new IdentityBook();
    assert.deepEqual(book.addressesOf(v), book.addresses(pk, v.d), 'the same addresses as the call it replaced');
  });
});
