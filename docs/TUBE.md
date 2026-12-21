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

## Sites: curation, sponsorship and commission

The network is open, but a site does not have to be. Anyone can run a site: a branded copy of the app, its own relay, and a policy file (`out/tube/sites/<id>/policy.json`, re-read every two seconds). The demo runs three sites over the same creators, relays and mirrors:

| | Commons (:8090) | GameHub (:8091) | Calm Corner (:8092) |
|---|---|---|---|
| **Reads** | the general relays | its own relay | its own relay |
| **Topics** | any | only `#gaming #speedrun #retro #procgen`; never `#politics` | any |
| **Creators** | anyone | anyone | invite-only (Kit Fox) |
| **Per-video decisions** | none | waives its commission on one video | declines one invited video |
| **Who pays** | the viewer | **GameHub**, after a short ad | the viewer |
| **Commission asked** | 5% | 10% | none |

### Accepting and rejecting announcements

A creator announces a video to every relay they choose, including each site's relay. The site's relay judges each announcement against the site's policy and answers in the protocol's own accept/refuse message, with a reason the creator sees immediately:

```
"Should game characters get a vote?" -> ws://127.0.0.1:7011: REFUSED (blocked: GameHub does not carry #politics)
"Drifting across a Sierpiński fractal" -> ws://127.0.0.1:7012: REFUSED (blocked: Calm Corner is invite-only and this creator is not on its list)
```

The rules are checked in this order:

1. **Creator:** a block list, or invite-only with an allow list.
2. **Per-video overrides:** reject this video, or accept it despite the topic rules.
3. **Topics:** tags the site never carries, then tags it requires (any one of).

The relay applies the policy again when it serves events, so changing the policy also changes what the site already holds. The browser applies the same function as well, which is how Commons curates the general relays it reads. Each site's "About this site" page publishes its rules and a log of every announcement it accepted or refused.

**The rejection only removes the video from that site.** Pete's #politics video is refused by GameHub but carried by Commons, from the same signed announcement and the same mirrors. That is the difference from platform moderation: a site decides what *it* shows, not whether a video exists.

### The site paying instead of the viewer

On GameHub every video is free to watch. The flow:

1. When the viewer presses play, the page shows an ad for 3 seconds before anything is bought.
2. For each segment, the viewer's browser asks the site server (`POST /api/sponsor`). The site pays the creator's key server from its own wallet and hands the key back.
3. The browser checks that key exactly as it checks one it bought, against the decrypted segment's hash in the creator's signed manifest. A site therefore cannot slip the viewer a different video.

The site's limits:
- a per-viewing cap (40 sat);
- a daily budget (2,000 sat);
- an exclusion list.

If the site stops paying (budget used up, policy changed), the viewer is told and their own wallet takes over.

### Commission for the site that sent the viewer

Both sides decide, per video, and the creator's side is enforced by the creator's own key server:

- **The creator** sets referral terms on each video when publishing (`--commission 10`, optionally `--commission-sites gamehub`). The terms go in the signed announcement, so they are public, and next to the keys, so the key server enforces them.
- **The site** sets the percentage it asks for, and can waive it per video (`commission.waive`).
- **The effective rate** is the lower of the two, or zero if:
  - the creator allows none,
  - the creator lists other sites only,
  - or the site waives it.

How the money moves:

1. With each payment, the viewer's browser (or the site, when it sponsors) tells the key server which site referred it (`X-PPK-Referrer`, `X-PPK-Commission`).
2. The key server credits that site in millisats and reports the credit back in a response header. It never credits more than the creator's maximum, or a site the creator didn't list.
3. Sites collect periodically. The site proves it is the site with a signed request from its Nostr key, and names a key to lock the payout to. The key server sends ecash locked to that key and pays the swap fees itself, so the site receives the full amount and nobody who intercepts the payout can spend it.

The demo, checked in a browser by `scripts/sites-smoke.ts` (24 checks, all passing):

| Video | Where | Creator allows | Site asks | Result |
|---|---|---|---|---|
| Speedrunning… (Pete) | GameHub | up to 10% | 10% | 10%: 1.2 sat credited for one viewing, 1 sat paid out, 0.2 sat still owed |
| Should game characters get a vote? (Pete) | Commons | up to 10% | 5% | 5%: 0.3 sat credited |
| Procedural dungeons (Pete) | GameHub | none | 10% | 0, because the creator allows none |
| A tour of retro colour palettes (Pete) | GameHub | up to 15% | 10%, waived for this video | 0, because the site waives it |
| Drifting across a Sierpiński fractal (Ada) | Commons | up to 5%, GameHub only | 5% | 0, because the creator only allows other sites |

### What this adds to the limitations

1. **A sponsoring site could buy each key once and reuse it for every viewer.** Every viewer would then watch while the creator is paid only once. The creator cannot tell a site that pays per viewing from one that caches. This is the "keys can be shared" limitation again, now at the scale of a site. Possible answers:
   - creators charge sites a separate, higher price;
   - creators accept sponsorship only from sites they trust;
   - viewers report how many views they made (which costs privacy).
2. **Self-referral.** If a creator allows commission for any site, a viewer can name their own key as the referrer and get a rebate. Creators who don't want that list the sites they allow.
3. **Commission is credited by the creator's key server, not escrowed.** The creator, or a cheating key server, can simply not pay what is owed. A site can see the running total (`GET /referrals/<site pubkey>`) and stop sending viewers. A trustless split would need the payment itself divided at the mint, which Cashu doesn't do in one step.

   With payment channels, the creator's income is only cash once a channel closes. When a site claims, the key server closes idle channels to raise it; otherwise the commission stays owed until the next close.
4. **Sub-sat amounts accumulate.** A 10% cut of a 2-sat segment is 0.2 sat, so payouts happen in whole sats once enough has built up.
5. **~~Fees double the cost of per-segment sponsorship.~~ Fixed in Phase 7.** Per-key tokens cost GameHub about 24 sat to pay Pete 12. GameHub now keeps a payment channel to each creator it sponsors and pays by signature: 12 sat out of the channel, with about 3 sat of fees per 200-sat channel ([CHANNELS.md](CHANNELS.md)).
6. **Abuse limits are basic.** Sponsorship is capped per IP address and video per hour, and by a daily budget. A real ad-supported site would need stronger defences against people farming free keys.
7. **Curation is only as honest as the site.** A site's relay can claim to apply one policy and apply another. The published rules and the submissions log make that visible, but they cannot prevent it.

## Limitations

### Of the pay-per-key model itself

1. **Paying doesn't stop sharing.** Once a viewer has bought the keys, they can publish them or the decrypted video. This is not DRM, and per-viewer watermarking would destroy the anonymity. The model relies on prices low enough that paying is easier than hunting for a copy, as with Bandcamp or Patreon.
2. **The key server is the creator's weak point.**
   - It must be online, or nobody can watch.
   - It is the one censorable piece: its domain or IP can be blocked.

   Possible fixes: run it as a Tor onion service, give the keys to several resellers, or move to threshold key release, where several independent parties hold shares of each key.
3. **Fees dominate at tiny prices, unless you use a channel.** In per-segment mode, the demo paid 5 sat to the creator and 14 sat in total, because the mint rounds its fee up to a whole sat on every swap. Prepaid batches bring this down to about 1.07× (FINDINGS §4). Payment channels (Network & wallet → Payment channel) cost about 3 units of fees per video, however long it is. With a millisatoshi mint they make prices like 10 msat per segment possible ([CHANNELS.md](CHANNELS.md)).

   For scale, at a bitcoin price of $100,000 one sat is a tenth of a US cent. That makes "microcents" about 100× smaller than anything sold here.
4. **The mint is trusted with the money.**
   - It cannot see what you buy, because ecash uses blind signatures.
   - It could run off with balances, or be shut down.

   Spread money over several mints, and let creators accept several.
5. **You pay before you get the key.** If a key server takes the money and sends a bad key, the viewer loses one segment's price and stops. The HTLC experiment (Phase 3) shows a fully trustless exchange is possible, but the demo doesn't use it.
6. **Prepaid batches lock money.** Keys you don't use stay locked to the creator for an hour before you can reclaim them. A channel returns the unspent part when you leave the video.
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
PPK_HEADED=1 npx tsx scripts/sites-smoke.ts  # the three sites: curation, sponsorship, commission
```

| Port | What |
|---|---|
| 7001, 7002 | Relay A (carries everyone), Relay B (refuses Rosa Quill) |
| 7101, 7102 | Mirror A (took Rosa's videos down: HTTP 451), Mirror B |
| 7201+ | One key server per creator |
| 7011, 7012 | GameHub's and Calm Corner's relays (they accept or refuse announcements) |
| 8090, 8091, 8092 | The sites: Commons, GameHub, Calm Corner |

The Network & wallet page lets you switch relays and mirrors off to see what each one contributes.
