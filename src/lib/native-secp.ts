/**
 * Server-side: check payment signatures with libsecp256k1 (bitcoinjs'
 * tiny-secp256k1, a WebAssembly build of Bitcoin Core's library) instead of
 * pure JavaScript. About 5x faster per check (scripts/bench-keyserver.ts,
 * docs/PERFORMANCE.md). Node only: browsers keep the pure-JS default.
 */
import { hexToBytes } from '@noble/hashes/utils.js';
import { digestVerifierName, setDigestVerifier } from './spilman/verify.ts';

let loading: Promise<boolean> | undefined;

/** Switch to libsecp256k1 for every channel check in this process. False (and the pure-JS default kept) if it can't load. */
export function useLibsecp256k1(): Promise<boolean> {
  if (process.env.PPK_PURE_JS_SECP) return Promise.resolve(false);
  return (loading ??= import('tiny-secp256k1').then(
    (ecc) => {
      setDigestVerifier((sig, digest, pub) => {
        try {
          const x = pub.length === 66 ? pub.slice(2) : pub;
          if (sig.length !== 128 || digest.length !== 64 || x.length !== 64) return false;
          return ecc.verifySchnorr(hexToBytes(digest), hexToBytes(x), hexToBytes(sig));
        } catch {
          return false;
        }
      }, 'libsecp256k1 (wasm)');
      return true;
    },
    () => false,
  ));
}

export { digestVerifierName };
