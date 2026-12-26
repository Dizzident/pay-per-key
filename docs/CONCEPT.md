# Concept: pay for data, not with your identity

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


## The goal

Use the web as anonymously as you can shop in person with cash:

- **Verifiable but anonymous.** A seller can check what it needs to (you paid; if necessary, you are over 18) without learning who you are.
- **Pay for the data, not with attention.** You pay tiny amounts (fractions of a cent) for exactly the data you use, at the moment you use it. You aren't tracked so that advertising can pay for it.
- **The work runs on your machine.** Your machine fetches, decrypts and plays content. No central server runs your session.
- **No gatekeeper.** Creators publish directly and viewers pay creators directly. No platform can refuse to carry someone's work.

## The core idea being tested here

Encrypted content is public. Only the keys cost money.

```
 creator                         anyone (mirrors)                    viewer (does all the work)
 ───────                         ────────────────                    ───────────────────────────
 split video into segments  ──▶  host encrypted segments  ──────▶   fetch segment, check hash
 one AES key per segment         + signed manifest                   │
 sign manifest                   (BitTorrent / IPFS / HTTP)          ▼
                                                                     GET key ─▶ 402 + price
 key server  ◀──────────── anonymous ecash token (X-Cashu) ─────────  pay with ecash
 (tiny: holds keys,         ─────────────────────── 16-byte key ───▶  decrypt locally,
  sells them for ecash)                                               verify, play
```

- **Hosting is commodity and untrusted.** Anyone can mirror the encrypted files. Their integrity is checked against the creator-signed manifest, so a mirror can't tamper without the viewer noticing, and gets no money. Taking content down means taking down every copy.
- **The only online piece the creator needs is the key server.** It sells 16-byte keys. It never sees who is buying. The payment is a Cashu ecash token, and the mint that issued it can't link it to the viewer's top-up.
- **Small pieces make trust cheap.** Each segment is paid for separately, and the manifest includes a hash of each decrypted segment. If a creator sells a wrong key, the viewer notices and stops, having lost the price of one segment.
- **Standard formats.** The output is a normal HLS playlist with AES-128 per-segment keys. Payment is Cashu NUT-24, an HTTP 402 payment standard.

## What homomorphic encryption and SNARKs can and can't do here

- **Homomorphic encryption keeps the plaintext from whoever does the computing. It can't decide on its own to release a plaintext.** The idea of "lock a key, unlock it when the right data or proof appears, with no one holding a secret" is *witness encryption*. In general it is still impractical. Practical substitutes, each explored in this repository:
  1. **The creator's key server swaps the key for payment.** This is the baseline.
  2. **An atomic swap of key for payment through the mint** (Cashu NUT-14 hash-locks). See `src/experiments/htlc-fair-exchange.ts`.
  3. **A threshold committee releases the key** (Lit, TACo, Zama's threshold key management). Not built yet.
- **SNARKs fit in two places:**
  1. Proving eligibility, such as an age check, without revealing identity (Longfellow ZK over mdoc ID documents, or Self/zkPassport over passports).
  2. Zero-knowledge contingent payments: before paying, the buyer can verify that "the secret released by this payment decrypts segment *i*".

## Limits we accept

- **Anything a viewer can watch, a viewer can copy.** No cryptography prevents that. Low prices make paying easier than hunting for leaked keys.
- **The key server knows which segment was bought, but not by whom.** Oblivious HTTP hides the IP address as well: ppk·tube sends requests through a relay that sees the address but not the request (TUBE.md, "Network privacy").
- **Ecash mints are custodial.** A mint can't trace spending, but it could steal funds or shut down. Spread the risk with multiple mints and small balances.
- **Regulation.** From July 2027, EU anti-money-laundering rules restrict regulated providers from handling anonymous accounts and privacy coins. Self-custody wallet-to-wallet transfers fall outside those rules.
