/** sha256 by WebCrypto (off the thread), where there is one; else in JavaScript. */
import { bytesToHex } from '../../lib/iso.ts';
import { sha256Hex } from '../../tube/dsearch/index.ts';

export const webHash = async (b: Uint8Array): Promise<string> => (globalThis.crypto?.subtle ? bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', b as unknown as BufferSource))) : sha256Hex(b));
