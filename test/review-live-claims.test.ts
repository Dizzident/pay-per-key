/**
 * Review (live): claims of docs/LIVE.md checked and found true (these pass).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519, signManifest } from '../src/lib/crypto.ts';
import { verifyManifest, type Manifest, type SignedManifest } from '../src/lib/manifest.ts';
import { verifyLiveEnd, verifyLiveEntry, verifyLiveStart, type LiveEntry, type LiveStart, type Signed } from '../src/lib/live.ts';

const creator = generateCreatorKeys();
const sign = <T>(body: T): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) });
const start: LiveStart = { version: 1, type: 'live-start', streamId: randomBytes(16).toString('hex'), title: 's', creator: creator.publicKey, keyServer: 'http://ks', unit: 'sat', mints: ['http://mint'], startedAt: '2026-12-23T00:00:00Z', segmentSeconds: 2, price: 1 };

describe('review: type confusion between live records and video manifests', () => {
  it("a stream's signed start record does not pass for a video manifest", () => {
    const s = sign(start);
    let ok = false;
    try {
      ok = verifyManifest({ manifest: s.body as unknown as Manifest, signature: s.signature } as SignedManifest).ok;
    } catch {
      ok = false; // throws (no segments): fetchManifest catches it and skips the mirror
    }
    assert.equal(ok, false);
  });

  it("a video manifest signed by the same key does not pass for any live record", () => {
    const manifest = { version: 1, contentId: '', title: 'v', creator: creator.publicKey, keyServer: 'http://ks', unit: 'sat', mints: ['http://mint'], createdAt: start.startedAt, segments: [] } as unknown as Manifest;
    const sm = signManifest(manifest, creator.privateKeyPem);
    const asSigned = { body: sm.manifest, signature: sm.signature } as unknown as Signed<never>;
    assert.equal(verifyLiveStart(asSigned).ok, false);
    assert.equal(verifyLiveEntry(asSigned as Signed<LiveEntry>, start).ok, false);
    assert.equal(verifyLiveEnd(asSigned, start).ok, false);
  });

  it("an entry of another stream by the same creator is refused (no replay across streams)", () => {
    const e: LiveEntry = { type: 'live-entry', streamId: randomBytes(16).toString('hex'), index: 0, duration: 2, iv: '0'.repeat(32), cipherSha256: 'a'.repeat(64), plainSha256: 'b'.repeat(64), madeAt: Math.floor(Date.now() / 1000) };
    assert.equal(verifyLiveEntry(sign(e), start).ok, false);
  });
});
