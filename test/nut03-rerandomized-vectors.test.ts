/**
 * The test vectors of NUT-03 PR #463, mint-rerandomized V2 swap outputs
 * (SatsAndSports/nuts 1d528eb, tests/03-tests.md), for the wallet-side
 * primitives in src/lib/spilman/rerandomize.ts. The mint-side parts (R is
 * fresh, the retry on infinity or a reserved point) are the mint's business;
 * the rest is checked here, HTLC included (its transcript is the same).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { effectiveBlinding, outputTweak, rerandomizePoint, rerandomizedSigAllDigest, rerandomizedSigAllMessage, taggedSha256 } from '../src/lib/spilman/index.ts';

const P = secp256k1.Point;
const G = P.BASE;
const hex = (p: InstanceType<typeof P>) => p.toHex(true);
const R = '42'.repeat(32);
const T = 'ea8bfdd0711f5a0cdd1377930ed729ca779722a8a5f97156242fcef09965eeb5';
const zeroAux = new Uint8Array(32);
const sk = (n: number) => n.toString(16).padStart(64, '0');
const sign = (digest: string, n: number) => bytesToHex(schnorr.sign(hexToBytes(digest), hexToBytes(sk(n)), zeroAux));
const verify = (sig: string, digest: string, n: number) => schnorr.verify(hexToBytes(sig), hexToBytes(digest), schnorr.getPublicKey(hexToBytes(sk(n))));

const G1 = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const G2 = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const G3 = '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';

describe('NUT-03 PR #463 mint-rerandomized swap vectors', () => {
  it('shared mint tweak and additive points', () => {
    const t = outputTweak(R);
    assert.equal(t.toString(16).padStart(64, '0'), T, 'counter zero is accepted');
    assert.equal(bytesToHex(taggedSha256('Cashu_OutputRerandomization_secp256k1_v1', hexToBytes(R + '00000000'))), T);
    assert.equal(hex(G), G1);
    assert.equal(hex(G.multiply(2n)), G2);
    assert.equal(rerandomizePoint(G1, t), '020f78ce253e2f82c3f92f2e2c529f0c2320d628f0456e360f14e7005565f35ee6', 'G + tG');
    assert.equal(rerandomizePoint(G2, t), '03b0da7d80f73fdece3947e68b62c6cea972ba798600de31ce7a754d934e7d7c26', '2G + tG');
    const minusTG = hex(G.multiply(t).negate());
    assert.equal(minusTG, '037c6797ffee9183650748f55b3e90fcabfa9e0d26b068c86ee72f8c25f15b1146', '-tG');
    assert.throws(() => rerandomizePoint(minusTG, t), /infinity/, 'tG + (-tG) is infinity: rejected');
  });

  it('signing/unblinding example: Y = G, r = 1, a = 3', () => {
    const t = outputTweak(R);
    const B = G.multiply(2n); // Y + rG
    const Bp = P.fromHex(rerandomizePoint(hex(B), t));
    assert.equal(hex(Bp), '03b0da7d80f73fdece3947e68b62c6cea972ba798600de31ce7a754d934e7d7c26');
    const A = G.multiply(3n);
    assert.equal(hex(A), G3);
    const Cp = Bp.multiply(3n);
    assert.equal(hex(Cp), '033a0b1d9624a63e568496edc17143458e6fd1b73b829792087f6af6f4692cd728');
    const rEff = effectiveBlinding(1n, t);
    assert.equal(rEff.toString(16).padStart(64, '0'), 'ea8bfdd0711f5a0cdd1377930ed729ca779722a8a5f97156242fcef09965eeb6');
    const proofC = Cp.subtract(A.multiply(rEff));
    assert.equal(hex(proofC), G3, 'P = C\' - (r+t)A = aY');
    assert.throws(() => effectiveBlinding(secp256k1.Point.CURVE().n - t, t), /zero/, 'a zero effective scalar is rejected');
  });

  it('tagged SIG_ALL transcript: one output, empty inputs', () => {
    assert.equal(bytesToHex(sha256(hexToBytes(G1))), '0f715baf5d4c2ed329785cef29e562f73488c8a2bb9dbc5700b361d54b9b0554');
    assert.equal(bytesToHex(sha256(hexToBytes(G2))), 'b1c9938f01121e159887ac2c8d393a22e4476ff8212de13fe1939de2a236f0a7');
    const outs = [{ amount: 1, B_: G1 }];
    assert.equal(bytesToHex(rerandomizedSigAllMessage([], outs)), '00000000' + '00000001' + '01' + '0f715baf5d4c2ed329785cef29e562f73488c8a2bb9dbc5700b361d54b9b0554');
    assert.equal(rerandomizedSigAllDigest([], outs), '12ba73147194f4528cf2e06b4a557daff57a1f2153938106af49d51c399bbe2a');
    // The alternates the vectors name: a length prefix on the hash, or the raw point framed.
    const tag = 'Cashu_SigAllRerandomized_v1';
    assert.equal(bytesToHex(taggedSha256(tag, hexToBytes('00000000' + '00000001' + '01' + '00000020' + '0f715baf5d4c2ed329785cef29e562f73488c8a2bb9dbc5700b361d54b9b0554'))), '407b56261c9d046da7e2e5617bf07cacc64413894b2ccb81e3324c41a9cd8359');
    assert.equal(bytesToHex(taggedSha256(tag, hexToBytes('00000000' + '00000001' + '01' + '00000021' + G1))), '2e96fda9957222af5e1a8e8c581ab12ed8b5180108a554bdb934d661d9bc2c71');
    // Amount encoding: minimal big-endian, zero is empty.
    assert.equal(bytesToHex(rerandomizedSigAllMessage([], [{ amount: 0, B_: G1 }])).slice(8, 16), '00000000');
    assert.equal(bytesToHex(rerandomizedSigAllMessage([], [{ amount: 256, B_: G1 }])).slice(8, 20), '000000020100');
  });

  it('tagged SIG_ALL transcript: one input, two outputs, signature with key 1', () => {
    const inputs = [{ secret: 'example-input', C: G1 }];
    const outs = [
      { amount: 1, B_: G1 },
      { amount: 2, B_: G2 },
    ];
    const expected =
      '00000000' +
      '0000000d' + '6578616d706c652d696e707574' +
      '00000021' + G1 +
      '00000001' + '01' + '0f715baf5d4c2ed329785cef29e562f73488c8a2bb9dbc5700b361d54b9b0554' +
      '00000001' + '02' + 'b1c9938f01121e159887ac2c8d393a22e4476ff8212de13fe1939de2a236f0a7';
    assert.equal(bytesToHex(rerandomizedSigAllMessage(inputs, outs)), expected);
    const digest = rerandomizedSigAllDigest(inputs, outs);
    assert.equal(digest, '1cf1d9ebb188c3bef26728eb68650d00bef181e24c4e6dcd5f102808183ec9fc');
    const sig = sign(digest, 1);
    assert.equal(sig, 'd4d6e5d561a3e6430dfea89f9f786312c29aa88db0456f3828663c15d468aa7d71650eaa4718eca7e0db0b4217e728471ecd3d2b9e23feba50a57ee68b9bfe4e');
    const reversed = rerandomizedSigAllDigest(inputs, [...outs].reverse());
    assert.equal(reversed, 'c89da53d5da23ea64167e0dc3ff0d8c7b824fa8d6ad5727dddd35076d47417c2');
    assert.ok(!verify(sig, reversed, 1), 'the signature does not authorize the reordered request');
  });

  describe('two-input P2PK and HTLC authorization', () => {
    const outs = [
      { amount: 1, B_: G1 },
      { amount: 2, B_: G2 },
    ];
    const inputsFor = (secret0: string) => [
      { secret: secret0, C: G1 },
      { secret: secret0.replace('"nonce": "00000000000000000000000000000000"', '"nonce": "11111111111111111111111111111111"'), C: G2 },
    ];
    const tail = '00000001' + '01' + '0f715baf5d4c2ed329785cef29e562f73488c8a2bb9dbc5700b361d54b9b0554' + '00000001' + '02' + 'b1c9938f01121e159887ac2c8d393a22e4476ff8212de13fe1939de2a236f0a7';

    it('P2PK 2-of-2', () => {
      const secret = `["P2PK", {"data": "${G1}", "nonce": "00000000000000000000000000000000", "tags": [["sigflag", "SIG_ALL"], ["pubkeys", "${G2}"], ["n_sigs", "2"]]}]`;
      const inputs = inputsFor(secret);
      assert.equal(utf8ToBytes(inputs[0]!.secret).length, 267);
      assert.equal(utf8ToBytes(inputs[1]!.secret).length, 267);
      assert.notEqual(inputs[0]!.secret, inputs[1]!.secret);
      const msg = bytesToHex(rerandomizedSigAllMessage(inputs, outs));
      assert.ok(msg.startsWith('00000000' + '0000010b'));
      assert.ok(msg.endsWith(tail));
      const digest = rerandomizedSigAllDigest(inputs, outs);
      assert.equal(digest, 'fd3ade51140ee7316f1f95b3f2e55c61ddb82a8ce8b645be6ae6d221a88b3c9f');
      assert.equal(sign(digest, 1), 'b13d0056645a8eda768a397979e6763540e0749b15b7acb2d2e73ba60e68aa86d9704f080103c62d09b842bb689f0ce6537aecc26cd429825ae3af3b3da0f8c9');
      assert.equal(sign(digest, 2), 'ef0977a09c4df9b3af8f34e2374f53e9f359ba4238d787b1ddba0f35d0aaf48b3a60f9db1f1ec74d6a272a5ff5238edfbafab0dd635aa3fda4abc841d679825f');
      assert.equal(rerandomizedSigAllDigest(inputs, [...outs].reverse()), '88c0190df9997b266fd4290cc507eb6ae9712661f6fff76af10bdbf194f606e1', 'outputs reordered');
      assert.equal(rerandomizedSigAllDigest(inputs, [outs[0]!, { amount: 2, B_: G3 }]), '5377787396552d37556800f60a8b1e90803dc14b92876a6a51b70694d2fb9a70', 'second B_ = 3G');
      assert.equal(rerandomizedSigAllDigest(inputs, [outs[0]!, { amount: 3, B_: G2 }]), '4e486157d56c88cedfae5ddb346b2d10a1b4b5fc039abb1463e2af2306b21cab', 'second amount 3');
      const obsolete = msg.replace(tail, '00000001' + '01' + '00000021' + G1 + '00000001' + '02' + '00000021' + G2);
      assert.equal(bytesToHex(taggedSha256('Cashu_SigAllRerandomized_v1', hexToBytes(obsolete))), 'c1c3ae247a01b3e2c83646e4f9f12d3c16da5d6198145ee6bed831fb84d478f8', 'obsolete raw-point transcript');
    });

    it('HTLC receiver and refund', () => {
      const data = '425ed4e4a36b30ea21b90e21c712c649e8214c29b7eaf68089d1039c6e55384c';
      assert.equal(bytesToHex(sha256(new Uint8Array(32).fill(0x42))), data, 'data is SHA-256 of 32 bytes of 0x42');
      const secret = `["HTLC", {"data": "${data}", "nonce": "00000000000000000000000000000000", "tags": [["sigflag", "SIG_ALL"], ["pubkeys", "${G2}"], ["refund", "${G3}"], ["locktime", "1"]]}]`;
      const inputs = inputsFor(secret);
      assert.equal(utf8ToBytes(inputs[0]!.secret).length, 349);
      const msg = bytesToHex(rerandomizedSigAllMessage(inputs, outs));
      assert.ok(msg.startsWith('00000000' + '0000015d'));
      const digest = rerandomizedSigAllDigest(inputs, outs);
      assert.equal(digest, 'be691a010c111bd4689c18241cfe5a79893b443558db806d3000ec4268ec2670');
      assert.equal(sign(digest, 2), 'e14f243196f4857b290589a0326a1433107ccff557372d9f398b5bdf3bbb045193b8a1f9271b26603068f000140dc702a9cbf7c765e50812f1e4ce3e86a93a46', 'receiver');
      assert.equal(sign(digest, 3), 'c6a2b4c82137bac2118b37d0d086c18aa893893aa674b41304039dd2359cb503512d360b963970b4480a90b10f3846a1995d5d5f6ce9bda26ea1bb82323090e9', 'refund');
      assert.equal(rerandomizedSigAllDigest(inputs, [...outs].reverse()), 'f1392f8a4083843c1875a43593675b97524a462469526d78462f1d8c321f0289');
      const obsolete = msg.replace(tail, '00000001' + '01' + '00000021' + G1 + '00000001' + '02' + '00000021' + G2);
      assert.equal(bytesToHex(taggedSha256('Cashu_SigAllRerandomized_v1', hexToBytes(obsolete))), '67003e2d948944565c26d5a31de6874da42bab8c2558dcb980fa97b75c162de5');
    });
  });
});
