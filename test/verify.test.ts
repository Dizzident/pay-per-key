/** The libsecp256k1 (WASM) and pure-JS digest verifiers agree, on good and bad signatures alike. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { digestVerifierName, setDigestVerifier, verifyDigest } from '../src/lib/spilman/verify.ts';
import { useLibsecp256k1 } from '../src/lib/native-secp.ts';

describe('digest verifiers', () => {
  it('libsecp256k1 and noble give identical answers', async () => {
    const cases: [string, string, string, string][] = [];
    for (let i = 0; i < 200; i++) {
      const sk = secp256k1.utils.randomSecretKey();
      const x = bytesToHex(schnorr.getPublicKey(sk));
      const compressed = bytesToHex(secp256k1.getPublicKey(sk, true));
      const d = sha256(new TextEncoder().encode(`m${i}`));
      const sig = schnorr.sign(d, sk);
      const bad = sig.slice();
      bad[i % 64]! ^= 1 << i % 8;
      const otherD = bytesToHex(sha256(new TextEncoder().encode(`other${i}`)));
      cases.push(['good x-only', bytesToHex(sig), bytesToHex(d), x]);
      cases.push(['good compressed', bytesToHex(sig), bytesToHex(d), compressed]);
      cases.push(['flipped bit', bytesToHex(bad), bytesToHex(d), x]);
      cases.push(['other digest', bytesToHex(sig), otherD, compressed]);
    }
    cases.push(['garbage', 'zz'.repeat(64), '00'.repeat(32), '02' + '11'.repeat(32)], ['short sig', 'ab', '00'.repeat(32), '11'.repeat(32)], ['bad key', '00'.repeat(64), '00'.repeat(32), 'ff'.repeat(32)]);

    setDigestVerifier(undefined);
    const pure = cases.map(([, s, d, p]) => verifyDigest(s, d, p));
    assert.ok(await useLibsecp256k1(), 'libsecp256k1 loads');
    assert.match(digestVerifierName(), /libsecp256k1/);
    const wasm = cases.map(([, s, d, p]) => verifyDigest(s, d, p));
    for (let i = 0; i < cases.length; i++) assert.equal(wasm[i], pure[i], `${cases[i]![0]} #${i}`);
    assert.equal(pure.filter(Boolean).length, 400, 'all good signatures, and only those, verify');
  });
});
