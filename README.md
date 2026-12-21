# pay-per-key

A proof of concept for an ad-free, gatekeeper-free web, in which you **pay tiny amounts for the data you use, anonymously, and do the work on your own machine**.

Encrypted content is public and can be mirrored by anyone. Each segment's decryption key is sold for a few sats of [Cashu](https://cashu.space) ecash over **HTTP 402** ([NUT-24](https://cashubtc.github.io/nuts/24)). The viewer decrypts and verifies everything locally. The creator's only online component is a small key server, and it never learns who the viewer is.

Read [docs/CONCEPT.md](docs/CONCEPT.md) for the idea, [docs/FINDINGS.md](docs/FINDINGS.md) for what was measured, and [docs/plans/POC_PLAN.md](docs/plans/POC_PLAN.md) for status.

> **Research prototype.** Only test mints with a fake Lightning backend are used. Do not use it with real money.

## How it works

1. **Package** (creator): ffmpeg splits the video into HLS segments. Each segment gets its own random AES-128 key. The encrypted segments, a standard `index.m3u8` and an Ed25519-signed manifest go to `out/public/<id>` (shareable); the keys go to `out/private/<id>` (secret).
2. **Seed** (anyone): host `out/public` anywhere. The host is untrusted, and the viewer checks every byte against the signed manifest.
3. **Sell keys** (creator): `GET /content/<id>/key/<n>` answers `402` with a payment request. When retried with an ecash token in `X-Cashu`, it redeems the token at the mint and returns the 16-byte key.
4. **Watch** (viewer): for each segment, the viewer fetches the encrypted data, checks its hash, pays, gets the key, decrypts, and checks the plaintext hash. A wrong key costs the viewer one segment's price, then it stops.

## Quick start

Requires Node 22+, ffmpeg and Docker.

```bash
npm install
npm run mint:start                 # local Nutshell test mint (fake Lightning) on :3338
npm run package -- --generate 12   # or: --input my-video.mp4 --title "My video"
npm run keyserver &                # :8082
npm run seeder &                   # :8081
npm run wallet -- --wallet out/viewer.wallet.json --topup 50
npm run play -- --wallet out/viewer.wallet.json \
  --manifest http://127.0.0.1:8081/content/$(ls out/public | head -1)/manifest.json
ffplay out/watched.ts              # the decrypted result
```

Tests (the end-to-end suite needs the test mint running):

```bash
npm run check                      # typecheck + tests
npx tsx scripts/measure.ts http://127.0.0.1:3338   # cost and latency measurements
```

## Layout

| Path | What it is |
|---|---|
| `src/lib/packager.ts` | ffmpeg → per-segment AES-128 HLS + signed manifest |
| `src/lib/manifest.ts`, `canonical.ts` | Manifest format, Ed25519 signing over canonical JSON |
| `src/lib/keyserver.ts` | NUT-24 HTTP 402 key server |
| `src/lib/seeder.ts` | Untrusted static mirror |
| `src/lib/viewer-wallet.ts` | Minimal Cashu wallet (top up, pay, reclaim) |
| `src/lib/player.ts` | Viewer: verify, pay, decrypt, check, with a budget |
| `src/experiments/` | Explorations beyond the baseline |
| `test/` | Offline unit tests + end-to-end tests against a local mint |

## License

MIT
