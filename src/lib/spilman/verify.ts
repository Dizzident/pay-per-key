/**
 * BIP-340 verification of a 32-byte digest, with a swappable backend.
 *
 * The default is cashu-ts (noble-curves, pure JavaScript: about 0.75 ms per
 * check), which runs anywhere. Servers that check many payments switch to
 * libsecp256k1 compiled to WebAssembly (src/lib/native-secp.ts: about 0.14 ms),
 * the library Bitcoin Core uses. Both give the same answers (test/verify.test.ts).
 */
import { schnorrVerifyDigest } from '@cashu/cashu-ts';

export type DigestVerifier = (signatureHex: string, digestHex: string, pubkeyHex: string) => boolean;

const noble: DigestVerifier = (s, d, p) => schnorrVerifyDigest(s, d, p);
let impl: DigestVerifier = noble;
let name = 'noble-curves';

/** pubkeyHex: x-only (64 hex) or SEC1-compressed (66 hex); digestHex: 32 bytes. */
export const verifyDigest: DigestVerifier = (s, d, p) => impl(s, d, p);

export function setDigestVerifier(v: DigestVerifier | undefined, backend = 'custom') {
  impl = v ?? noble;
  name = v ? backend : 'noble-curves';
}

export const digestVerifierName = () => name;
