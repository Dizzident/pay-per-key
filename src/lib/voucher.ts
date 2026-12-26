/**
 * Vouchers: a period's pay for one storage host, made ahead, that anyone can
 * carry and only that host can spend (docs/BACKUPS.md, "Checkers"). Standard
 * Cashu parts (NUT-11 P2PK): locked to the host's key, refundable to the
 * creator after a locktime, SIG_ALL. The creator leaves them with checkers,
 * who hand one over after each passed check while the creator is away. A
 * checker cannot spend them, nor hand them in for a piece of its own: each
 * names the piece it pays for in its lock (review 55, H1), as a hash with a
 * salt that goes with it, so that the mint, which sees the lock when the
 * voucher is claimed, does not learn which piece. At worst, together with a host, it hands over
 * that host's vouchers unearned.
 */
import { createHash } from 'node:crypto';
import { OutputData, P2PKBuilder, parseP2PKSecret, type Proof, type Wallet } from '@cashu/cashu-ts';
import { grossFor } from './backup-math.ts';
import { readLock, type Funder } from './endowment.ts';

const forPiece = (piece: string, salt: string) => createHash('sha256').update(`ppk-voucher-v2\n${piece}\n${salt}`).digest('hex');

/** `count` payments that each leave the host at least `net` after it claims them, as outputs to fund (keep them first: a lost answer is restored from them). */
export function voucherOutputs(wallet: Wallet, o: { /** sha256 of the piece it pays for. */ piece: string; /** 32 random bytes, hex: handed over with the voucher. */ salt: string; hostKey: string; refundKey: string; locktime: number; net: number; count: number }): OutputData[][] {
  const keyset = wallet.getKeyset();
  if (keyset.expiry !== undefined && keyset.expiry < o.locktime + 86_400) throw new Error('the mint’s keyset expires before these payments could be taken back');
  const lock = new P2PKBuilder().addLockPubkey(o.hostKey).lockUntil(o.locktime).addRefundPubkey(o.refundKey).sigAll().addTag('piece', forPiece(o.piece, o.salt)).toOptions();
  return Array.from({ length: o.count }, () => OutputData.createP2PKData(lock, grossFor(o.net, keyset.fee), keyset));
}

/** Fund them in one swap; the proofs of each. (One swap per host: hosts that work with the mint must not learn that they share a customer.) */
export async function fundVouchers(funder: Funder, vouchers: OutputData[][]): Promise<Proof[][]> {
  const all = vouchers.flat();
  const got = await funder.sendToOutputs(all.reduce((s, x) => s + x.blindedMessage.amount.toNumber(), 0), all);
  const bySecret = new Map(got.map((p) => [p.secret, p]));
  return vouchers.map((v) =>
    v.map((x) => {
      const p = bySecret.get(new TextDecoder().decode(x.secret));
      if (!p) throw new Error('the swap did not return what was asked for');
      return p;
    }),
  );
}

/** A host's look at a voucher: its own lock, with time left to claim it. What is wrong, or undefined. (That the mint signed it shows when it is claimed.) */
export function checkVoucher(proofs: Proof[], hostKey: string, piece: string, salt: string, nowSec = Date.now() / 1000): string | undefined {
  if (!proofs.length || proofs.length > 64) return 'no proofs, or too many';
  if (new Set(proofs.map((p) => p.secret)).size !== proofs.length) return 'a proof is there twice';
  if (typeof salt !== 'string' || !/^[0-9a-f]{64}$/.test(salt)) return 'no salt';
  for (const p of proofs) {
    const l = readLock(p.secret);
    if (!l || l.main.join() !== hostKey || l.nSigs !== 1 || !l.sigAll || l.other.join() !== 'piece') return 'not locked to this host alone';
    const tags = (parseP2PKSecret(p.secret) as [string, { tags: string[][] }])[1].tags;
    if (tags.find((t) => t[0] === 'piece')!.slice(1).join() !== forPiece(piece, salt)) return 'made for another piece';
    if (l.locktime !== undefined && l.locktime < nowSec + 60) return 'the creator may take it back now';
  }
  return undefined;
}

export const voucherId = (proofs: Proof[]) => createHash('sha256').update(proofs.map((p) => p.secret).sort().join('\n')).digest('hex');
