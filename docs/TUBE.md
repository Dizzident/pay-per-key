# ppk·tube: a video site with no platform

`npm run tube:demo` runs a small but complete video network on one machine, and a YouTube-style site on top of it. This document covers how videos are published and found, what each part can and cannot do, and the limitations of the approach.

## What a platform does, and what replaces each part

A site like YouTube bundles five jobs into one company. Here each job is done by independent parts that anyone can run, so no single operator can remove a creator.

| Job | On a platform | Here | Who can stop it |
|---|---|---|---|
| **Identity** | An account the platform can suspend | A key pair the creator generates. Their name and bio are a signed profile (Nostr kind 0). | Nobody. Losing the key is the only way to lose the channel. |
| **Announcing** | Upload page, platform database | A signed video event (Nostr NIP-71, kind 34235) sent to many relays | Each relay can refuse it; the others still carry it. |
| **Storage and delivery** | Platform CDN | Encrypted segments, manifest and thumbnail on Blossom servers ("mirrors"), addressed by sha256 | Each mirror can refuse; any other mirror can serve the same bytes, and nobody can alter them undetected. |
| **Getting paid** | Ads, platform cut | Each 4-second key sold by the creator's own key server for Cashu ecash (HTTP 402) | The creator's key server is the one piece that must stay up (see the limitations). |
| **Finding things** | Recommendation algorithm | Newest-first, topics, text search on relays, subscriptions kept in the browser | Ranking happens on the viewer's machine. |

The site itself has no backend. It is static files that could be served from anywhere, or opened from disk.

## Publishing

```bash
npm run tube:publish -- --name "Your Name" --input my-video.mp4 \
  --title "My first video" --summary "What it is about" --tags music,live --price 1
```

1. **Identity.** On first use a creator gets a Nostr key, a manifest-signing key and a key for receiving prepaid ecash (`out/tube/creators/<name>/creator.json`). No sign-up is involved.
2. **Encrypt.** ffmpeg cuts the video into 4-second HLS segments, and each is encrypted with its own AES-128 key. The keys stay in the creator's private directory.
3. **Upload.** The encrypted segments, the signed manifest and an unencrypted preview frame are PUT to every mirror on the creator's list. Each upload is authorized by a short-lived signed event naming the blob's hash (Blossom BUD-02). Mirrors store bytes by hash, so the same blob has the same address everywhere.
4. **Announce.** The publisher sends three signed events to every relay:
   - the profile;
   - the list of mirrors (kind 10063);
   - the video event, which carries the title, summary, hashtags, duration, the price per segment, the creator's key server and accepted mint, and the manifest's sha256 with its mirror URLs.

   The relays' answers are printed. In the demo, Relay B answers `blocked: this relay does not carry this author` for Rosa Quill.
5. **Sell keys.** The creator's key server answers each key request with a 402 Payment Required and releases the key for ecash. The money goes to the creator, minus a small mint fee.

The video event pins the manifest by hash, and the manifest pins every segment by hash. One signature from the creator therefore covers every byte a viewer will download, whoever serves it.

## Finding videos

The viewer's browser is given a list of relays (the demo's `tube/config.json`; a real client would let people add their own). From those it builds every view:

| View | Query sent to each relay | Done in the browser |
|---|---|---|
| Home | Video events tagged `pay-per-key`, newest 200 | Merge, de-duplicate, verify signatures, sort by date |
| Topic | Same, with `#t` = topic | |
| Search | Same, with a NIP-50 `search` string | Filter again locally, because relays that don't support search return everything |
| Channel | Same, with `authors` = creator | Fetch profile and mirror list |
| Subscriptions | Same, with `authors` = the followed creators | The follow list never leaves the browser |
| Comments | Comment events (NIP-22) referencing the video's address | |

Every event is signature-checked and re-matched against the filter in the browser. A relay can therefore withhold events, but it cannot forge or alter them. The site shows which relays returned each video ("on 1 of 2 relays").

**Watching.** The browser fetches the manifest from any mirror and checks its hash against the video event, then checks the manifest's signature and that its prices match the listing. It then plays through hls.js. For each segment it:
1. fetches the encrypted bytes from the first mirror whose bytes match the hash (a mirror that refused is moved to the back of the list);
2. pays the creator's key server;
3. checks that the key decrypts the segment to the expected hash;
4. hands the key to hls.js.

### What the demo shows (checked in a browser by `scripts/tube-smoke.ts`)

- All 7 videos from 3 creators appear. Rosa Quill's 2 videos come from Relay A only, because Relay B refuses to carry her.
- Every thumbnail loads. Rosa's come from Mirror B after Mirror A answers `451 removed by this host`.
- Searching "fractal" and filtering by `#calm` find the right videos.
- **Rosa's 20-second video plays to the end:** 5 keys and 5 sat to Rosa, 14 sat in total with mint fees.
  - Every segment comes from Mirror B and is hash-checked.
  - After Mirror A's first refusal, the player stops asking it first.
- A comment is stored on both relays. Relay B carries comments *about* Rosa, just not Rosa's own events.
- The subscriptions feed shows only Rosa's videos.
- **Using only Relay B, Rosa disappears.** Censorship works against viewers who rely on a single relay, and fails against those who use several. The defence is simply asking more than one.

## Limitations

### Of the pay-per-key model itself

1. **Paying doesn't stop sharing.** Once a viewer has bought the keys, they can publish them or the decrypted video. This is not DRM, and per-viewer watermarking would destroy the anonymity. The model relies on prices low enough that paying is easier than hunting for a copy, as with Bandcamp or Patreon.
2. **The key server is the creator's weak point.**
   - It must be online, or nobody can watch.
   - It is the one censorable piece: its domain or IP can be blocked.

   Possible fixes: run it as a Tor onion service, give the keys to several resellers, or move to threshold key release, where several independent parties hold shares of each key.
3. **Fees dominate at tiny prices.** In per-segment mode, the demo paid 5 sat to the creator and 14 sat in total, because the mint rounds its fee up to a whole sat on every swap. Prepaid batches bring this down to about 1.07× (FINDINGS §4). Prices below 1 sat need a mint that works in millisatoshis.

   For scale, at a bitcoin price of $100,000 one sat is a tenth of a US cent. That makes "microcents" about 100× smaller than anything sold here.
4. **The mint is trusted with the money.**
   - It cannot see what you buy, because ecash uses blind signatures.
   - It could run off with balances, or be shut down.

   Spread money over several mints, and let creators accept several.
5. **You pay before you get the key.** If a key server takes the money and sends a bad key, the viewer loses one segment's price and stops. The HTLC experiment (Phase 3) shows a fully trustless exchange is possible, but the demo doesn't use it.
6. **Prepaid batches lock money.** Keys you don't use stay locked to the creator for an hour before you can reclaim them.
7. **Metadata still leaks.**
   - Key servers and mirrors see IP addresses, timing, and which segments were fetched. They learn what is watched, though not by whom.
   - Use Tor or Oblivious HTTP to hide the IP address.
   - The browser wallet lives in localStorage: clearing site data loses the money, and a cross-site-scripting bug could steal it.
8. **The media pipeline is basic.** One quality level, no adaptive bitrate, no live streaming, and 4-second price granularity.

### Of the discovery and hosting layer

1. **Nobody pays the mirrors.** Hosting is free in the demo. In reality, unpopular videos vanish once nobody pays for storage.
   - Blossom has paid uploads (BUD-07).
   - The same 402 mechanism could pay mirrors per byte, which would make hosting a business rather than a favour.
2. **Spam.** Open relays and pseudonymous comments invite it. Options:
   - proof of work on events (NIP-13);
   - charging a sat to comment, using the same ecash;
   - showing only comments from accounts your follows follow.
3. **Search and recommendations are weak.**
   - Search is per relay, and NIP-50 is optional.
   - There is no global index and no "trending", because nobody sees total views. Each creator's key server knows only its own sales.

   That is good for privacy and bad for discovery. The natural next step is curators: people who publish lists of videos (NIP-51) that viewers choose to follow, so that viewers pick their recommendation source instead of a company picking it.
4. **Moderation is distributed, not absent.**
   - Relays and mirrors choose what they carry; clients can apply mute lists and third-party labels (NIP-32).
   - Mirrors store ciphertext they cannot inspect. Their legal position is unclear, and some will refuse unknown encrypted blobs.
   - Truly illegal content is still reportable at the key server, which is the creator's own service.
5. **Identity is only a key.** Lose it and the channel is gone; leak it and someone can impersonate you. There is no account recovery. DNS-based names (NIP-05) help people check that a key belongs to who they think.
   - The demo uses two signing keys per creator (Nostr and Ed25519). A real version should use one.
6. **Titles, descriptions and thumbnails are public.** Only the media is paywalled. Free previews (a price of 0 for the first segment) would be easy to add.
7. **Comments are linkable to each other.** They are signed with one pseudonymous key per browser, which isn't linked to the wallet but does link all of that browser's comments together.
8. **The demo servers are minimal.** The relay and Blossom server here are about 150 lines each, enough for the demo. Real deployments would use existing ones (strfry, nostr-rs-relay, a production Blossom server); the site and publisher only speak the protocols.

   Other NIP-71 clients would see these videos but couldn't play them, because they don't understand the manifest.

## Running it

```bash
npm run mint:start              # test mint (fake Lightning) on :3338, if not already running
npm run tube:demo               # first run publishes the demo videos (about 30 s); --fresh starts over
# open http://127.0.0.1:8090/, click "Top up 100", pick a video, press play
PPK_HEADED=1 npx tsx scripts/tube-smoke.ts   # watch the scripted walk-through in a browser window
```

| Port | What |
|---|---|
| 7001, 7002 | Relay A (carries everyone), Relay B (refuses Rosa Quill) |
| 7101, 7102 | Mirror A (took Rosa's videos down: HTTP 451), Mirror B |
| 7201+ | One key server per creator |
| 8090 | The site (static files) |

The Network & wallet page lets you switch relays and mirrors off to see what each one contributes.
