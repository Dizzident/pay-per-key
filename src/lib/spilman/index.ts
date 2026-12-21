/**
 * Offline Spilman (unidirectional) payment channels on Cashu: an exact
 * implementation of the draft NUT-XX, cashubtc/nuts PR #296 at commit 0b88306
 * (docs/spec/nut-xx-spilman-0b88306.md, vectors in
 * docs/spec/nut-xx-spilman-tests-0b88306.md, encoded in
 * test/spilman-vectors.test.ts).
 *
 * Implemented: both commitment modes, ORDINARY and RERANDOMIZED (the latter
 * on mints with the NUT-03 PR #463 extension: SatsAndSports/nuts 1d528eb,
 * see rerandomize.ts), with V1 and V2 keysets. Channel
 * parameters and their TLV `channel_id`, the ECDH/HKDF channel secret,
 * deterministic amount selection and the two-stage fee rules, deterministic
 * nonces and blinding factors, the funding 2-of-2 SIG_ALL secret with its
 * stage-1 blinded keys, the commitment outputs with per-proof NUT-28 (P2BK)
 * keys, output ordering, SIG_ALL signing and verification, closing with
 * blinded secret keys, the stage-2 sweep, Alice's refund after expiry,
 * NUT-07/NUT-09 recovery, and Charlie's offline verification with the
 * replay-protection state he must retain (returned as data for the caller to
 * persist; this module persists nothing itself).
 *
 * Known weakness of ordinary mode (docs/CHANNELS.md): Alice can block
 * Charlie's close by having the mint sign one commitment output in advance.
 * SpilmanReceiver can only detect it there (`policy.outputCheck`,
 * checkCommitment). Rerandomized mode fixes it: the close is a
 * `rerandomize: true` swap, the mint signs `B + t(R)G` for a fresh R, and
 * both parties recover via the R that NUT-07 reports. Senders pick it by
 * default when the keyset's mint advertises it (`KeysetInfo.rerandomize`);
 * receivers accept it only then, and can require it
 * (`policy.requireRerandomized`).
 *
 * NOT implemented:
 *  - V3 keysets (the draft only sketches them).
 *  - Transport and price negotiation (out of the draft's scope). The message
 *    shapes here (ChannelOpen, PaymentUpdate, CloseNotice) are this module's
 *    own: the draft names their contents, not their encoding.
 *
 * Roles: `SpilmanSender` (Alice), `SpilmanReceiver` (Charlie), and the
 * shared deterministic `SpilmanChannel`.
 */
export * from './params.ts';
export * from './rerandomize.ts';
export * from './amounts.ts';
export * from './derive.ts';
export * from './channel.ts';
export * from './settle.ts';
export * from './sender.ts';
export * from './receiver.ts';
