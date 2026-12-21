# Known gaps

Every known weakness of the proof of concept, in one place. Each entry says what goes wrong, what happens to it at the scale of a mainstream video platform (taken here as **a billion viewers, about an hour a day each**), and where it stands.

The "At a billion viewers" column uses four verdicts:
- **breaks:** the design stops working.
- **costly:** it works, but someone pays heavily.
- **inherent:** no protocol change fixes it; it is a property of the model.
- **fine:** scale doesn't make it worse.

Status as of 2026-12-21. Phase 7 fixed **P1**, along with P2 to P5, which share a cause (see [CHANNELS.md](CHANNELS.md)). Phase 8 addressed **D1** with paid seeding (see [SEEDING.md](SEEDING.md)), Phase 9 its long tail with paid backups ([BACKUPS.md](BACKUPS.md)), and Phase 10 fixed **E1** and took on E5, T1, T2, M1 and V5, and mitigated D2 and D8 with proof of work and seeders' own sales evidence.

## Payments

| # | Gap | At a billion viewers | Status |
|---|---|---|---|
| P1 | **Every payment is a mint operation.** Paying per segment means two mint swaps per 4-second segment: about 1,800 per viewer per hour. Nutshell's default rate limit (20 per minute per IP) lets a creator serve about one viewer. | **breaks:** about 21 million swaps per second on average and 60 million at peak. Each swap is a write to the mint's double-spend database. | **Fixed by payment channels** (Phase 7): about 3 swaps per channel, however many segments. Locked batches (Phase 2) already cut swaps, at a cost (P4, P3). |
| P2 | **Fees dominate tiny prices.** Mints round the fee up to a whole unit on every swap, so a 1-sat key cost 2.67 sat. | **costly:** at a billion viewers that is most of the money moved. | **Fixed by channels:** the fee is paid per channel, not per key. One hour of viewing paid 3 units in fees for 900 keys. |
| P3 | **No prices below 1 sat.** The original vision is "microcents"; 1 sat is about a tenth of a US cent. | **breaks the vision:** prices are 100× too coarse. | **Fixed by a millisat mint plus channels:** 10 msat per segment, measured. Locked batches can't do this: they hand over one proof per segment, so the price must be a power of two. |
| P4 | **Prepaid money sits locked.** Batch proofs a viewer doesn't use stay locked to the creator for an hour. | **costly:** viewers' money is idle. | **Fixed by channels:** unspent money comes back on close (at the end of the video in the demo). |
| P5 | **Sponsored viewing costs a site double.** GameHub paid 12 sat for a viewing and spent about 24, because each key cost a whole-sat fee. | **costly** | **Fixed by channels:** the site keeps one channel per creator. |
| P6 | **The mint holds the money.** It can't see what anyone buys, but it can lose, steal or freeze balances, or be shut down. | **inherent** to ecash. | Open. Spread money across mints; let creators accept several; federated mints (Fedimint-style) split the trust. |
| P7 | **You pay before you get the key.** A dishonest key server can take one segment's price and send a bad key. | **fine:** the loss is bounded to one segment. | Open. Phase 3 showed a hash-locked exchange the mint enforces. Proving the key correct *before* paying needs a zero-knowledge contingent payment (a SNARK). |
| P8 | **Commission is an IOU.** The creator's key server credits the site and pays it later; nothing forces it to. With channels it can only pay once it has closed some. | **costly** for sites, in trust. | Open. A site can watch what is owed and stop sending viewers. A trustless version needs the payment split at the mint. |
| P9 | **Commission comes in fractions of a sat.** A 10% cut of 2 sat is 0.2 sat; payouts wait until enough builds up. | **fine** | A millisat mint makes it exact. |
| P10 | **Self-referral.** If a creator allows commission for any site, a viewer can name themselves and get a rebate. | **fine** (a discount) | Mitigated: creators can list the sites they allow. |

## Trust and availability

| # | Gap | At a billion viewers | Status |
|---|---|---|---|
| T1 | **The key server is the creator's single point of failure.** If it is down nobody can watch, and its address is the one thing a censor can block. | **costly:** a popular creator needs a large, always-on service. | **Fixed (threshold release, KEY_RELEASE.md):** a creator splits each key among release agents, any `threshold` of which release it. Agents are paid with ecash only the creator can redeem (2-of-2 lock with the agent), and viewers fall back to them when the key server is unreachable (shown in the browser with the key server blocked). Still open: colluding agents, Tor. |
| T2 | **The key server must close channels before they expire,** or the viewer can take the money back. It must also keep channel state through restarts. | **costly:** creators need an always-on process and durable storage. | **Fixed:** channel state persists (E1), and a watchtower (`src/tube/watchtower.ts`, wired through `channels.watchtower`) holds each channel's close at the latest balance, signed by both parties, and submits it before expiry if the key server is down; the key server recovers its outputs from the mint when it returns (`test/channel-guard.test.ts`). The tower's fee is paid from the key server's purse. Still open: a tower cannot help with a blocked close (E5). |
| T3 | **A site's curation is only as honest as the site.** Its relay can claim one policy and apply another. | **inherent** | Published rules and a public submissions log make it visible, not impossible. |

## Content protection

| # | Gap | At a billion viewers | Status |
|---|---|---|---|
| C1 | **Paying doesn't stop sharing.** Keys and decrypted video can be republished. This is not DRM, and per-viewer watermarks would break anonymity. | **inherent** | The model relies on prices too low to be worth evading. |
| C2 | **A sponsoring site could buy each key once and reuse it for every viewer.** | **inherent** (C1 at site scale) | Channels don't change it. The key server no longer *helps*: it serves a key free only on an exact retry. Possible answers are a higher price for sites, or creators accepting sponsorship only from sites they trust. |

## Privacy

| # | Gap | At a billion viewers | Status |
|---|---|---|---|
| V1 | **Network metadata.** Key servers and mirrors see IP addresses and timing: what is watched, though not by whom. | **fine** | Tor or Oblivious HTTP. |
| V2 | **A channel links purchases.** Every key bought on one channel is visibly the same (pseudonymous) payer. Per-segment tokens linked only one viewing, by timing. | **fine,** but a trade-off. | New with channels. Keep channels short (one per video, as in the demo) for privacy, or long (one per creator per day) for fewer mint operations. |
| V3 | **The mint can link a channel's close to its open.** Channel locks used plain public keys, so the mint saw the same keys at both ends, and the creator's one key in every channel. | **fine** | **Mostly fixed (NUT-XX):** every funding and commitment proof now carries its own blinded key (the draft's per-proof derivation), so the close and the sweeps show no long-term key and nothing links one creator's channels together. Still visible, as the draft says: a 2-of-2 `SIG_ALL` swap looks like channel activity, and amounts and timing can correlate. The draft's rerandomized mode, not built, would hide more. |
| V4 | **Comments from one browser are linkable** to each other (one pseudonymous key). | **fine** | Use a key per comment or per thread. |
| V5 | **The browser wallet is in localStorage,** and channel keys are money too. Clearing site data loses them; a cross-site-scripting bug could steal them. | **costly:** at scale many people lose money. | **Mostly fixed (WALLET.md):** the money lives in a wallet on its own origin, with a 12-word backup (NUT-13/09, checked restoring in a fresh browser). Sites ask it for allowances by popup, so a site holds only what it was given. Still open: the pocket and channel keys stay in the site's storage; an extension or native wallet would remove the popups. |

## Discovery and hosting

| # | Gap | At a billion viewers | Status |
|---|---|---|---|
| D1 | **Nobody pays the mirrors.** Unpopular videos disappear once nobody hosts them for free. | **breaks:** hosting costs real money. | **Popular videos fixed by paid seeding** (Phase 8): anyone can run a seeder that copies videos in demand and sells segments per request over channels. In a simulated wave, six seeders came and went with demand and served three quarters of the bytes. **Long tail fixed by paid backups** (Phase 9): the creator pays hosts to keep n erasure-coded pieces (any k rebuild it), checked by random chunk proofs each period, paid only when they pass, and repaired onto new hosts when one fails. Anyone can restore it from the creator's signed record. Remaining: D10, D11. |
| D2 | **Spam** on open relays and in comments. | **costly** | **Mitigated, not solved** (TUBE.md, "Spam and fake demand"). Comments carry NIP-13 proof of work (20 bits, about a second of one browser thread, mined in Web Workers); relays refuse kinds below their minimum, including events whose committed target is too low, and advertise it in NIP-11; sites set it per kind and exempt the people they follow and creators on their own videos; the app hides comments without work unless the viewer or the site trusts the author. A million spam comments is 11 thread-days of JavaScript but minutes on a GPU: it prices out bulk spam, not a determined attacker. Not built: paid comments (NIP-61 nutzaps fit), follows of follows, per-IP rate limits. |
| D3 | **Search and recommendations are weak.** There is no global index or view count; NIP-50 search is optional per relay. | **costly:** discovery is what platforms are for. | Open. Curators and sites that viewers choose (Phase 6 is a start); NIP-51 lists. |
| D4 | **Mirrors hold encrypted blobs they can't inspect.** Their legal position is unclear. | **costly** | Open. Takedowns work per mirror (451), and the key server remains reportable. |
| D5 | **Identity is a key with no recovery.** The demo also uses two keys per creator. | **costly** | Open. NIP-05 names, key rotation, a single key per creator. |
| D6 | **Titles, descriptions and thumbnails are public;** only the media is paid for. | **fine** | By design; free first segments would be easy. |
| D8 | **Demand signals can be faked.** "Wanted" notes are free and anonymous. | **costly**, but only to seeders who act on fake demand. | **Mitigated** (SEEDING.md, "Fake demand"). Notes count only with 18 bits of proof of work and weigh by it; only sales keep a copy; a copy made on notes that sells nothing is dropped and raises that video's threshold 4× for an hour; a seeder holds at most 2 unsold copies made on notes. Before: 200 free notes made a seeder copy a video nobody watches; after, 2,000 move no seeder (`test/fake-demand.test.ts`, `scripts/swarm-sim.ts --fake`). Still open: an attacker who pays the work gets one copy per video per strike from each seeder. |
| D9 | **Seeders, like mirrors, see which addresses fetch which ciphertext,** and a seeder's channel links one viewer's purchases from it. | **inherent** to serving bytes. | Spread over seeders; Tor. |
| D10 | **Backups need a payer online every period.** "Pay once, for good" is priced but not built: nothing yet holds an endowment and pays hosts after the creator is gone. | **costly** for creators who stop. | Open. A hired agent works today (it holds hashes, not data); an endowment held by several parties, or long-lived contracts, later. |
| D11 | **One operator can run many storage hosts** under different keys, and lose them together. In simulation, careless placement with one operator running 30% of hosts made losses 40 to over 2,600 times likelier. | **costly** | Open. The agent spreads pieces by host key only; spreading by network, region or known operator is not built. |
| D12 | **A market needs fine-grained money.** Storage and bandwidth now price themselves (supply curves, binding quotes, reputation; MARKET.md), but at 1-sat granularity the 1-unit minimum per period swamps small pieces (30× the list price for a 100 MB piece paid daily). | **costly** | Use a millisat mint (P3), or longer periods. |
| D13 | **Reputation rests on whom a buyer trusts.** One creator's own checks are too few to tell hosts apart; shared attestations work (simulated: 19% fewer repairs), but only from trusted attesters, and nothing builds that trust yet. | **costly** | Open. Follows and NIP-51 lists as trust; attestations backed by payment proofs. |
| D7 | **The demo servers are minimal,** and other Nostr video clients can't play these videos. | **fine** | Use production relays and Blossom servers; publish the manifest format. |

## Media and engineering

| # | Gap | At a billion viewers | Status |
|---|---|---|---|
| M1 | ~~**One quality level,**~~ no live streaming, 4-second price steps. | **costly** | **Adaptive bitrate fixed (Phase 10):** lower renditions are cut at the same keyframes and encrypted with the *same* per-segment keys (fresh IVs), listed in the signed manifest; the player builds an HLS master playlist, hls.js picks by bandwidth (or the viewer picks), and a key is bought once whatever the quality (browser smoke `scripts/abr-smoke.ts`). Seeders copy every level; backups keep only the main one (`docs/FINDINGS.md` §14). Still open: live streams. |
| E1 | **Key-server state lived in memory:** the used-secrets list for batches and the channel states. A restart before a flush or close lost money or allowed replays. | **breaks** | **Fixed** (Phase 10): channels, credit used, unredeemed locked proofs, used secrets, the purse and commission owed are in SQLite, written before each key goes out (~28 µs). Closes the mint did but the server never recorded, and swaps it never saved, are recovered from the mint (NUT-09/13). A crash test covers each case. Remaining: a commission payout lost in a crash is paid again (the creator loses that amount once). |
| E2 | **Signature checks cost CPU.** ~~0.8 ms each in JavaScript~~ | **fine** now. | **Mostly fixed** (docs/PERFORMANCE.md): servers check with libsecp256k1 (WASM), 140 µs; with group commit one key server sells 2,100 keys/s on one core, CPU-bound. A native addon (29 µs) and prepaid credit (a 4 µs HMAC per key) go further. |
| E3 | **Sponsorship abuse limits are per IP address,** which is easy to evade. | **costly** for ad-funded sites. | Open. |
| E4 | **Site policy is a JSON file;** there is no admin interface. | **fine** | Open. |
| E6 | **Wallet race (fixed in Phase 8).** Two overlapping wallet operations could put spent proofs back, inflating the balance with money that can't be spent. Found by the seeding simulation. | **breaks** | Fixed: wallet and channel changes now run one at a time. |
| E5 | **Channels followed a draft standard loosely; and the draft's ordinary mode lets a payer block the close.** Every commitment output is known in advance, so a payer can have the mint sign one of them first; the mint then refuses the creator's close, and the payer reclaims the funding after expiry, for a swap fee. | **costly:** a dishonest viewer can steal what one channel holds. | **Draft followed exactly** in its ordinary mode (cashubtc/nuts PR #296 at 0b88306, all test vectors), hardened after review (proof-count caps, cheap rejection of hostile opens, canonical points, keyset expiry, crash windows; CHANNELS.md). **The blocked close is detected, not fixed:** the receiver checks the commitment at the mint before the first payment, before closing, every minute and past `maxUnverifiedIncrease`, then refuses the channel; `closeAbove` caps what one channel can lose. The fix is the draft's rerandomized mode (not built; needs mint support). |
