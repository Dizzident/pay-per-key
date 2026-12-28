# ppk·tube: a video site with no platform

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


`npm run tube:demo` runs a small but complete video network on one machine, and a YouTube-style site on top of it. This document covers how videos are published and found, what each part can and cannot do, and the limitations of the approach.

## What a platform does, and what replaces each part

A site like YouTube bundles five jobs into one company. Here each job is done by independent parts that anyone can run, so no single operator can remove a creator.

| Job | On a platform | Here | Who can stop it |
|---|---|---|---|
| **Identity** | An account the platform can suspend | A key pair the creator generates. Their name and bio are a signed profile (Nostr kind 0). | Nobody. Losing the key loses the channel, unless the recovery key the creator committed in advance moves it to a new key (NIP-D8 draft). |
| **Announcing** | Upload page, platform database | A signed video event (Nostr NIP-71, kind 34235) sent to many relays | Each relay can refuse it; the others still carry it. |
| **Storage and delivery** | Platform CDN | Encrypted segments, manifest and thumbnail on Blossom servers ("mirrors"), addressed by sha256 | Each mirror can refuse; any other mirror can serve the same bytes, and nobody can alter them undetected. |
| **Getting paid** | Ads, platform cut | Each 4-second key sold by the creator's own key server for Cashu ecash (HTTP 402) | The creator's key server is the one piece that must stay up (see the limitations). |
| **Finding things** | Recommendation algorithm | Newest-first, topics, text search on relays, subscriptions kept in the browser | Ranking happens on the viewer's machine. |

A creator can also sell a chat beside a video, in tiers: [CHAT.md](CHAT.md).

The site itself has no backend. It is static files that could be served from anywhere, or opened from disk.

## Publishing

```bash
npm run tube:publish -- --name "Your Name" --input my-video.mp4 \
  --title "My first video" --summary "What it is about" --tags music,live --price 1
```

1. **Identity.** On first use a creator gets 12 words, from which come its Nostr key (NIP-06) and, derived from that, a manifest-signing key and a key for receiving prepaid ecash (`out/tube/creators/<name>/creator.json`). It also gets a cold recovery key, committed on the relays and written to `recovery.json` to be copied offline and deleted (see [Identity](#identity-one-secret-and-a-way-back)). No sign-up is involved.
2. **Encrypt.** ffmpeg cuts the video into 4-second HLS segments, and each is encrypted with its own AES-128 key. The keys stay in the creator's private directory.
3. **Upload.** The encrypted segments, the signed manifest, plain HLS playlists that name the segments by hash (see [Other apps](#other-apps-open-standards)) and an unencrypted preview frame are PUT to every mirror on the creator's list. Each upload is authorized by a short-lived signed event naming the blob's hash (Blossom BUD-02). Mirrors store bytes by hash, so the same blob has the same address everywhere.
4. **Announce.** The publisher sends three signed events to every relay:
   - the profile;
   - the list of mirrors (kind 10063);
   - the video event (NIP-71), which carries the title, summary, hashtags, duration, the price per segment, the creator's key server and accepted mint, the manifest's sha256 with its mirror URLs, and an HLS variant any NIP-71 client can open (`--no-hls` leaves it out).

   The relays' answers are printed. In the demo, Relay B answers `blocked: this relay does not carry this author` for Rosa Quill.
5. **Sell keys.** The creator's key server answers each key request with a 402 Payment Required and releases the key for ecash. The money goes to the creator, minus a small mint fee.

The video event pins the manifest by hash, and the manifest pins every segment by hash. One signature from the creator therefore covers every byte a viewer will download, whoever serves it.

## Finding videos

The viewer's browser is given a list of relays (the demo's `tube/config.json`; a real client would let people add their own). From those it builds every view:

| View | Query sent to each relay | Done in the browser |
|---|---|---|
| Home | Video events tagged `pay-per-key`, newest 200 | Merge, de-duplicate, verify signatures, sort by date |
| For you | The same for every viewer: every video, every curator list, every seeding offer (500 each), then the videos those lists name, their creators' key chains and profiles | Rank by the viewer's own signals ([Discovery without surveillance](#discovery-without-surveillance)) |
| Curators | The same as For you | Which lists the viewer follows stays here |
| Topic | Same as Home, with `#t` = topic | |
| Search | Nothing: the query runs on listings cached in the browser. A NIP-50 `search` only if the viewer asks | Rank title over tags over creator over description |
| Channel | Same as Home, with `authors` = creator | Fetch profile and mirror list |
| Subscriptions | Same as Home: every video | Keep the followed creators' (the follow list never leaves the browser) |
| Comments | Comment events (NIP-22) referencing the video's address, with NIP-13 proof of work against spam | Hide those without work, unless from people the viewer or the site trusts |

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

### A minimum to start

A creator can ask a minimum for starting a video or stream (`--min-buy 10`; none by default). It is signed, the page shows it before play, and it does not come back if the viewer stops early. How it is paid: [CHANNELS.md](CHANNELS.md#a-minimum-to-start).

The viewer decides what may be paid without a question: Network & wallet → "Start without asking up to", 10 sat unless changed. Up to that, and within the budget, pressing play pays it. Above either, nothing is asked of the key server for a key or a payment until the viewer presses a button that names the amount. That yes is for that viewing and that amount. If it is more than the budget, the budget of that viewing is raised to it. The setting stays on the device: what is sent is the same whatever it is (`test/min-buy.test.ts`). The pause before a yes can be seen, as any pause before play can.

A site that pays for its viewers pays a minimum by channel only and counts all of it against its two limits below. If it does not fit, the site declines, and the viewer is asked like anybody else.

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

## Identity: one secret, and a way back

GAPS D5. Before this, a creator was three random keys (Nostr, Ed25519 for
manifests, secp256k1 for ecash locks) and losing the Nostr key lost the
channel for good.

### One secret

A new creator gets **12 words** (BIP-39). The Nostr key comes from them by
NIP-06, and the other two keys are derived from the Nostr key with
HKDF-SHA256, one label per purpose (`src/tube/creator-keys.ts`):
- **The lock key** that prepaid ecash and payment channels are locked to.
  It cannot simply be the Nostr key. NIP-61 (nutzaps, merged) says ecash
  MUST NOT be locked to the main Nostr key, and this key lives on the
  always-online key server, which should not hold the identity. Derived, it
  is still one thing to back up, and a key server that leaks it gives away
  money, not the identity. It is normalised to an even-y point, so its
  `02…` form is the x-only key NIP-61 clients lock to, and it is announced
  in the creator's NIP-61 `kind:10019` with the mints the creator accepts.
- **The manifest key** (Ed25519). The manifest format predates the Nostr
  layer; the video event pins the manifest's hash in any case.

Creators made earlier keep their three keys; nothing about them changes.

### Recovery: what Nostr standardises

Checked in nostr-protocol/nips on 2026-12-21:
- **Nothing for key rotation or migration is merged.** There is no `41.md`.
- **Merged, and related:** NIP-05 (a DNS name pointing at a key; the domain's
  owner can point it at a new key, which moves trust to the domain, not to
  the creator); NIP-06 (keys from words); NIP-46 (a remote signer keeps the
  key off the device); NIP-49 (an encrypted key export); NIP-26 (delegation,
  marked unrecommended); NIP-61 (above).
- **Open drafts:** NIP-41 "simple account migration" (#829, 2023: a
  whitelisted key, OpenTimestamps, a 60-day wait); key revocation (#1056,
  2024); key migration and revocation (#1452, 2024); **NIP-D8 "Key Rotation"
  (#2114, 2025-11)**; a newer NIP-41 "Key migration" by the same author
  (#2137, 2025-11: a precommitted migration key, dedicated migration relays,
  social recovery of that key, and deliberately no link between old and new
  identity); NIP-A1 "simpler key migration" (#2139: the old key names the new
  one, and people judge it socially); post-quantum rotatable identities
  (#2566, December 2026, much larger in scope).

We follow **NIP-D8**. It defines exactly the scheme the brief asked for:
- the identity key names a single-purpose **migration key** in advance
  (`kind:260`), with a proof that whoever holds that key agreed (a Schnorr
  signature over the identity pubkey, deliberately not an event signature);
- if the identity key is lost or stolen, the migration key signs one
  `kind:261` naming the successor key (with the successor's proof) and an
  optional `as_of`, after which the old key's events are void;
- the identity pubkey stays the identifier, and events by the successor carry
  an `=` tag naming it.

Keeping the identity is what a video site needs: subscriptions, links, a
site's invitations and per-video decisions all name the creator's key.
#2137 is simpler but starts a new identity on purpose.

### How it works here

- **At creation** the publisher generates the recovery key (its own 12 words),
  signs the `kind:260`, and publishes it with the profile. The words go to
  `recovery.json`, not `creator.json`.
- **`npm run tube:rotate -- --name "…" [--recovery "<words>"] [--as-of <unix>]`**
  (`rotateCreator` in `src/tube/publish.ts`) does the rest:
  1. creates new words and keys, and signs the `kind:261` with the recovery key;
  2. signs a new `kind:260` with the new key, naming a fresh recovery key;
  3. re-announces the profile, the server list and every video the old key
     signed before `as_of`, under the new key with the `=` tag, plus a new
     `kind:10019` naming the new lock key.

  The new key is in `moving.json` before the first of these is sent. If the
  command is interrupted, run it again: it goes on with the same key (two
  different successors would make the chain contested). While no relay can be
  reached it begins nothing, as it could not see whether there was a move before.
  Of two runs at once, one begins nothing. `--as-of` is a past time in unix
  seconds (a date is refused); once a move has begun, that time is fixed.
  Every later publishing sends the `kind:261` again, for relays that were away.
  `--status` says what is unfinished and which key each relay follows, and
  `--announce` tells them again. `moving.json` is removed once the new key is in
  `creator.json` on disk. If the relays know of a move that `creator.json` does
  not (an older copy was put back), the command refuses to make a second one.

  Paid backups go on under the new key: their piece keys stay as they are, and
  the record of each video is sealed for the new key and sent again. Restart
  `tube:backup -- --watch` afterwards.

  Release-agent terms name the old lock key, so they are not re-announced:
  entrust the keys again. Close the key server's channels first; they are
  locked to the old lock key.
- **The app** (`src/web/tube/resilience.ts`, `IdentityBook` in
  `src/tube/identity.ts`):
  - resolves the chains of the creators it shows (two relay round trips when
    nobody has rotated, cached for a minute);
  - queries every key of a subscribed creator's chain;
  - drops a retired key's events after `as_of`;
  - prefers the successor's announcement of a video, so an old link opens the
    successor's version;
  - gathers comments under every address of the video;
  - says on the watch page when a creator has moved.
- **Site relays** carry `kind:260/261` from anyone (they are small and check
  themselves). They judge a successor's events as the identity's, if the
  chain stored on that relay confirms it. An invite-only site therefore keeps
  carrying a creator who moved, and a stranger cannot claim the identity.

### The trade-offs

1. **Ordering without timestamps.** NIP-D8 says the first `kind:260` (and the
   first `kind:261`) wins, and leaves "first" to OpenTimestamps attestations
   (NIP-03). We have none: getting them means sending event hashes to public
   calendar servers, which this private proof of concept does not do. A
   thief with the identity key can sign a second `kind:260`, backdated, naming
   their own migration key, and nobody can tell which came first. So:
   - two different migration keys for one key, or two successors from one
     migration key, make the chain **contested**. The old key is still
     retired at the earliest migration, but no successor is followed. A
     thief can freeze the identity, but cannot take it over;
   - a client that saw the genuine `kind:260` first **pins** it (trust on
     first use, kept in the browser) and keeps following the owner. It is not
     fooled either if the thief has the original deleted from relays.
2. **Commit early.** A creator with no committed recovery key can be taken
   over by whoever steals the key: the thief commits their own. This is the
   draft's own stated trade-off. New creators commit at creation; creators
   from before have no recovery key.
3. **A stolen recovery key** can move the identity away. If the owner also
   still holds the main key, it can contest; it cannot undo the move. Keep
   the recovery words offline; they are needed only once.
4. **Backdating.** `as_of` voids the old key's events by their `created_at`,
   which a thief can forge. A thief can still publish events that claim to
   predate `as_of`. Re-announcing every video under the successor limits
   this: for the same video, the successor's version wins. Timestamps would
   close it.
5. **One secret means one theft takes both.** Whoever steals the words or the
   Nostr key can also derive the lock key, so locked proofs and channels still
   open at the time are at risk until the creator rotates and the key server
   switches keys. With an independent lock key (the old scheme), a stolen
   Nostr key exposed no money; but there were three secrets to keep, and the
   key server held one of them anyway.
6. **Clients without NIP-D8** see the successor as a new creator. It has the
   same name (its profile is re-announced), an `=` tag, and the old key's
   videos stay valid until `as_of`.
7. **Signers.** Deriving the lock key needs the raw Nostr secret. A creator who
   keeps the key in a NIP-46 signer would need the signer to derive it, or
   would keep an independent lock key and announce it in `kind:10019`, which
   NIP-61 allows.

## Spam and fake demand

Anything anyone can post free gets spammed: comments (kind 1111) and the anonymous "wanted" notes that bring paid seeders in (kind 20065, [SEEDING.md](SEEDING.md)). Both now carry **NIP-13 proof of work**: the event id must start with a number of zero bits, found by trying nonces, and a `["nonce", n, target]` tag commits to the target.

### Who checks what

| Where | What | Code |
|---|---|---|
| Relays | A minimum per kind (`minPow`): below it, or with a committed target below it, or with an id that doesn't meet its own target, the event is refused with NIP-01's `pow:` prefix. Checked on publish only, so raising a minimum doesn't hide what is already stored. Advertised in NIP-11 as `limitation.min_pow_by_kind` (NIP-11's `min_pow_difficulty` is one number for all kinds). | `src/tube/relay.ts`, `src/lib/pow.ts` (`checkPow`) |
| The demo's open relays | Comments 20 bits, wanted notes 18. | `src/cli/tube-demo.ts`, `POW` in `src/tube/nostr.ts` |
| Sites | `spam.pow.comment` / `spam.pow.want` in the site's policy (read live). A site that sets `want` carries wanted notes on its relay; otherwise it refuses them as before. Exempt from work: pubkeys in `spam.trusted` (the site's follows), and a creator the site carries commenting on their own video. GameHub asks 20 bits, Calm Corner 21. | `src/tube/site.ts` (`sitePow`, `powExempt`), `src/tube/site-server.ts` |
| The app | Mines every comment and wanted note before publishing, at the app's default or what the enabled relays ask in NIP-11, whichever is more (capped at 24 bits, so a hostile relay can't make it mine for minutes). Shows comments with at least the site's comment minimum, or from people the viewer follows, the site trusts, the video's creator, or the viewer; the rest are hidden behind "Show them". | `src/web/tube/pow-client.ts`, `src/web/tube/pow-worker.ts` |
| Seeders | Count only wanted notes with at least 18 bits, and let only sales keep a copy ([SEEDING.md](SEEDING.md#fake-demand)). | `src/tube/demand.ts` |

**Mining in the browser** runs in up to four Web Workers (split by nonce: worker k of n tries k, k + n, …) built to `tube/pow-worker.js` beside `tube/app.js`. If workers can't start, it falls back to the main thread in ~12 ms slices. The comment box shows progress. The miner is nostr-tools' `minePow` loop with the SHA-256 state of the event up to the nonce computed once and cloned per try, so a try hashes only the nonce and what follows: 3.5× faster than `minePow` in Node. Its output is checked by nostr-tools' `getPow` and `verifyEvent` in the tests.

### Measurements: choosing the difficulty

`npx tsx scripts/pow-bench.ts --browser /usr/bin/brave` on an AMD Ryzen 7 9800X3D (16 threads; other work was running), Brave headless, against a static test page:

| where | event | hashes/s |
|---|---|---|
| Node, nostr-tools `minePow` | comment | 296,000 |
| Node, `src/lib/pow.ts`, 1 thread | comment | 1,044,000 |
| browser, 1 thread | comment | 1,137,000 |
| browser, 4 workers | comment | 3,595,000 |
| browser, 1 thread | wanted note | 1,571,000 |
| browser, 4 workers | wanted note | 4,111,000 |

At one browser thread (a comment):

| bits | one event | a million events, one thread |
|---|---|---|
| 16 | 58 ms | 16 h |
| 18 | 230 ms | 3 days |
| **20** | **0.92 s** | **11 days** |
| 21 | 1.8 s | 21 days |
| 22 | 3.7 s | 43 days |
| 24 | 14.8 s | 171 days |

The app's own client, mining 20 comments at 20 bits (the time per comment is random: the number of tries is geometric):

| how | median | 90th percentile | longest stall of the page while mining |
|---|---|---|---|
| 4 Web Workers | 0.43 s | 1.42 s | 6 ms |
| main thread, sliced (fallback) | 0.70 s | 2.68 s | 42 ms |

**Chosen:** 20 bits for comments (about a second of one browser thread; a phone, perhaps 3–5× slower, takes a few seconds), 18 for wanted notes (a quarter of a second, mined in the background while the video buffers, at most once every 10 seconds).

### What it costs a spammer, honestly

A million comments at 20 bits is about 10¹² hashes:

- in JavaScript, 11 thread-days: a few dollars of rented CPU;
- in native code with SHA extensions (perhaps 10⁷ tries a second per core; not measured), a few hours on one desktop;
- on a gaming GPU (SHA-256 at 10¹⁰ a second and more; not measured), a few minutes.

So proof of work **prices out bulk spam from scripts and botnets of browsers, not a determined attacker with GPUs.** It also costs honest people on slow phones the most. That is why the app hides comments by trust as well as by work, why sites can exempt people they follow, and why seeders trust their own sales over notes.

**Not built:**
- **Paid comments.** The standard that fits is NIP-61 nutzaps: a kind 9321 event carrying Cashu proofs P2PK-locked to a key the creator publishes (kind 10019), with the comment as content. A relay or client can check the proofs offline (DLEQ) and show paid comments first. It needs the creator to publish a nutzap key and a way to check the proofs are unspent.
- **Follows of follows** (a web of trust beyond the viewer's own subscriptions and the site's list).
- **Rate limits** per IP address on relays, and NIP-42 authentication.

### Tests

`test/antispam.test.ts`: the miner's output is standard NIP-13 (nostr-tools verifies it); `checkPow` refuses no nonce, no committed target, a lucky event committed to a low target, and an id short of its own target; a relay refuses below its minimum and accepts mined events, and advertises its minimums in NIP-11; a site's live policy, its trusted list and the creator exemption; the app's comment filter; the seeders' weighting.

## Discovery without surveillance

Platforms recommend by watching everyone. Here nothing is watched: recommendations, curators and search are worked out in the viewer's browser, from signals that never leave it, and relays are asked for the same things whoever is asking (GAPS D3).

### What is built

- **For you** (`#/foryou`): recommendations ranked in the browser (`src/tube/discovery.ts`, `recommend`). Signals, all local:
  - creators the viewer subscribes to;
  - curator lists they follow;
  - what this browser watched, if they keep a history (off by default; see below);
  - the tags of those three, with watched tags fading over 30 days.

  Popularity comes from public signals only: how many seeders currently sell a video (they pay to host it, so it is costly to fake), and how many curators list it (counting only lists with 18 bits of proof of work, since lists are free to post). Each card says why it is there. Videos watched here are left out. With no signals the page is popularity and freshness: the same for everyone.
- **Curators** (`#/lists`, `#/list/<address>`): anyone can publish a list of videos as a **NIP-51 video curation set (kind 30005)**, with `title`, `description`, `image` and one `a` tag per video address (NIP-51 lists `e` tags for kind 21 videos; ours are addressable kind 34235, so `a` is the fitting reference, and `e` tags are read too). Viewers follow lists; the app also lets a viewer publish their own list, signed by a key kept for lists only (not the comment key, so lists and comments aren't linked), with proof of work. `npm run tube:curate` does the same from the command line and claims commission. The demo publishes two curators' lists.
- **Search on the device** (`src/tube/search-index.ts`): titles, tags, descriptions and creator names are public (GAPS D6), so the browser keeps up to 600 listings and searches them. Every word must match a word or the start of one; `#word` matches tags only; accents are ignored. The index is filled by the same broad request as For you, never by the query. Relays (NIP-50) see a query only if the viewer presses "Also ask the relays" or turns on "Send searches to relays".
- **Curators can earn the commission** creators already allow sites (`X-PPK-Referrer`), when a paid viewing came through their list, if the viewer chooses to credit curators (off by default). A list may ask a percentage (`["commission", "5"]`, a pay-per-key tag); the creator's per-video terms cap it, and may name the only referrers allowed. With crediting off, or where the creator doesn't allow the curator, the site is credited as before.
- **No view counts or engagement tracking** are collected or sent, by default or otherwise.

### What each part tells whom

| Part | Who learns what | What they can't learn |
|---|---|---|
| For you, Curators, a list's page, filling the search index | Relays: that someone opened one of these pages, and when (and, with network privacy off, from which address). The requests are identical for every viewer (tested: `test/discovery.test.ts` compares the requests of viewers with different histories, subscriptions and lists; `scripts/discovery-privacy-check.ts` records the real app's WebSocket frames in a browser). | What the viewer watched, subscribes to, follows or likes. Key chains are resolved afresh and profiles fetched for every candidate creator, because "only the ones not cached yet" would show which ones were looked at. |
| Subscriptions page | Relays: the same request as the home page. | Whom the viewer follows (before, the page asked relays for the followed creators by pubkey). |
| Search | The words: nobody, by default. Results show no preview pictures until the viewer clicks "Show previews" (since 2026-12-25; before, they were fetched at once): the mirrors then see which ones (not from which address, through OHTTP), and could guess what was searched for. With relay search on, each relay sees the query (and, with network privacy off, the address it came from). | |
| Search with "Search the whole index" on (opt-in) | Nothing a search sends depends on its words: previews are fetched only if asked for. The download shows a search node that someone fetched this version of the index, and the OHTTP relay that this address downloaded that much from that node ([DISTRIBUTED_SEARCH.md](DISTRIBUTED_SEARCH.md#in-the-app-search-the-whole-index)). | The words, from anyone. |
| Following a list, the watch history, the choices | Nobody: browser storage only (`src/web/tube/local-state.ts`). The history is off until the viewer turns it on, holds at most 200 entries for at most 90 days, and is wiped by "Forget my history" or by turning it off. | |
| Crediting a curator (opt-in) | The creator's key server: with each key bought, which curator's list led to this video. It already knows the video and the viewer's address; it now also knows one curator they follow. | |
| Commission totals | The referrer (a site or a curator): what it is owed, per key server, updated once per **epoch** (an hour by default, `referralEpochSec`; 20 s in the demo). Before, `GET /referrals/<pubkey>` changed the moment a key was bought, so polling it timed each viewing to the second. | Which video, or when within the hour. A referrer with few viewings can still tell that someone watched one of its listed videos by that creator that hour. |

**What a relay can still infer:**
- that this address opens recommendations, lists or search, and when;
- from the watch page, which video was opened: it still asks relays for that video's event (if not already loaded), comments, seeding offers and release terms, as the key server and mirrors learn it from serving it (V1, D9). Prefetching on For you avoids the first of these; the rest is not changed here;
- from a Topic or Channel page, the topic or creator (the viewer asked for it by name).

**Limits.** At scale "every video" is not a request a client can make; the broad request then has to become something coarser that is still the same for many viewers (whole tags, time buckets, a curator's whole list), and a relay learns the coarse interest. Listings beyond the newest 500 (or 200 on Subscriptions) are not seen. Curator inclusions are only as honest as the proof of work makes them. Crediting curators is a choice between paying them and telling the creator's key server one more thing.

### Search the whole index (opt-in)

On-device search covers the listings this browser has loaded, 600 at most. In **Network & wallet → Search the whole index**, a viewer can download the index of everything the site's publisher covers, and search that on the device instead. It is off by default. Turning it on shows the size, the most it can cost, whose index it is and what it reveals; nothing is downloaded or paid until the viewer agrees, and an update fetches only what was added. The index is kept in IndexedDB until "Delete it", and searched in a Web Worker. At 10,000 videos: 23 MB, 8 sat on the test mint, about 3 s on one desktop, then 50 to 74 ms a search (medians). In the demo, Commons publishes an index and two search nodes serve it. How it works, who learns what, and what happens when something fails: [DISTRIBUTED_SEARCH.md, "In the app"](DISTRIBUTED_SEARCH.md#in-the-app-search-the-whole-index).

### Beyond the device: distributed, paid search (research)

On-device search covers what the device holds. [DISTRIBUTED_SEARCH.md](DISTRIBUTED_SEARCH.md) explores searching a whole catalogue through nodes paid to keep an index (`src/tube/dsearch/`): downloading the whole index (`full`, reveals nothing more, 197 MB at 100,000 videos), asking a node through an OHTTP relay (`query`, reveals the words to the node but not who asked), fetching only the shards a search needs (`bucket`, which turned out to reveal the words too, so it was dropped), and PIR. Only `full` is in the app, as the setting above; on-device search stays the default.

### Tests

- `test/discovery.test.ts`: NIP-51 list parsing (addresses only, `e` tags, `name` instead of `title`, newest version wins), curator commission rules, a site's relay storing only lists that name its videos; ranking (no signals: the same page for everyone; subscriptions, followed lists and watched tags; watched videos left out; fading history; seeders lift a video; lists without work don't count); the local index (every word, prefixes, tag-only, accents, creator names, ranking by field, persistence, bounded size, coverage); history off by default, nothing written while off, forgetting; and the request check: three viewers with different signals send identical requests, none naming a watched video, including the second round when the broad request is capped.
- `test/fullsearch.test.ts`, `test/fullsearch-page.test.ts`, `test/fullsearch-publisher.test.ts`, `scripts/fullsearch-smoke.ts`: the downloaded index (DISTRIBUTED_SEARCH.md).
- `test/sites.test.ts`: commission is invisible during the epoch it was earned in and visible from the next.
- `scripts/discovery-privacy-check.ts` (a static copy of the app and its own relay, not the demo; `npm run build:web` first): the real For you page sends byte-identical requests for a viewer with a history, a subscription and a followed list and for a new viewer, no frame names the watched video or the followed list, the two pages differ, the watched video isn't recommended again; local search finds results and sends no query; with relay search on, the relay gets the NIP-50 query.

## Network privacy: Oblivious HTTP

Payments are anonymous, but until this change every key server, mirror, seeder and the mint saw the viewer's IP address and the timing of each request, so each learned what an address watched (GAPS V1, D9). Now the app sends those requests through an **Oblivious HTTP relay** ([RFC 9458](https://www.rfc-editor.org/rfc/rfc9458.html)):

```
viewer ──(encrypted to the gateway)──▶ relay ──▶ gateway ──▶ key server / mirror / seeder / mint / Nostr relay
         sees: nothing new               sees: your address,     sees: the request,
                                         which gateway, sizes,   never your address
                                         timing; not the request
```

- Each request is encapsulated with HPKE ([RFC 9180](https://www.rfc-editor.org/rfc/rfc9180.html)) to the target's gateway, as Binary HTTP ([RFC 9292](https://www.rfc-editor.org/rfc/rfc9292.html)), and the answer comes back encrypted to the viewer. The relay passes bytes and nothing else: no client headers, no address, no `Forwarded`.
- **Key servers, Blossom mirrors, seeders and release agents serve their own gateway** at `/.well-known/ohttp-gateway` (on by default; `ohttp: false` turns it off). The gateway forwards to the server itself over loopback, so the server's handlers see a request from 127.0.0.1 with the viewer's request headers and no address.
- **The mint gets a standalone gateway**, because Nutshell has none. It must be run by the mint's operator: whoever runs a gateway reads the requests.
- **Nostr relays get a gateway beside them** (since 2026-12-23), run by each relay's operator: relays speak only WebSocket, so the gateway runs each read or post on a WebSocket of its own ([below](#nostr-relays-through-ohttp)).
- **The relay must be a different party from every gateway.** A relay that is also a gateway, or colludes with one, sees the address and the request together, and the privacy is void. In the demo the relay is its own process on :7501, standing for an independent operator; the mint's gateway is on :7502.
- **A relay cannot use one request twice** (round 5 of the review, 2026-12-24). A relay that forwarded a request twice could pass on the second answer: the server's own, honest refusal of a token it had just taken. The client then blamed an honest server, which marked that one session (a search node counted as caught after one lookup). Two changes:
  - Each gateway remembers the requests it took in the last 15 to 30 minutes, by hash and in memory, and answers a repeat with 409, outside the encryption (RFC 9458 §6.5). The client takes that as no answer. After a gateway restart an older request could be replayed, but nobody is waiting for its answer by then.
  - The client no longer sends a request that carries a token again after a 400, which a relay can invent. It asks again which keys the gateway serves, and the next request uses one of those, so a retired key costs one take-back. The 400 itself is not remembered: a relay could else make one session name another key than everyone's (`test/review-dec5-fixes-keys.test.ts`).
  - Tests: `test/review-dec5-search.test.ts` and the last group of `test/ohttp-keys.test.ts`; each failed before. A relay can still drop answers, which looks like a lost connection.
- **Payments stay unlinkable**: fresh ecash per key (the default `online` mode), so nothing in the requests ties two viewings together.

Standard parts only: [ohttp-ts](https://github.com/thibmeu/ohttp-ts) 1.0.0 (RFC 9458, checked against the RFC's and ohttp-js's test vectors, with chunked OHTTP if it is ever needed) over panva's [hpke](https://github.com/panva/hpke) 1.1.10 (RFC 9180 on WebCrypto, no dependencies), with the suite of RFC 9458's examples: X25519, HKDF-SHA256, AES-128-GCM. Neither has install scripts. Code: `src/lib/ohttp.ts` (client, and `installOhttp`), `src/lib/ohttp-gateway.ts`, `src/lib/ohttp-relay.ts`, `src/web/network-privacy.ts`.

### In the app

`setupNetworkPrivacy` wraps the page's `fetch` once, before anything else is fetched. From then on every request to another origin goes through the relay: the key session, the channel payer, cashu-ts (the mint) and the release-agent client use it without knowing. The site's own origin, the relay and the wallet's origin go direct. The Nostr relays are read and written through the relay as well ([below](#nostr-relays-through-ohttp)). The wallet page (the vault) does the same for its mint requests.

**Network & wallet → Network privacy** has three settings:
- **Required** (the default): a server whose gateway key is not pinned in a signed record (below) is not contacted at all.
- **Preferred**: such a server is reached through the relay with the key the relay hands out (unauthenticated: a dishonest relay could read those requests), or directly if it has no gateway; the table says which.
- **Off**: everything direct.

The browser smokes that intercept segment or key-server URLs (`abr-smoke`, `release-smoke`, `seed-smoke`) switch it off, since the relay hides those URLs from the browser's network log too.

**Search nodes** ("Search the whole index") are reached through the relay in both Required and Preferred, only with the key their own signed offer pins, and never when the relay and the node are known to be one operator's or are on one host; otherwise not at all.

**Gateway keys are pinned in records the viewer already verifies.** RFC 9458 §3 requires the key configuration to be "authenticated and have integrity protection", and leaves how to the application. A key fetched through the relay is neither: a relay that hands out a key of its own can decrypt each request, re-encrypt it to the real gateway and pass the answer back, and so sees the address and the request together, without anyone noticing. `test/ohttp-keys.test.ts` runs that relay; against the code before pinning, it read the ecash token of every key purchase, through `installOhttp` (the browser's path) and `OhttpClient` (Node's) alike.

| Server | Its gateway keys are pinned in | Signed by |
|---|---|---|
| Key server | the video event (NIP-71, kind 34235), beside the `ppk-keyserver` tag that names it | the creator |
| The creator's mirrors | the video event (for the servers in its `imeta` URLs) and the server list (kind 10063) | the creator |
| Release agents | the release terms (kind 30068) that name them | the creator |
| Paid seeder, storage host | its offer (kind 30065, kind 10066) | the seeder |
| The site's mirrors, the mint's gateway | `config.json` (`ohttp.keys`), read by the site from each gateway directly every 10 minutes | the site (it serves the app, so it is trusted already) |

- **Format:** one tag per key, `["ohttp", <origin>, <key configuration, RFC 9458 §3.1 encoding, base64url>, <expiry, unix seconds>]`: 41 bytes of key, so the key itself rather than a hash, and the viewer never fetches it. A record may pin only the servers it names, and only at their own gateway (`/.well-known/ohttp-gateway`), so it cannot send a server's requests elsewhere. At most 3 keys per server (`MAX_KEYS`).
- **Why the video event, not the manifest:** the manifest is fixed (the event pins its hash), so a new gateway key would mean a new manifest and new hashes for every video. The video event is the record that names the key server, signed by the same key, and it is editable (addressable). A per-creator record would be cheaper to rotate (one event, not one per video) but would separate the key from the statement that names the server.
- **Rotation:** each gateway key is valid 90 days. A gateway makes its successor 30 days before the newest key ends, or at once with `rotateGatewayKey` (`src/cli/ohttp-gateway.ts --rotate`), which keeps the old keys at most 7 more days. It serves every current key, with each one's expiry in an `OHTTP-Key-Expires` header (ours, not standard). `refreshOhttpPins` re-signs a creator's video events, server list and release terms when the keys they pin are out of date; the demo runs it at every start and once a day, which also upgrades records published before keys were pinned; without the demo, run `npm run tube:pins -- --root <dir>` once a day. The client uses the pinned key that expires last, tries the next pinned one if the gateway answers 400, never takes a key from the relay in place of a pinned one, and ignores expired pins.
- **Disagreeing signers:** the site's pins come first, then those of the creator whose video is being watched (its list of retained seeders pins theirs too); otherwise only keys every signer that pins the server agrees on. A signer can therefore never add a key for a server someone else pins, only take that server out of use for viewers who read its record and have no pin that takes precedence.
- **A server with no pinned key, in Required mode, is not contacted at all**, not even to ask for its key. That is the most private safe choice: going direct shows the address, and using the relay's key trusts the relay with the request; either would undo what Required promises. In practice every server the app uses is pinned by one of the records above; a seeder whose offer carries no pins is skipped, and the player tries the next source.

**Key consistency** (RFC 9540 §7.1: clients "SHOULD employ some technique to mitigate key targeting attacks"). A gateway that gave each viewer a key of their own could recognise them by it.
- **What pinning in public signed events gives.** Everyone who reads the same event uses the same key, and the client always picks the same one of them. To give one viewer a key of their own, the signer has to sign a separate version of its event and have only that viewer receive it, which only a Nostr relay can do (it sees the address), and the signed versions are evidence against it. That is consistency among the readers of each version, not global consistency.
- **The check against the relay's shared cache.** Alongside the first request to each gateway, the client asks the relay for the gateway's keys (`GET /keys`, which the relay fetches once and serves to every client) and checks that a pinned key is among them and that there are at most 3. If not, the gateway is not used again that session, and the network page says why. This is the "shared proxy with key confirmation" of draft-ietf-privacypass-key-consistency (§4.2.2), with the relay as the mirror, which draft-ietf-privacypass-consistency-mirror (§5.2) recommends for OHTTP. A key served to one viewer only would have to be served to the relay's cache too, where everyone sees it, and the limit of 3 stops a gateway from spreading its users over many keys. The relay cannot use the check to read anything: at worst it reports a false mismatch, which is a denial of service it could cause anyway.
- **The first request to a gateway waits for the check** (`check: 'first'`, the default since 2026-12-22, privacy first): a key served to one viewer alone is refused before anything is sent with it. A key that cannot be checked, because the relay cannot get the gateway's list, is asked about once more and then not used either (since 2026-12-25). It costs a round trip on the first frame (52–54 ms at 50 ms latency, PERFORMANCE.md), which gives back most of what pinning saved. `check: 'background'` sends the first request at once and catches a targeted key one round trip after first use. A relay that lies about the gateway's keys makes the check fail, so nothing is sent: it denies service, which any relay can do, and reads nothing.
- **What is standard:** the key encoding (RFC 9458 §3.1), the gateway's key resource (RFC 9540: `/.well-known/ohttp-gateway`, `application/ohttp-keys`), and the consistency check's method. The key-consistency drafts expired (draft-ietf-privacypass-key-consistency-01 in January 2024, draft-ietf-privacypass-consistency-mirror-00 in August 2024) and nothing has replaced them; no standard says how to authenticate a gateway's key, so the `ohttp` tag and the expiry header are ours.

**Segments go through the relay too.** A 4.4 MB segment is one buffered OHTTP message (limit 16 MiB). Chunked OHTTP would let the first bytes through sooner, but the player checks each segment's hash before using any of it, so there is nothing to gain.

### Nostr relays through OHTTP

Until 2026-12-23 the app read the Nostr relays over WebSocket, so every relay saw the viewer's address with every read: the listings, then, on a video's page, its comments, its release terms and its seed offers, all on one connection. That was the largest link left (DISTRIBUTED_SEARCH.md, "What stays open"). Now those reads, and the app's posts, go through the same OHTTP relay to a **gateway beside each Nostr relay**:

```
viewer ──OHTTP──▶ relay ──▶ Nostr gateway ──WebSocket──▶ Nostr relay
                  sees: your address,   sees: the filters,      sees: the filters,
                  padded sizes, timing  not your address        the gateway's address
```

- **The gateway translates** (`src/tube/nostr-gateway.ts`). It takes a REQ (filters) inside an OHTTP request, runs it on a fresh WebSocket of its own with a subscription id of its own, with a limit of what one answer can hold, collects events until the relay's end of stored events, and returns them in one answer, a fixed time after the request came (below). An EVENT is held, then run the same way (below). A GET with `Accept: application/nostr+json` returns the relay's NIP-11 document (the app reads proof-of-work asks from it, once a page, with the page's first requests: below). Inner requests name the relay by its URL with an http scheme (`ws://relay:7001` is `http://relay:7001/`); the gateway serves only the relays it was started for (403 otherwise) and nothing but REQ, EVENT and NIP-11.
- **One size each way** (since 2026-12-24; review-dec findings 3 and 8). Every request to a Nostr gateway is exactly 8 KiB of Binary HTTP (8247 bytes encapsulated): a read, the NIP-11 fetch and a post alike, so the OHTTP relay cannot pick out the one request that posts a comment, and then read that comment, with the viewer's lasting comment key, off the relay. 8 KiB fits a full comment: **up to 2000 characters (the comment form's limit) in any script**, at most 6000 bytes of UTF-8, with the event's tags, signature and proof-of-work nonce; the form checks before mining (`postTooLarge`), and text that escapes to more (control characters, 6 bytes each) is refused there. The gateway serves the size with its keys (`OHTTP-Request-Size`), the site pins it with them, the client pads every request to it and sends none that would not fit, and the gateway refuses any other size, so a client with stale pins fails instead of leaking. Larger filters are **packed** first (lists of ids and keys as base64url, 43 characters a key where written out it takes 67: about 180 authors a request in place of 118), then split over several requests, by the filters alone. A page's profile lookup asks for at most 176 authors, its newest comments' first (`pageAuthors`), so it is always one request, whether 5 people commented or 130 (review-dec2 finding 16: before, past about 118 it took two, which told a busy video's page from a quiet one). Every answer to a read is exactly 64 KiB (65568 bytes encapsulated), however many events matched, and every answer to a poll exactly 8 KiB (8224), as is the NIP-11 document, which fits: before, a video with 40 comments answered 65568 bytes and one with a single comment 8224, which narrowed down the video. What does not fit is left out, newest kept, and the answer says `more`; a next page starts exactly after the last event of the one before (`until` its second, and `after` that event in the gateway's order, since 2026-12-24), so paging gets past any number of events of one second, whose times their signers choose (before, `until` alone repeated the same page); the app asks for older comments only when the viewer presses "Older comments" (reading on by itself would show the count again, in requests). The home listing, the live listing and storage offers, which are the same for everyone, are read on a page at a time (up to 8); a channel's, a topic's or a search's listing is not.
- **One time each way** (since 2026-12-24; review-dec4 finding 3). Every answer leaves the gateway **250 ms after its request came** (`NOSTR_ANSWER_MS`; `--answer-ms` for a gateway far from its relay), whatever it holds: the answer is made first (the relay asked, its events fitted into the answer), then held to that time, and only its bytes go after, as a search node's answers are (`answerMs`). A relay slower than that is answered with what it sent in time, and the answer says `more` if it sent any; never later. Before, the gateway ran the page's filters as given and trimmed afterwards, and a seed-offer subscription has no limit, so every read and poll of a video flooded with offers pulled the relay's whole cap (500) and answered about 7 ms later than a quiet video's: the OHTTP relay, which sees when a request passes and when its answer comes back, told them apart in 25 of 25 interleaved pairs, reads and polls alike, so a flood still named a video's viewers, by timing where review-dec3 had removed the count (a comment read with limit 200 told a video's comment count the same way). And the relay is now asked for **at most what one answer can hold**: 195 events a filter (`ANSWER_CAP`: a read's 64 KiB over the smallest event), or the filter's own limit if lower, so how long it takes no longer grows with what matches. Where that limit cuts, the second it cut in is asked for whole, and a page from a cursor asks for the cursor's second whole and what is before it: a next page starts after an event of that second by id, which a relay cannot do, so the gateway must have all of the second or a next page skips what a limit left out (found when a test's 300 offers, most of them of one second, did not all come). The cost, measured (`scripts/nostr-cost.ts`, three relays, a busy video, the gateway beside its relays): a video page's comments and their authors' names are ready in 684 ms instead of 232 at 0033b4e, where answers came as the relay was done, and every read of its load is answered by 617 ms instead of 231: about 0.45 s more before a video's comments and names show, and about two answers (0.5 s) more before it plays (its creator's profile, then its key release). Since the follow-up below, its seed offers are ready about 0.29 s later again (613 ms against 327), as they are checked only once the first round's second read is answered. (Corrected 2026-12-24: the figures first given here, 99 and 122 ms "with `ANSWER_MS=1`", timed empty answers, as a gateway held to 1 ms gives its relay no time to answer.)
- **Posts are held** (since 2026-12-24; review-dec finding 4). The app's posts are public and some name a video (a wanted note, posted automatically when the free mirrors are busy) or carry the viewer's lasting comment key. Before, a note appeared on the relay a few milliseconds after the OHTTP relay passed the request that brought it, so the OHTTP relay, reading the relay like anyone, named the poster's address for 10 of 10 notes in a crowd of 6. Now each post carries a hold, chosen on the device at random (uniform, one to eight poll intervals: 15 s to 2 min) from the CSPRNG; the gateway checks the event, answers at once ("held 47 s, then sent to the relay") and sends it to the relay when the hold is up, on a connection of its own. Every device with a video's page open asks once a poll interval, in requests of one size, so any of them could have sent a note that appears. And a post goes **on its relay's next poll slot**, which then asks nothing else (an id no event has), so to the OHTTP relay that slot is a poll like any other (one request size, the poll's answer size, on the schedule), and to the gateway the poster's key is never beside what a page reads (until review-dec3 a post also rode on reads, so a comment signed with the viewer's lasting key could go in the same request as the next page's seed-offer filter, tying that key to the next video watched). Every page polls, so posting never adds a request of its own (before review-dec2, with no subscription running, as on a stream's page or the discover page, it went alone, at once, and the OHTTP relay named the poster for 3 of 4 comments on a stream page). With three relays a post reaches each on its turn, up to 45 s: the page says it is waiting for its next request to each relay, and that leaving first means it is not sent, and the browser asks before the tab closes meanwhile. A post still waiting when the tab closes is not sent: alone, as the page goes, it would name its poster (nor is one made as the page closes, while its relay's route is still being looked up: until 2026-12-24 that one went alone, found when the tests were run under CPU load). **Nor is one still waiting when the viewer moves to another page** (review-dec4 finding 2): until then it waited for the next page's poll, which starts with that page's reads, so the gateway saw that page's reads (naming its video), then the post exactly one interval later in the slot of one of its polls, and tied the poster's lasting key to the video the viewer moved on to, naming the open page of 3 of 3 commenters in a crowd of 6 (1 in 216 by chance). Now the post is answered "not sent", and the page keeps the draft with its own page and offers it again only there (a comment on its video's page, a curator's list on the lists page; never from another page, where sending it would tie the two), saying it was not sent; a wanted note is dropped (the next visit's demand says it again). The app no longer reads a video's comments again after posting (a read just as the comment appears would point at it): it shows the new comment itself. Wanted notes go at most one per poll. A delay on the device alone would not do: the note would still appear moments after the request carrying it, whenever that is sent (measured below). The cost: a comment reaches the relay up to 2 minutes 15 s later; held posts live in the gateway's memory (a restart loses them); and a relay that refuses a post after the hold is not reported back, except for proof of work: the gateway reads its relay's ask (NIP-11, kept 10 minutes) and refuses at once, in the relay's own words (`pow: …`), a post short of it, so the page says it was not sent and keeps the draft (review-dec4 finding 10).
- **The gateway is not trusted.** The client checks every event's id and signature, and that it matches a filter asked (`src/tube/nostr-ohttp.ts`), so a gateway can withhold events, as any relay can, but cannot forge, alter or inject them (tested with a gateway that tries all three).
- **Who runs it: the Nostr relay's operator**, beside its relay, as key servers and mirrors run their own gateways. It reads the filters, which the relay reads anyway, so that operator learns nothing new; `connectTo` lets it reach its relay over loopback. For a relay that runs none, a separate party the site vouches for may run one (as for the mint). Never:
  - the OHTTP relay's operator, which would see the address and the filters together, as the Nostr relay did before (the rule for every OHTTP route);
  - a search node the viewer uses, which would see what is searched and then what is watched (the "node + Nostr relay" join of DISTRIBUTED_SEARCH.md, in one party);
  - the site, for relays it does not run: it has the viewer's address from the page load and could join it to the reads by timing.
  The site picks both the OHTTP relay and the gateways, and must keep them apart, as for the mint's gateway. The client cannot see who runs what.
- **Keys** are pinned in the site's `config.json`, like the mint's gateway's: the site reads each of its relays' gateways (its own relay's, and those configured in `ohttp.gateways`) every 10 minutes. The same rules as every other server apply: **Required** (the default) does not contact a relay whose gateway key is not pinned, not even over WebSocket, and the network page says why; **Preferred** uses the key the OHTTP relay hands out (unauthenticated), padded to the one request size every Nostr gateway asks, a constant (`OhttpClient.requestSize`: a key handed out says nothing of it), or a WebSocket only if the relay has no gateway at all (it then sees the address, and the page says so); **Off** reads every relay over WebSocket, as before.
- **The page's poll replaces live subscriptions** (`NOSTR_POLL_MS`, 15 s; since 2026-12-24 on every page, review-dec2). From a page's start until the next page, the pool asks **one relay every 15 s, the relays in turn** (round-robin, from the first at each page), whatever the page: the open subscriptions' filters (a video page's seed offers: the only live subscription the app holds), or, with none open, nothing (an id no event has). The pool checks an event's signature once (it keeps the last 5000 it checked, by id) and checks a page's events while the next page is asked for, so a first round is quick on a phone. So a stream's page, the discover page or the home page poll just as a video's page does, and every post rides on a poll (below). Each poll has a time fixed from the rhythm's start: start + slot × 15 s. A timer that fires late moves none of the polls after it (as `setInterval`'s drift would), a device too busy to make a slot skips it rather than catching up in a burst, and none goes early. The rhythm starts again at the page's start, at each read and at a subscription's start (from when the relays' gateway keys are checked, once a session, which is when those requests go out), moments the page's requests show anyway, so nothing of one page's rhythm carries into the next; it carries nothing of the viewer's (no `since`). At a new page the last page's poll stops at once, and nothing of what its slots were doing carries on: its posts still waiting (above), which of its slots read on (review-dec4 finding 9: kept, it made the next page's slots read in the other order, which showed the page before had been a busy video's), its NIP-11 retries. A subscription starts with a **first round**: every relay, **exactly two reads** (`FIRST_ROUND_READS`), the second sent as the first is answered, a read of nothing when the first held everything (review-dec3 finding 1: until then the first round took as many pages as the video had offers, up to 8, so anyone could flood a video with free offers and tell its viewers by their extra reads). What two reads cannot hold (about 210 offers) is read on that relay's later poll slots, a page every other slot, so a flood of fresh offers only delays an honest seeder's (review-dec2 finding 10). Polls then need bring only what is new, the newest that fit **an 8 KiB answer**; where more is new than that holds, the next slots read on from a cursor down to the newest second the last whole scan covered (review-dec3 finding 9: until then a dozen newer offers, refreshes or a flood, hid a new seeder's). Every slot is one request of the same size whatever it asks. The gateway sees the cursors, so it can tell a slot that reads on follows one of its own answers (as it could tell a first round's pages apart): it links a page's requests while that page reads on, never to an address. A seeder that starts selling a busy video is seen within 15 s per relay asked in turn, 45 s with three (copying the video takes longer); before OHTTP, its offer arrived at once.
- **Writes go the same way**: comments, wanted notes and curator lists posted from the app reach the relay from the gateway, held. Creators' tools (`tube-publish`, `tube-live`, `tube-curate`, seeders, the backup agent) still publish over WebSocket, so the relays see their addresses; they could use the same path, but their records are signed by a key that names them anyway.
- **What a request names depends on the page, not on this device's memory.** Profiles were asked only for authors not yet cached, and creators' key chains only for keys not resolved in the last minute, so a gateway could tie a page to earlier ones by who was left out. Both now ask for everyone on the page, in a fixed order, every time (until review-dec2 finding 15 they were skipped when all had been asked within the minute, so whether a page asked at all told the gateway this device had been on a page with that creator lately); answers are one size anyway, so it costs a request, not bytes.
- **The relays' NIP-11 documents are read once a page**, with its first requests, and kept (`OhttpClient` keeps a relay's NIP-11 answer as the page last read it): a post's proof-of-work ask (`pow-client.ts`) is answered from it. Before, the first post of a session read it right before posting, a request off the poll's rhythm that announced the post (review-dec2 finding 3). If the page's read fails, that relay's next poll slot reads it again, in place of a poll, **once** (review-dec4 finding 8: until then every slot of that relay read it again, so a relay that serves no NIP-11 document, which is optional, was never polled again on that page). A proof-of-work ask meanwhile has the last document read well (an earlier page's), or, with none this session, waits for that read (up to its 2 s) rather than asking on its own (review-dec3); one that gets nothing mines what the site's relay asks (the site's policy, `sitePow`) or the app's own default, whichever is more, and is not kept, so the next post asks again. (Review-dec4 finding 10: the 2 s ran out while the ask waited up to 15 s a relay for the next slot, so a comment was mined at 20 bits against a relay that asks 22 and refused after its hold, unseen; now the last good ask answers at once, and a relay's gateway refuses a post short of its ask at once, where the page sees it.) (A NIP-11 document over 8 KiB would come in the read's answer size in that slot.)
- **Code**: `src/tube/nostr-ohttp.ts` (the client: `ObliviousRelayPool`, a `RelayPool` whose reads go through gateways), `src/tube/nostr-gateway.ts` and `src/cli/nostr-gateway.ts` (the gateway), `src/web/tube/nostr-reads.ts` (the app's pool, by the network privacy setting). In the demo each relay has one: Relay A's on :7511, Relay B's on :7512, the GameHub and Calm Corner relays' on :7513 and :7514.

**Written first.** `test/nostr-ohttp.test.ts` reads as the app does from a viewer at 127.0.0.5. Against main, where the app built a plain `RelayPool`, it failed: "the Nostr relay saw the viewer's address on 1 of 1 connections" (one connection carried the listing, the comments and the offers). Now the relay sees only the gateway's connections (127.0.0.1), the gateway only the OHTTP relay's, and the OHTTP relay the viewer's address but no filter, event or tag.

**Linkability** (`test/nostr-linkability.test.ts`, with the observers of `test/linkability-model.ts`): a crowd of devices, then the device under test, each from its own address, opens the home page and watches two videos (comments, release terms, seed offers polled), and fetches a thumbnail through the OHTTP relay in each, as the app does today.

| Observer (or pool) | Over WebSocket (main) | Through OHTTP |
|---|---|---|
| Nostr relay | links home, A and B (the address, one connection) | nothing |
| Nostr gateway; relay and gateway together | (no gateway) | nothing |
| OHTTP relay, alone or with the others | links home, A and B (the address on its thumbnail, key and segment requests) | the same, nothing more |

Every view links nothing it did not link over WebSocket (the gateway counted as the relay, whose filters it reads), so this is the **default** wherever OHTTP is on. Timing, checked in the same test: each poll comes at the same fixed interval for every device, from the start of its own page, and a page's polls of its filters stop before the next page opens, so no rhythm carries from one page to the next; each request carries one read's filters; and what the gateway sees asked, and the sizes the OHTTP relay sees, are the same for every device doing the same thing.

**Review-dec (2026-12-24).** An adversarial review found the three problems fixed above; its tests (`test/review-dec-nostr.test.ts`) failed first: request sizes `{"read: …":[1079], …, "NIP-11 before a post":[1079], "post: wanted note":[1079], "post: a short comment":[1143]}`; answers of 65568 bytes for a video with 40 comments against 8224 with one; and "the OHTTP relay named the poster's address for 10 of 10 public wanted notes (crowd of 6 polling, ~16 crowd requests/s)". They pass now. **The review's scenario against what is achievable**: its guess, the last request before a note appeared, fixes the poster, so even with nothing learned from timing it names "me" as often as my poll phase leaves me the most recent before a random moment: 1 in 7 on average, but anywhere from a few percent to about a half in one run, as the seven devices' phases fall. Its bound, at most 5 of 10 notes named, therefore failed by chance in about 2.6% of runs (computed over random phases), whatever the fix. So the timing test changed in two ways. It waits for the held notes (it slept 200 ms, which assumed a note appears at once). And it is judged against a control: p0, the share of the time from the first note to the last during which the last request to arrive was mine, is what the same guess scores at a moment when nothing was posted; if timing tells nothing, each of the notes, now 40, is named with p0, independently, and the test fails when the hits are less likely than 1 in 1000 under Binomial(40, p0). That fails by chance in about 0.06% of runs, and catches notes named at once (about 9 in 10) in over 99.8%, even when p0 is high (both computed over random phases). Five runs here: 5 passed (named 5, 3, 8, 2, 3 of 40 where p0 expected 3.6, 4.2, 7.3, 2.3, 4.9). Against 7fc4873 (no hold), three runs: all failed (34 to 36 of 40 named, p below 1e-14). The same comparison with the window guess too (`scripts/post-timing.ts`, crowd of 6 and me, 300 ms polls, 60 notes per run, two runs, at random moments sampled):

| | last request before the note | most requests in the hold window |
|---|---|---|
| post delayed on the device only (rides a poll, no hold) | named me for 60/60 and 60/60 notes (2 and 6/60 at random moments) | 30/60 and 60/60 (4 and 5/60) |
| held at the gateway (as shipped) | 1/60 and 0/60 (3 and 2/60 at random moments) | 10/60 and 6/60 (9 and 6/60) |

Held, a note's timing tells the OHTTP relay nothing about who posted it: each guess does no better at the notes than at random moments (where it names me as often as my poll phase allows, 1 in 7 on average). What timing cannot hide: who was active at all. A note appears up to 2 minutes after it was sent, so the candidates are the devices with a video's page open in that window; a lasting comment key that posts again and again lets an observer intersect those sets over weeks, if the poster's address stays the same and the crowd changes. (Posts sent with no subscription running added a request of their own, which narrowed the window's candidates to the devices that sent one; since review-dec2 every page polls and no post does.) The gateway sees a post with the poll it rode on: a comment names its video anyway, and the poll's phase ties the post to that page's polls, which the gateway could already group by phase.

**Review-dec2 (2026-12-24).** A second review of those fixes found six more; its tests (`test/review-dec2-nostr.test.ts`) all failed first:

| Finding | Failed first with | Fix |
|---|---|---|
| 2: on a page with no subscription (a stream's comments, a curation list), a post was a request of its own | "named the poster's address for 4 of 4 comments on a stream page"; lone requests {crowd 0 each, me: 4} | the page's poll, on every page; posts ride on it or on a read |
| 3: the first post's NIP-11 read (proof of work) came off the poll's rhythm | requests off each address's own poll rhythm {crowd 0 each, me: 1} | NIP-11 read with each page's first requests, and kept |
| 6: Preferred read a relay with a gateway but no pinned key over WebSocket (a regression) | "the Nostr relay saw the viewer's address (1 connection)" | the OHTTP relay's key, padded to the constant request size |
| 10: a flood of free seed offers hid honest ones (polls kept the newest, never paged) | "the poll brought 107 of 161 offers, all from the flood"; as rewritten (judged on the requests, not on time): "in 20 s the poll brought 1 of 3 honest offers and 107 of 163 in all" | a subscription's first round reads on, up to 8 pages, each from exactly after the last (a flood backdated to an honest offer's second cannot stall it) |
| 15: whether a page asked for identities or profiles depended on the last minute | "page B: 0 requests from a device that resolved its creator on page A within the minute, 1 from one that did not" | always ask |
| 16: past about 118 authors the profile lookup took two requests | "1 request for a page with 5 commenters, 2 for one with 130" | packed lists; at most 176 authors a page |

Two smaller ones: a post still waiting when the page's last subscription stopped was sent alone as the page went (now it waits for the next page's requests, or is not sent if the tab closes); and a curation list too long for one request failed after mining as "not sent" (now caught before mining, as comments are). And the cost: an open video page took about 47 MB/h down with three relays, heavy for phones. Polls now take turns over the relays and get an 8 KiB answer; a subscription's first round, a full read, brings what is there, so polls need only bring what is new. The same request rate and sizes for every device. Measured below: 3.95 MB/h on any page left open, against 53.2 MB/h on a video's page before. The price: every page polls (before, only a video's), a post waits for its relay's turn (up to 45 s with three relays before the hold starts), and a seeder's new offer is seen within 15 s per relay. All the tests above (`nostr-ohttp`, `nostr-linkability`, `review-dec-nostr` and the timing control) still pass.

**Review-dec3 (2026-12-24).** A third review found that two of the round-2 changes leaked, and one fell short; its tests (`test/review-dec3-nostr.test.ts`) all failed first:

| Finding | Failed with | Fix |
|---|---|---|
| 1 (medium): the first round's pages counted the video's offers, so a flood of free offers named the video's viewers | "quiet video 2 (info,read), flooded video 3 (info,read,read)" | exactly two first-round reads per relay (a read of nothing when there is no more); the rest on later poll slots |
| 2 (medium): a post waiting at navigation rode on the next page's reads, beside its seed-offer filter | "the request that carried the comment (signed with the viewer's lasting key …) also asked for page b" | a post goes only on a poll slot, beside nothing; waiting posts are kept across pages for the next poll |
| 9 (low): polls kept the dozen newest offers and never paged, so newer offers hid a new seeder | "after 6 polls the honest new offer never came (13 newer offers did)" | slots read on from a cursor down to the newest second the last whole scan covered |

And a plausible one: a page whose NIP-11 read failed sent an off-grid NIP-11 with its first post; now its relay's next slot reads it again and the ask waits for that. The review's test 2 waited for the post with polls 10 minutes apart; since a post now goes only on a poll, it polls every 1.5 s there (page b's reads still come first). The cost of the first round: loading a video's page now takes 15 requests, 124 kB up and 811 kB down (one more read per relay: 3 requests, about 25 kB up and 190 kB down more), against about 1.55 MB more for eight reads every time; an open page still costs 3.95 MB/h. Found while fixing finding 9: stopping a scan at the first offer already seen missed a new one when a poll fell while newer ones were still arriving; scans now go down to a second, not to a seen event.

**Review-dec4 (2026-12-24).** A fourth review found two of the round-3 fixes incomplete and three smaller problems; its tests (`test/review-dec4-nostr-posts.test.ts`, `test/review-dec4-nostr-reads.test.ts`) failed first, 7 of 8, on 0033b4e:

| Finding | Failed with | Fix |
|---|---|---|
| 2 (medium): a post kept across newPage went on the next page's poll slot 1, in place of a poll, so the gateway tied the poster's lasting key to the video the viewer moved on to (wanted notes and curation lists likewise) | "went on page b's schedule: slot 1 of the anchor page b's polls use (…) 0.3 ms after page b's last read"; "the gateway named the open page of 3 of 3 commenters (chance alone: 1 in 216)" | at newPage a post still waiting is not sent, and says so (`notSent`); the page keeps the draft with its own page and offers it again only there; a wanted note is dropped |
| 3 (medium): the gateway ran a page's filters as given (a seed-offer subscription has no limit) and trimmed after, so a flooded video's every read and poll took the relay's whole cap and answered later | "came later in 25 of 25 interleaved pairs (median 9.7 ms against 3.0 ms …; the gateway took 500 events from the relay per flooded request, 1 per quiet one)", for polls too | every answer at a fixed time from arrival (250 ms), made before; the relay asked for at most what one answer holds, and the second a limit cut in whole |
| 8 (low): a relay whose NIP-11 could not be read was never polled again on that page | "in 8 poll slots the new offer never came: the slots asked info,info,info,info,info,info,info,info" | NIP-11 read again once a page (`INFO_RETRIES`), then polled without |
| 9 (low): which slots read on carried into the next page | "A (after reading on through g) poll,deep,poll,deep,…; B (fresh) deep,poll,deep,poll,…" | cleared at newPage, with the last page's poll and NIP-11 retries |
| 10 (low): relayPow's 2 s ran out while the ask waited for the next slot (up to relays × 15 s): a comment was mined at 20 bits against a relay that asks 22, and refused after its hold, unseen | "powFor gave 20 bits after 2.0 s … against the relay's 22" | the ask has the last NIP-11 document read well (an earlier page's); with none, the site's configured work; and the gateway refuses at once a post short of its relay's ask, so the page says it was not sent and keeps the draft |

And the plausible one: a comment posted just before the tab closes was lost while the page said "Sending…"; now the page says what it waits for, the browser asks before the tab closes meanwhile, and a post not sent keeps its draft (`src/web/tube/post-status.ts`). The review's tests changed with the fix: its first two now assert that a post still waiting at newPage is not sent and never reaches the gateway (on failure, the review's analysis of where it went is the message); its timing test asserts that the OHTTP relay waited at least the answer time for every answer, and fails its sign test only when 23 or more of 25 pairs are slower (1 run in 100,000 by chance; at 20 of 25, as it was, about 1 run in 250); its sizes test compares the requests a page's start sends together (the NIP-11 read and the first read) as a set, as which the OHTTP relay passes first is the client's scheduling (their order by answer time was finding 3's leak, which the timing test covers). On 0033b4e, the reworked files, `test/review-dec3-nostr.test.ts`'s updated post test and the new gateway test below fail 8 of 12; with the fixes, after: the flooded video's answer came later in 13 and 14 of 25 pairs (medians 252.7 against 252.3 ms), the gateway took 195 events a flooded request instead of 500.

Checked across all of it, as the review asked (request counts, sizes, slot timing, answer timing, cursors: a video, a poster or a page, across pages or devices). Request sizes are one each way; a page's request count is fixed by what it reads, not what matched, with one exception found and fixed: a video with no comments sent no profile lookup after its comments (three requests fewer on a three-relay page than a video with some), so it now sends a read of nothing in its place. Every answer's time is fixed; a page's next request after an answer goes as it comes, before its events are checked, in a first round's paging (and, since the follow-up below, nothing is checked while it is sent); a poll slot belongs to its page, and nothing of a page's slots carries into the next. The gateway sees cursors, as before: it can tell a slot that reads on follows its own answer, within a page. Found and fixed after (2026-12-24): **the comments' authors' profile lookup went after the comments were checked** (signatures, about 1 ms each on a desktop, several on a phone), so the time from the comments' answer to that lookup grew with how many comments there were: at the OHTTP relay, a median 1.7 ms from the answer to the next request for a video with none (its read of NOTHING), 29.8 ms with 25 comments and 110 ms with 100, the larger later in 25 of 25 interleaved triples (`test/review-dec4-nostr-profiles.test.ts` on be15427). Now the lookup is sent as soon as the comments' answers are in, from the authors in them before any is checked, and nothing is checked until it has been answered (`onAuthors` in the pool's `query`; `src/web/tube/comment-reads.ts`): 1.8, 1.7 and 1.8 ms, the larger later in 14 and 12 of 25. Checking first protected nothing, as a relay can as well send validly signed comments from fresh keys, so checked authors are no better a list. It is still one request of at most 176 authors (`pageAuthors`), packed, and a video with no comments sends its read of NOTHING at that same point. The check still decides what is shown: only comments that check, and only their authors' names (a forged comment's author is looked up, but gets no name). And the gateway's own work for one request (a flood's events, before its hold) shares its event loop with others', a side channel far weaker than finding 3's.

**Review-dec4 follow-up: nothing is checked while a request is due (2026-12-24).** Sending the next page "before its events are checked" was not enough: the request was then encrypted and sent while the page before it was checked, and checking a flood takes a while, so the request left later the more there was to check. The same held wherever a check ran beside a request already due. `test/review-dec4-nostr-checks.test.ts` failed first on 8e9c947:

| Where | Failed with (8e9c947) | Fix | After |
|---|---|---|---|
| a first round's second read, sent as the first one's answer comes | "a median 29.6 ms after the first one's answer for the flooded video, 2.1 ms for the quiet one; later for the flooded one in 25 of 25 interleaved pairs" (66.3 against 3.4 ms in a first probe) | a read's pages are all asked for first (each as the one before is answered, from the answer as it came), then checked: a first round once its last read is answered, a `query` once its last page is | 1.5 against 1.6 ms, 12 of 25 |
| another read's request beside a check: a video page's comments' lookup while its seed offers' first answer is checked | "a median 341.8 ms after the comments' read beside a flood of offers, 254.6 ms beside one offer", 24 of 25 (the order of the two answers raced; the test now sends the comments read just after the offers' first read) | the pool checks in slices (`CHECK_SLICE_MS`, 5 ms), each only while none of its reads is on its way (from its route's lookup until its answer is read: an answer brings the next page or a lookup) and nothing is being encrypted or decrypted (`OhttpClient.idle`) | 252.9 against 252.7 ms, 13 of 25 |
| poll slots: a slot whose last read was still being checked was skipped (the slot was held until the check ended), and a slot due during a check waited for it | on a slow device (each check 6 ms), slots never read on as checks starved the in-process gateway; at 400 ms polls under load, test 2 of the reads file skipped slots in 3 runs of 10 | a slot is free once its answer is in: where the next slots read (the read-on cursor, the frontier) is set from the answer as it came, then it is checked; and no slice starts within `CHECK_GUARD_MS` (25 ms) of a poll due, nor while a poll or NIP-11 read is being started | every slot sent, on time (0 or 1 ms late), none with a check while it was due |
| NIP-11 | (the page's NIP-11 read goes with its first reads, while the last page's may still be checked) | counted as being started until it is with the fetch; encryption and decryption by `idle` | |

Where the next slots read is now set from the answer before its check: a relay can as well send validly signed events of any time from fresh keys, so a checked answer is no better a guide. The cost, measured (`scripts/nostr-cost.ts`, three relays, a video with 30 seeders' offers): **its seed offers are ready by 613 to 618 ms instead of 327 to 329 ms** (checked once the first round's second read is answered, about 0.29 s later), its comments and their authors' names by 654 to 663 ms either way; the requests and bytes are the same (15, 124 kB up, 811 kB down). Checking is also slower where requests come close together (5 ms slices, a pause between). Left: a page's JSON is parsed as it comes, before the request it brings, and parsing grows with its size (92 µs for a full 64 KiB answer, under 1 µs for one event, on a desktop): the first round's test once showed the flooded video's second read later in 17 of 25 pairs (1.3 against 1.2 ms), 12 of 25 in another run. Removing it would take the gateway putting `more` and the cursor ahead of the events, so the next request is made without parsing them. Nor does the pool hold back other work on the page: a check can delay another server's request (a key release, a mint's) that is not the pool's, and the app's own rendering is not timed.

**Cost** (`scripts/bench-nostr-ohttp.ts`, emulated latency, median of 20): with 50 ms between the viewer and what it talks to, a video's comments came in 67 ms over an open WebSocket and 93 ms through OHTTP with the gateway beside the relay and near the OHTTP relay, 118 ms with 25 ms between the OHTTP relay and the gateway. A page's first read: 120 ms (a new WebSocket) against 145 and 168 ms (the gateway key's consistency check first; the app starts it at load). A comment: 52 ms against 58 and 80 ms. Checking signatures costs the same on both paths (about 1 ms per event in Node). Seed offers arrive up to 15 s later than a live subscription would bring them. Since one size each way (2026-12-24), every Nostr request is 8 KiB up and every read's answer 64 KiB down, each poll's 8 KiB. What a page left open costs, measured (`scripts/nostr-cost.ts`: three relays, a video with 30 seeders' offers and 60 comments, scaled to the 15 s interval): **3.95 MB/h** (1.98 up, 1.97 down) on every page, a video's or not, against **53.2 MB/h** on a video's page (5.9 up, 47.2 down, one 64 KiB answer per relay every 15 s) and nothing on other pages at 33bb30a, the review's "15.7 MB/h down per relay". Loading a video's page: 12 or 13 requests, about 100 kB up and 620 kB down (9, 74 and 590 kB before; the three NIP-11 reads are new); since review-dec3, 15 requests, 124 kB up and 811 kB down (two first-round reads per relay). Re-measured then, with 25 ms between the OHTTP relay and the gateway: a read 114 ms warm and 165 ms cold, a post 81 ms until the gateway's "held" (it reaches the relay after the hold), the same as before within noise. Re-run after review-dec2 (2026-12-24, median of 10, on a machine at load average 22): a read 111 ms warm and 319 ms cold (the cold figure is the load's: the key check's signatures), a post sent on its own 108 ms; on a page a post goes with the next poll or read instead. Since review-dec4 every answer takes the gateway's fixed answer time (250 ms) however quickly it is made: measured with `scripts/nostr-cost.ts`, a video page's comments and their authors' names are ready in 684 ms against 232 at 0033b4e (the same script run on that checkout), its whole load's reads answered by 617 ms against 231 (a page with no subscription: 615 and 524 ms against 97 and 95); the requests and bytes are unchanged (15 requests, 124 kB up, 811 kB down; a page with no subscription 9, 74 and 418 kB; 3.95 MB/h open). Sending the names' lookup before the comments are checked (the cross-check's follow-up) left the names' time about as it was (684 ms against 675 at be15427): the comments are checked once the lookup is answered instead of before it is sent.

### What each party still learns

| Party | Sees | Does not see |
|---|---|---|
| The viewer's network, ISP | The relay's address, and traffic volume | Which servers, what is watched |
| **Relay** | The viewer's address; which gateway each request goes to (with one gateway per key server, *which creator's key server*; for Nostr, which relay); each message's padded size (for Nostr, one size each way); timing, including a poll every 15 s on every page | Content ids, segment numbers, ecash tokens, keys, segment bytes, Nostr filters and events |
| **Key server** (via its gateway) | Content id, which keys, timing: one viewing's pattern (start, pauses, seeks, where it stopped) | The address; anything linking two viewings except timing |
| **Mirror, seeder** | Which blobs, timing; a seeder's channel links one viewer's purchases from it (D9); a seeder paid by token sees one unlinked token per segment | The address |
| **Mint** (via its gateway) | Each swap, and its timing next to the key server redeeming that token a moment later: "someone paid key server K, at these times"; with token-paid seeders turned on, the same for each seeder paid ("and seeder S"), whose public offers narrow the video (SEEDING.md, "Token-paid seeders") | The address; which video, unless a seeder paid by token holds only a few |
| **Nostr relay** (via its gateway) | The filters, as before: some are per video (seed offers `#d`, release terms, comments), and when; the gateway's address, on a fresh connection per read | The address; anything tying two reads together but their content and timing (before, one connection carried them all) |
| **Nostr gateway** | The same filters, and the OHTTP relay's address | The address |
| **The site** | The address (the viewer loaded it); for sponsored videos, which video (`/api/sponsor`) | — |

What is left:

1. **The relay can often tell which video from sizes.** Encrypted segments are public, so anyone can list every video's segment sizes. ohttp-ts pads every message with Padmé (at most 12% more, 1 KiB floor), which hides exact lengths but not a sequence. `scripts/size-fingerprint.ts` on the demo's 12 videos (66 segments, 30.7 MB):

   | padding | bandwidth | videos sharing a fingerprint (median, smallest), after 1 / 3 / all segments |
   |---|---|---|
   | none | 0% | 1, 1 / 1, 1 / 1, 1 |
   | Padmé, 1 KiB floor (now) | +1% | 1, 1 / 1, 1 / 1, 1 |
   | next power of two | +51% | 6, 1 / 3, 1 / 1, 1 |
   | multiple of 1 MiB | +163% | 11, 1 / 11, 1 / 2, 1 |
   | every segment as large as the video's largest | +44% | 2, 1 / 2, 1 / 1, 1 |
   | every segment the size of the largest anywhere (4.4 MB) | +833% | 12, 12 / 12, 12 / 2, 1 |

   A relay that bothers to compare can identify the video in every case, and cheap padding doesn't change that; even constant-size segments leave the length. The fix is not padding but keeping one relay from seeing a whole viewing (spreading requests over several relays) or constant-rate cover traffic. Neither is built. Without OHTTP, the mirror sees the same thing plus the address with no effort.
2. **The relay knows which key server, mirror and seeder an address uses.** A creator's key server names the creator. A second hop (a forwarding gateway that knows the target but not the address) would hide it; not built.
3. **Timing at the gateway.** The key server still sees one anonymous viewing's pattern. Buying keys in batches blurs it: measured with keys bought 3 at a time (`scripts/bench-ohttp.ts --paced --batch 3`), the key server saw two bursts (keys 1–3, then 4–5) instead of one key every 4 seconds; where a viewer stopped is then known to within 12 s instead of 4 s. The cost is up to 2 unwatched keys paid when a viewer stops early, and the first frame is unchanged. Not made the default: it costs viewers money, and it hides little while each request still carries the content id.
4. **The mint's view of timing.** In `online` mode each key is a swap at the viewer's mint, redeemed by the key server moments later; the mint can match the two by timing. It learns that some anonymous payer is buying from K, not who or what.
5. **Nostr relays see what is read, not who reads it** (since 2026-12-23, [above](#nostr-relays-through-ohttp)). What is left: the filters still say which video a page is about (its comments, offers, release terms), and when; with few viewers, the gateway can join one page to the next by timing (one page's polls stop as the next page's reads begin), as the key server can (3), where the connection used to join them for certain. A comment is signed by the viewer's pseudonymous key, which ties its comments together publicly, by design. Creators' tools still publish over WebSocket. The OHTTP relay now also sees the cadence of the Nostr requests (every page polls every 15 s), with the address it already had, but not their kind: reads and posts are one size each way, and a post goes with a poll or a read and appears on the relay up to 2 minutes later. What it can still tell: a poll from a read (an 8 KiB answer, not 64 KiB; it could tell them by timing anyway), and when a page began. (Thumbnails go through the relay too, fetched as blobs.)
6. **Key targeting is caught, not prevented, on first use.** The consistency check runs alongside the first request to each gateway (above), so a gateway that colludes with the viewer's Nostr relay to hand them a key of their own sees that first request under it. Pins also trust whoever signs them: a creator who pins a key it holds for its own key server reads its own key purchases, which it does anyway.
7. **Someone has to pay the relay.** It carries every byte of video: 14.8 MB for the 24-second Game of Life clip. At scale relays need paying, which the per-byte channels already used for seeders could do.

### Cost (`scripts/bench-ohttp.ts`; PERFORMANCE.md has the table)

At 50 ms latency per request, the first key comes 8–16 ms later than direct, and each later request 2–8 ms later. (Before gateway keys were pinned it was 59–74 ms: the key server's gateway key, fetched through the relay on first contact.) A relay that is 25 ms from the gateways adds that to every request: 197 ms on the first key, 110 ms on each segment in per-segment payment. The relay used 0.6–2 ms of CPU per request (4 ms per MB of large segments). It carried 1.9% more bytes than the segments themselves with 1.5–4.4 MB segments, and 18% more with 72 KB ones, where the 1 KiB key and mint messages count. That is the price of hiding the address from every server, so **OHTTP is the default** (Required), with Off for those who don't want it.

### Tests

`test/ohttp.test.ts`:
- **No address or identifying header reaches the gateway.** The viewer connects from its own address (127.0.0.5) and adds a browser's identifying headers (cookie, user agent, language, origin, referrer, `X-Forwarded-For`). The test inspects what the gateway received from the relay and what the server's handler finally got: neither the address nor any of those values. The relay did see the address, which shows the test is real.
- **The relay cannot read anything.** The bytes the relay handled contain no token, content id, path, header name, key or segment byte. Messages are padded to at least 1 KiB, and a request altered by one bit is refused (400).
- **Gateways are not open proxies:** a request for another origin gets 403, and so does a path that names another host (`//host/…`; until 2026-12-25 it was fetched, REVIEW-55 C2). In Required mode a server without a pinned key is never contacted; in Preferred it is reached with the relay's key (counted as unauthenticated), or directly if it has no gateway.
- **End to end against the test mint** (skipped if it is down): set up as the app does (the mint's gateway key pinned in the site's config, the key server's and mirror's learned from the creator's signed video event), a viewer tops up, buys every key of a video with fresh ecash and fetches every segment. The mint, the key server and the mirror are reached only through the relay, every request with a pinned key, and nothing goes direct.

`test/ohttp-keys.test.ts`, written first and failing against the code before pinning:
- **A relay that substitutes its own key reads nothing.** It serves its own key on `/keys`, decrypts what it can, re-encrypts it to the real gateway and passes the answer back. With pinned keys, through `OhttpClient` and through `installOhttp` with the keys learned from a signed video event, it reads no request and can only pass on ciphertext. Before pinning it read every key purchase in clear, ecash token included.
- **Required sends nothing to a server with no pinned key**, not even a key fetch.
- **Consistency:** the check catches a pinned key the gateway does not give everyone (the relay above), and the gateway is not used again; `check: 'first'` sends nothing at all. An honest relay confirms the key, and a gateway serving 4 keys is refused.
- **Whose pins count:** a record cannot pin a server it does not name; a second signer pinning a different key for the same key server takes it out of use until the creator being watched is focused; a forged event pins nothing.
- **Rotation:** a gateway rotated with `rotateGatewayKey` serves both keys; a viewer holding only the old record still gets through; `refreshOhttpPins` re-signs the creator's events with both (and does nothing when they are current); the newest key is used; an expired pin is ignored.

`test/nostr-ohttp.test.ts`, written first and failing against main (the Nostr relay saw the viewer's address):
- **The app's reads**: the Nostr relay sees only the gateway, the gateway only the OHTTP relay, and the OHTTP relay cannot read a filter, an event or a tag. A control over WebSocket shows the relay seeing the address, on one connection for every read.
- **One size each way**: a video's offers, its comments, an empty answer, release terms, the page's NIP-11 read, its polls and a post are 8247 bytes up; reads 65568 down, polls and the NIP-11 document 8224; the first post's proof-of-work ask sends nothing (the page's NIP-11 read answers it); a client whose pins lack the size is refused, and served once told the size. A 2000-character CJK comment, mined, fits; control characters are caught before mining. An answer keeps the newest events that fit and says `more`; `pages` reads on; a filter of 301 authors is packed, then split in two, each request the one size. A page's 176 authors are one packed request; the gateway refuses a malformed packed list.
- **Required** contacts nothing for a relay with no pinned gateway key; **Preferred** reads one with no gateway at all over WebSocket and says it sees the address (one with a gateway but no pinned key goes through OHTTP: `test/review-dec2-nostr.test.ts`).
- **An untrusted gateway** that alters events, forges a signature, adds events no filter asked for and sends junk gets none of it through, in a query or a subscription.
- **Not an open proxy**: another relay gets 403; anything but REQ, EVENT and NIP-11 is refused.
- **Writes and NIP-11** go through the gateway: a comment is held (the gateway answers at once, the relay has it only after the hold), and the relay's proof-of-work ask is read. A post goes with the next poll of a subscription: one request, the poll. A post short of the relay's proof-of-work ask is refused by the gateway at once, in the relay's words (`pow: …`), and not held; one with enough is held; the page's wording (`post-status.ts`) says a post was not sent unless some relay took it.
- **Polling**: a subscription's first round is exactly two reads per relay (the second a read of nothing when the first held all; with 300 offers, the rest comes on later poll slots, a page every other slot), then the same poll on the page's schedule, a new event passed on once; a page whose NIP-11 read failed reads it again in its relay's next slot, once, and a proof-of-work ask with no document read well before waits for that read instead of asking on its own; after stop, its filters are not asked and the page's poll goes on asking nothing. With two relays the page polls one at a time, in turn, from the first; a post to both rides on each one's poll, which asks nothing else, in the poll's sizes; a post still waiting when the pool closes, or made as it closes, is not sent alone. The schedule is checked as the pool keeps it (its `onSent`: each poll's slot, planned slot × interval from its anchor, never sent before that), not by the gaps a loaded machine's clock measures, and the gateway must have got exactly what the pool says it sent. Waits are counted in polls, with a generous bound (20 s), and a hold is checked one-sidedly (from the gateway's receipt to the relay's, at least the shortest hold).

`test/nostr-linkability.test.ts`: the linkability table above, and the timing checks.

`test/review-dec-nostr.test.ts` (the review's, failing before the fixes of 2026-12-24): a post is the size of every read; a video's comment count does not show in the answer size; the poster of a wanted note is not picked out by timing, judged against the same guess at random moments (above). `scripts/post-timing.ts` measures the last against random moments.

`test/review-dec2-nostr.test.ts` (the second round's, all six failing before its fixes): a post on a stream's page adds no request of its own; the first post's NIP-11 read adds none off the poll's rhythm; Preferred reads a relay with a gateway but no pinned key through OHTTP; identity lookups and a page's profile lookup ask the same whatever the device resolved lately, and the profile lookup is one request for 5 commenters or 130; a flood of 160 fresh seed offers, all of one second, does not hide three honest ones (two older, one in that second). Its first two tests are judged on what was sent, not on arrival times: each post reaches the gateway inside a request that also asks something; each address's requests at the OHTTP relay are exactly those its page says it sent (reads, the NIP-11 read with its first requests, scheduled polls); the gateway's NIP-11 reads are the pages' own; and polls keep the schedule. On 33bb30a they fail: "4 of 4 comments on a stream page went to the gateway in a request of their own", "the gateway had 1 NIP-11 read(s), 0 of them with a page's first requests". The flood test, likewise, is judged on what the requests carried (the gateway's decrypted bodies), not on how fast the machine is: the first round's pages are 2 to 8, each after the first starts inside the flood's second from the last event of the one before, its cursor moves on, every offer comes, and three polls follow. Its only clock is a 20 s bound on the wait, which 33bb30a fails (1 of 3 honest, 107 of 163). It passed 10 of 10 runs alone beside four CPU spinners at load average 25–29. With every wall-clock assertion in this file and in `nostr-ohttp.test.ts` replaced so (2026-12-24), each file passed 10 of 10 whole runs beside four CPU spinners at load average 20–24.

`test/review-dec3-nostr.test.ts` (the third round's, all three failing before its fixes): a video page's first requests are as many for a quiet video as for one flooded with 160 offers; a comment waiting as the viewer moves to another video goes in no request that asks for that video (its device polls every 1.5 s there, so the post's poll comes after page b's reads); a new seeder's offer appears while a dozen newer ones arrive. With the fixes, it, `nostr-ohttp.test.ts` and `review-dec2-nostr.test.ts` each passed 10 of 10 whole runs beside four CPU spinners (load average 12–18). `scripts/nostr-cost.ts` measures what an open page costs. (Since review-dec4 its post test asserts the post is not sent at all once the page changes.) With the review-dec4 fixes, the two review-dec4 files, `nostr-ohttp.test.ts`, `review-dec3-nostr.test.ts`, `review-dec2-nostr.test.ts` and `nostr-linkability.test.ts` each passed 10 of 10 whole runs beside four CPU spinners (load average 10–18).

`test/review-dec4-nostr-posts.test.ts` and `test/review-dec4-nostr-reads.test.ts` (the fourth round's, 7 of 8 failing before its fixes, with the results in the table above): a comment still waiting at newPage is answered "not sent" and reaches the gateway in no request, alone and in a crowd of six pages; a proof-of-work ask after the page's NIP-11 read failed has the relay's ask, with no request of its own; every answer the OHTTP relay waited for took at least the gateway's answer time, a flooded video's answers come no later than a quiet one's (a sign test over 25 interleaved pairs, failing only at 23 or more of 25 pairs) and the relay is never asked for its own cap; a flooded and a quiet video's pages send the same requests, sizes and slots; a page after reading on through a flood asks slot for slot what a fresh one does; a relay with no NIP-11 document is still polled. Its timing test is judged on the OHTTP relay's clock one-sidedly and on paired signs, never on a wall-clock gap. `test/review-dec4-nostr-profiles.test.ts` (the cross-check's follow-up, failing first on be15427): the lookup of a video's commenters reaches the OHTTP relay as soon after the comments' answer for 100 comments as for 25 or none (a sign test over 25 interleaved triples, each read from a fresh pool, which has checked nothing yet), and before the first comment is checked (one clock); every read is two requests of one size; and a comment that fails the check, put into the answer, has its author looked up but shows neither the comment nor that author's name.

**Round 5 (2026-12-24).** Nine tests, each failing before (`test/review-dec5-nostr-posts.test.ts`, `-cursors`, `-checks`):

- **A post still being made when the viewer moves on is not sent.** Dropping the posts already waiting (round 4) missed one whose proof of work was still being mined, or whose relay's route was being looked up. It went on the next page's poll, which names the next video, signed with the viewer's lasting comment key. Now the page is taken at the click (`pageToken`) and checked just before the post is queued. The comment is kept as a draft with its own page.
- **An event too large for an answer is skipped**, not stopped at. One free 70 KB offer hid all of a video's offers, and one of 9 KB kept every new offer from the polls. An offer over a poll's 8 KiB answer is seen only by a page's first reads.
- **Offers dated ahead** no longer stop polls from reading on to new ones: a scan goes down to the gateway's clock at most (`now` in its answers; the device's own clock would show in what it asks). They still cost slots, since each scan passes them again.
- **A page the relay does not answer in time** (about 200 ms) is asked again, not taken for the end of the list. A scan starts over from the newest after three such answers.
- **What checks wait for is bounded.** One download, or one relay that hangs, held back every offer. Now a request holds up checks for at most 2 s, waiting for bytes or gateway keys for 50 ms, and one read's checks wait 5 s in all.
- **Events are checked in a Web Worker** (`web/tube/check-client.ts`, built to `tube/check-worker.js`), started with the page. With the bounds alone, an OHTTP relay could hold an answer past 2 s, let it go while the page was checking, and see the next request leave later for a flooded video. Measured with checks 3 ms slower, as on a phone (`test/review-dec6-nostr-hold.test.ts`): on the page's thread, events were checked before the next request on 10 of 10 flooded visits and 0 of 10 quiet ones (median 8.2 against 2.5 ms); in a worker, on none (2.1 against 2.3 ms). There are two workers: one only for a read the page waits for before it goes on (a video's key release), so that its one check does not queue behind a flood's. A checked event keeps the library's own mark, so nothing checks it again on the page's thread. If a worker cannot start, fails, or answers nothing for 20 s, checks go back to the page's thread, with that leak on answers later than 2 s. Tests: `test/check-worker.test.ts`.
- **"Older comments" with none shown** (the first read timed out) asks for the newest again, where it asked for nothing.

Known and not fixed: more than 500 events of one second, on a relay that caps answers at 500, may never all be read; a read of several filters cut off by the deadline may skip events; checks may be slow in a hidden tab. A check worker given up is not started again until the page reloads (a device waking from sleep might cause it; not tested): until then checks run on the page's thread, with the leak above.

## Limitations

### Of the pay-per-key model itself

1. **Paying doesn't stop sharing.** Once a viewer has bought the keys, they can publish them or the decrypted video. This is not DRM, and per-viewer watermarking would destroy the anonymity. The model relies on prices low enough that paying is easier than hunting for a copy, as with Bandcamp or Patreon.
2. **The key server is the creator's weak point.**
   - It must be online, or nobody can watch.
   - It is the one censorable piece: its domain or IP can be blocked.

   Possible fixes: run it as a Tor onion service, give the keys to several resellers, or move to threshold key release, where several independent parties hold shares of each key.
3. **Fees dominate at tiny prices, unless you use a channel.** In per-segment mode, the demo paid 5 sat to the creator and 14 sat in total, because the mint rounds its fee up to a whole sat on every swap. Prepaid batches bring this down to about 1.07× (FINDINGS §4). Payment channels, now the default (a new one for each video: it links nothing more than per-segment tokens, CHANNELS.md "Linkability"), cost about 3 units of fees per video, up to 64 segments. With a millisatoshi mint they make prices like 10 msat per segment possible ([CHANNELS.md](CHANNELS.md)).

   For scale, at a bitcoin price of $100,000 one sat is a tenth of a US cent. That makes "microcents" about 100× smaller than anything sold here.
4. **The mint is trusted with the money.**
   - It cannot see what you buy, because ecash uses blind signatures.
   - It could run off with balances, or be shut down.

   Spread money over several mints, and let creators accept several: both are built now, with a cap on what any one mint holds ([WALLET.md](WALLET.md#money-at-several-mints-p6)). The demo runs one mint unless started with `--extra-mints`.
5. **You pay before you get the key.** If a key server takes the money and sends a bad key, the viewer loses one segment's price and stops. The HTLC experiment (Phase 3) shows a fully trustless exchange is possible, but the demo doesn't use it.
6. **Prepaid batches lock money.** Keys you don't use stay locked to the creator for an hour before you can reclaim them. A channel returns the unspent part when you leave the video.
7. **Metadata still leaks.**
   - Key servers, mirrors, seeders and the mint no longer see the viewer's address: requests go through an Oblivious HTTP relay ([Network privacy](#network-privacy-oblivious-http)). They still see timing and which segments were fetched, and the relay sees the address and, from sizes, can often tell which video.
   - Nostr relays no longer see the address (reads and the app's posts go through a gateway beside each relay); they still see the filters a video page sends, and when.
   - The browser wallet lives in localStorage: clearing site data loses the money, and a cross-site-scripting bug could steal it.
8. **The media pipeline is basic.** One quality level, no adaptive bitrate, no live streaming, and 4-second price granularity.

### Of the discovery and hosting layer

1. **Nobody pays the mirrors.** Hosting is free in the demo. In reality, unpopular videos vanish once nobody pays for storage.
   - Blossom has paid uploads (BUD-07).
   - The same 402 mechanism could pay mirrors per byte, which would make hosting a business rather than a favour.
2. **Spam.** Open relays and pseudonymous comments invite it. **Mitigated** (see [Spam and fake demand](#spam-and-fake-demand)): comments and wanted notes carry NIP-13 proof of work, relays refuse them without it, and the app hides comments without work from people you don't follow. Not built: paid comments (NIP-61 nutzaps) and follows-of-follows.
3. **Search and recommendations are private, and limited by it.** Recommendations, curators' lists (NIP-51) and search now run in the browser ([Discovery without surveillance](#discovery-without-surveillance)). There is still no global index and no "trending" from views, because nobody sees total views; popularity comes from seeders and curators. At scale, the "ask for everything" requests have to become coarser, and a relay then learns the coarse interest.
4. **Moderation is distributed, not absent.**
   - Relays and mirrors choose what they carry; clients can apply mute lists and third-party labels (NIP-32).
   - Mirrors store ciphertext they cannot inspect. Their legal position is unclear, and some will refuse unknown encrypted blobs.
   - Truly illegal content is still reportable at the key server, which is the creator's own service.
5. **Identity is a key, with a recovery key beside it.** Lose the main key and the cold recovery key moves the channel to a new one ([Identity](#identity-one-secret-and-a-way-back)); leak both and it is gone. Without timestamps, a thief can freeze an identity, though not take it over. DNS-based names (NIP-05) still help people check that a key belongs to who they think.
6. **Titles, descriptions and thumbnails are public.** Only the media is paywalled. Free previews (a price of 0 for the first segment) would be easy to add.
7. **Comments are linkable to each other.** They are signed with one pseudonymous key per browser, which isn't linked to the wallet but does link all of that browser's comments together.
8. **The demo servers are minimal.** The relay and Blossom server here are about 150 lines each, enough for the demo. Real deployments would use existing ones (strfry, nostr-rs-relay, a production Blossom server); the site and publisher only speak the protocols.

   Other apps can now play these videos if they can pay a 402 (see [Other apps](#other-apps-open-standards)).

## Other apps: open standards

If only this app could play these videos, the app would be the one thing that could deplatform a creator: drop a creator from the app and nobody could watch them. So every piece is published in a form other software can use, and the parts no standard covers are written down as drafts an independent implementer can follow:

- `docs/spec/drafts/nip-xx-paid-encrypted-media.md`: the manifest, its signature and hashes, how the event points at it, where the key server is named, and the per-segment key flow.
- `docs/spec/drafts/nut-24-segment-keys.md`: a profile of Cashu NUT-24 for selling the 16-byte keys over HTTP 402.

They are local drafts: nothing has been submitted anywhere.

### What maps onto existing standards

| Piece | Standard | Notes |
|---|---|---|
| Announcement | NIP-71, kind 34235 (addressable), `d` = contentId | `title`, `published_at`, `alt` and `t` as NIP-71 defines them. |
| Playable variant | NIP-71 / NIP-92 `imeta` with `m application/x-mpegURL`, `x`, `url`, `fallback`, `dim`, `duration`, `image` | Listed first. Its `x` is the sha256 of the playlist blob. |
| Media | HLS, `METHOD=AES-128`, one key and IV per segment | Any HLS player can decrypt, given the keys. |
| Storage | Blossom BUD-01 (GET/HEAD by hash, Range), BUD-02 (upload), BUD-11 (auth), BUD-03 (kind 10063 server list) | The playlist names segments by relative hash (`<sha256>.ts`), so it has the same bytes on every server and works from any mirror holding the blobs. |
| Paying for keys | Cashu NUT-24 (402 + `X-Cashu`, NUT-18 `creqA`, retry with a `cashuB` token) | See the profile for the fee rule and the `nut10` deviation. |

### What does not fit

- **The manifest is new:** a JSON file with its own `m` type, signed with Ed25519 over RFC 8785 canonical JSON. It pins each segment's ciphertext and plaintext hash, its IV and its price, and names the key server. NIP-71 has nowhere to put any of this. Clients that do not know the `m` type skip that imeta.
- **NIP-71 cannot say "encrypted" or "paid".** A NIP-71 client without NUT-24 lists the video, opens the playlist, and fails at the first key with a 402.
- **No price fields:** the price is in the signed manifest, and in our own `ppk-*` hint tags.
- **`x` covers one file,** the playlist or the manifest. Segment integrity comes from the manifest, or from the hashes in the playlist's segment names.
- **Extensions** not needed for playback:
  - payment channels (`X-PPK-Channel`);
  - referral commission headers;
  - key-release agents;
  - the `ppk-price`, `ppk-keyserver`, `ppk-mint` and `ppk-commission` tags.

### Reading both forms

The app (`src/web/tube/listing.ts`) and `parseVideo` read both forms:

- **Ours:** the manifest imeta plus the `ppk-*` tags, with or without the HLS imeta.
- **The draft's minimal form:** just the manifest imeta (and optionally the HLS one). The price is then taken from the manifest, and the app says so instead of comparing it with the listing.

Mirrors to fetch from are the creator's server list plus every announced URL, for the manifest and for the playlist alike.

### A second client, written from the drafts

`interop/ppk-min-client.mjs` is about 200 lines of plain JavaScript. It uses nostr-tools, cashu-ts and `node:crypto`, and imports nothing from `src/`. It:

1. finds a video on a relay;
2. fetches the manifest by hash from Blossom, falling back to the author's kind 10063 servers;
3. checks the hash, the signature, the contentId and the `d` tag;
4. checks the HLS playlist against the manifest;
5. mints test ecash;
6. for each segment: fetches the ciphertext and checks its hash, answers the 402 with a token, decrypts, and checks the plaintext hash;
7. writes the MPEG-TS.

`test/interop.test.ts` runs it against a relay, two Blossom servers and a key server started in the test:

- once on our event;
- once on a minimal-form event whose only URL is dead, so it has to find the manifest through the author's server list;
- once with a price ceiling below the manifest's, where it must refuse before paying.

ffprobe reads the output as a 320×180 video with audio.

### Privacy: what the open forms reveal

- **Nothing new in the playlist.** Everything in it (segment count and durations, IVs, hashes, the key server URL) was already public in the manifest, and so were the imeta fields (`dim`, `duration`, the preview).
- **Hashes are public.** Anyone can tell that two mirrors hold the same video, and a mirror can tell which video a fetch is for. That was already so for the manifest form.
- **Prefetch by generic players.** A NIP-71 client that starts loading HLS as soon as a video is shown (hls.js does by default) asks the key server for the first key, and gets a 402, before the viewer chooses to watch. That tells the creator's key server, and the network, that this address displayed the video.
  - Our app does not do this: it loads nothing before play.
  - The draft tells clients not to either.
  - A creator who wants no such requests can publish with `--no-hls`. Only the manifest form is then announced, and clients that don't understand it never touch the key server.
  - This form is on by default, because without it the creator depends on this app.
- **BUD-03 fallback** asks relays for the author's server list. Relays already see profile lookups like that.
- **Not added:** no viewer identifiers. Blob fetches need no authorization (BUD-01 GETs are anonymous), and key requests carry only the token.

### The demo Blossom server and the BUDs

`src/tube/blossom.ts` now follows the parts of BUD-01, BUD-02 and BUD-11 an outside client relies on (`test/blossom-bud.test.ts`):

- a `201` for a new upload and `200` for one already stored;
- `409` when `X-SHA-256` does not match the body;
- descriptor URLs always carry an extension (`.bin` if the type is unknown);
- Range requests (`206` and `416`), `OPTIONS` with `Allow` exposed, and `405` with `Allow`;
- BUD-11 `server` scoping;
- uploads authorized in base64url without padding.

## Running it

```bash
npm run mint:start              # test mint (fake Lightning) on :3338, if not already running
npm run tube:demo               # first run publishes the demo videos (about 30 s); --fresh starts over
# open http://127.0.0.1:8090/, click "Top up 100", pick a video, press play
PPK_HEADED=1 npx tsx scripts/tube-smoke.ts   # watch the scripted walk-through in a browser window
PPK_HEADED=1 npx tsx scripts/sites-smoke.ts  # the three sites: curation, sponsorship, commission
npm run tube:demo -- --fresh --extra-mints http://127.0.0.1:3339   # creators accept two mints; viewers keep money at both
npm run tube:rotate -- --name "Ada Lattice"   # move a creator to a new key with its recovery key (restart the demo after)
npm run tube:demo -- --no-ohttp   # without the OHTTP relay: every server sees viewers' addresses
npm run tube:demo -- --root out/tube-2 --port-offset 12000   # a second demo beside the first (Commons on :20090)
npx tsx scripts/fullsearch-smoke.ts   # "Search the whole index", in a browser
```

| Port | What |
|---|---|
| 7001, 7002 | Relay A (carries everyone), Relay B (refuses Rosa Quill) |
| 127.0.0.21:7601, 127.0.0.22:7602 | Search nodes Finder North and Finder South, serving Commons' index (on macOS, add those loopback addresses first; without them the demo runs without the index) |
| 7101, 7102 | Mirror A (took Rosa's videos down: HTTP 451), Mirror B |
| 7201+ | One key server per creator |
| 7011, 7012 | GameHub's and Calm Corner's relays (they accept or refuse announcements) |
| 8090, 8091, 8092 | The sites: Commons, GameHub, Calm Corner |
| 7501 | The OHTTP relay (its own process: an independent operator) |
| 7502+ | The mint's OHTTP gateway (one per mint; run by the mint's operator) |

The Network & wallet page lets you switch relays and mirrors off to see what each one contributes.
