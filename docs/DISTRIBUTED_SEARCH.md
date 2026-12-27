# Distributed, paid search

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


**Question:** can search scale past what one device can hold, without anyone learning what a viewer searches for? The proposal: index the catalogue, store the index across many nodes, have a feed or video host pay people to host it, and pay those hosts again for each search run against them. Requests are masked: a relay that cannot read them forwards them to a node that can, and the answer comes back encrypted to the searcher. That is Oblivious HTTP (RFC 9458), which the app already uses for keys, segments and the mint.

**Short answer:** the storage, payment and integrity parts work and are cheap. Privacy is the hard part. Only one mode reveals nothing more than today's on-device search: downloading the whole index (`full`), which costs 23 MB at 10,000 videos, 199 MB at 100,000 and 1.8 GB at 1,000,000. Asking a node (`query`, the OHTTP design) tells that node the words, though not who asked; one operator holding both the relay and the node also learns who. Fetching only the shards a search needs (`bucket`) was meant as a middle way, but the node can work out the words from which shards were fetched, nearly every time. Private information retrieval (PIR) hides the words from the node. A prototype for the word lookups, with results shown from cards on the device, works and the node's side is cheap; but the library's client needs gigabytes of memory (3.1 GB at 10,000 videos, 11.0 GB at 100,000), so a browser can run it only up to about 6,000 videos; and searches of several words find a fifth to a third of their top results ("PIR prototype"). **On-device search stays the default.** The other modes are opt-in, and each says what it reveals and to whom. Since this round, `full` grows by appending, so a viewer updates by fetching only what was added (2.7 MB after 1,000 new videos at 100,000), and every `query` answer is one size (256 KiB), so the relay no longer learns how common the words were. Since the December review, the client accepts only the one right `query` answer, so a node can refuse to answer but not choose what to leave out. Since its second round, a node that falsely says a search does not fit is caught, a node that keeps a payment and refuses is not paid again, and every lookup request and every refusal is one size.

> Research prototype. Test mints only, no real money. The app's search is still on the device by default (`src/tube/search-index.ts`). `full` is offered in it as an opt-in setting ([In the app](#in-the-app-search-the-whole-index)); `query` is not offered.

Contents: [What is built](#what-is-built) · [The modes](#the-modes-and-what-each-reveals) · [`full`, append-only](#full-an-index-that-grows-by-appending) · [`query`, one answer size](#query-one-answer-size) · [Threat model](#threat-model-who-learns-what) · [The OHTTP baseline in depth](#the-ohttp-baseline-in-depth) · [PIR](#option-c-private-information-retrieval) · [PIR prototype](#pir-prototype) · [Integrity](#integrity) · [Availability, Sybil and lazy nodes](#availability-sybil-and-lazy-nodes) · [Economics](#economics) · [Fit with Nostr](#fit-with-nostr) · [Measurements](#measurements) · [Against on-device search](#against-on-device-search) · [Recommendation](#recommendation) · [What stays open](#what-stays-open)

## What is built

| Part | Code | What it does |
|---|---|---|
| Index | `src/tube/dsearch/index.ts` | Built only from public NIP-71 video events (and creators' names), deterministically: anyone can rebuild it from the same events and compare. Every word and every prefix of it from 2 letters is a **term**; a term's entry lists the videos it occurs in, with 8 bits saying in which fields, so the client ranks exactly as on-device search does. Entries go to **term shards** by a hash of the term; an entry larger than an eighth of a **piece** (4 KiB) is split into pieces of at most that size, each a record of its own ([below](#query-one-answer-size)). A word longer than 100 letters is indexed by its prefixes up to 100 letters only. The signed events go to **document shards** of 128. Each shard is a Merkle tree (RFC 6962 hashing). The index is a list of **segments**, each with its own shards, packed into its own **packs** of at most 8 MiB, the pieces storage hosts are paid to keep; a new version appends a segment and keeps the others as they are ([below](#full-an-index-that-grows-by-appending)). The **manifest** lists every segment, shard (with its largest record) and pack; the publisher signs its sha256 in an addressable event (kind 30069). |
| Search node | `src/tube/dsearch/node.ts` | A storage host (`src/tube/storage.ts`) with query routes: one `query` answer of one size per search, and whole packs. Paid per request with a fresh Cashu token (402 with a NUT-18 request when missing), **redeemed at the mint before answering**, so a spent token is refused. Serves an OHTTP gateway and, optionally, an OHTTP relay for other nodes. Announces itself in a replaceable event (kind 10069): URL, mint, prices, the indexes it serves, its gateway keys, its relay, its declared family. |
| Funder | `src/tube/dsearch/funder.ts` | The site, feed or curator that pays for the index: places each pack with several nodes, and pays each node per period by channel **only after a chunk check** (random 4 KiB chunks with Merkle paths, the backup agent's own check). An endowment (BACKUPS.md) would also work: packs are ordinary pieces with a public root. |
| Client | `src/tube/dsearch/client.ts` | Two modes, `full` and `query` (below); `bucket` was dropped (below) and the client refuses it. Checks every answer against the signed manifest; a node caught lying is flagged and another asked. Every result is a signed video event whose looked-up words must match the index's entries, so a dishonest publisher is caught too. |
| Answers | `src/tube/dsearch/answer.ts` | What one `query` answer holds, how a node fills it, how the client fills it again to check it, and what it proves ([below](#query-one-answer-size)). |
| Routes | `src/tube/dsearch/routes.ts` | Which relay to reach which node through, per search: never a relay and a node of the same operator (same key, a declared family, or the same host), and nothing at all when no other route exists. `guard`: one relay per session, the node chosen per search. `spread`: both chosen per search. |
| In the app | `src/web/tube/full-search.ts`, `full-search-ui.ts`, `search-routes.ts`, `index-store.ts`, `search-engine.ts`, `fullsearch-worker.ts`; `src/tube/dsearch/publisher.ts` | `full` as an opt-in setting of ppk·tube, and the publisher a site runs for it ([below](#in-the-app-search-the-whole-index)). |
| Inference | `src/tube/dsearch/inference.ts` | The record of the dropped `bucket` mode: which shards such a search fetched (`bucketFetches`), and what a node can work out from them. Not used by the client; the tests and the benchmark run it. |
| PIR prototype | branch `pir` (e024ae9), not merged | Private word lookups: a ChalametPIR sidecar beside the node, values signed by the publisher, cards on the device, a WebAssembly client. Measured; not worth taking further ("PIR prototype"). |
| Benchmarks | `scripts/bench-dsearch.ts`, `scripts/dsearch-timing.ts`, `scripts/lib/dsearch-synth.ts` | Synthetic catalogues of really signed events at 10k, 100k and 1M videos; each mode through a relay; the timing join. |

Tests: `test/dsearch.test.ts` (integrity, payment), `test/dsearch-privacy.test.ts` (what each mode sends the node and the relay), `test/dsearch-routes.test.ts` (node-run relays, routes, relay payment, collusion measured), `test/dsearch-linkability.test.ts` (search nodes in the linkability model), `test/dsearch-update.test.ts` (the append-only index and updates), `test/dsearch-answer.test.ts` (pieces, and what one `query` answer proves), `test/review-dec-search.test.ts` and `test/review-dec2-search.test.ts` (the December review's findings, both rounds, below).

## The modes, and what each reveals

Every request goes through an OHTTP relay, encrypted to the node's gateway key, which is pinned in the node's signed offer. Each is paid with a fresh token that carries no DLEQ proof, so the node and the mint together cannot tell which earlier swap made it.

| Mode | What it sends | The node learns | The relay learns | Label (`REVEALS`, shown to the viewer) |
|---|---|---|---|---|
| **On-device** (today's default) | Nothing: the query runs on listings cached in the browser, filled by the same request every viewer makes | Nothing | Nothing | – |
| **`full`** | Every pack it does not already hold, in order, before any search; then nothing per search | That someone downloaded this index, and when: the same requests for every viewer, whatever they search (tested). On an update, also which version the viewer held before (from which packs it fetches) | The viewer's address, that they downloaded (or updated) an index of this size | "Nothing about your searches… when you update it, also which earlier version you held" |
| **`bucket`** (dropped) | Per search, the term shard of each word, then the document shards of the results | Which shards. From them it can **work out the words**: one term shard holds hundreds or thousands of unrelated words, but the document shards fetched next fit only one of them, in 24 of 26 one-word searches at 10k videos, 29 of 31 at 100k, 32 of 32 at 1M | The address, how many requests (so roughly how many words and results); not which shards (all padded to one size per kind) | "In practice, your search words…" |
| **`query`** | Per search, one request: the normalised words (sorted, with which are tags only), not the text as typed | The words and the results it sends | The address, and that a search was made, and when: one request and one answer of one size per search; rarely a second, when a node fails or lies or the words' headers may not fit (before: the answer's size class, 16 KiB to 4 MiB at 1M videos, so roughly how common the words were) | "Your search words, to the node that answers… The relay, which knows your address, sees requests and answers of one fixed size, one of each per search: that you searched, and when, not how common your words are. A second (rare) shows it that a node failed or lied, or that your words were too common for one answer…" |

On-device search and `full` reveal the same: nothing per search. Both stay within the rule that privacy comes first. `query` reveals more, so it can only ever be opt-in. `bucket` is no longer offered (Recommendation, 4): the client refuses it, the node no longer serves single shards, and the benchmark no longer runs it. Its row stays as the measured record.

The `bucket` finding deserves a note, because it was the mode's whole point. Splitting the document shards off to a second node does not help: the document shards alone fit only one word of the whole index in 17 of 31 one-word searches at 100k videos, and at most 5 words in 25 of 31 (`--doc-only`). A shard of 128 videos, newest first, is a time window; a word's results fall in a pattern of windows almost nobody else's share.

## `full`: an index that grows by appending

Recommendation 2, built (2026-12-23). Before, documents were numbered newest first and every shard was cut from that order, so one new video shifted every document shard and every term entry: a new version rewrote every pack, and a viewer had to download the whole index again.

**Segments.** The index is now a list of segments. The first build makes one. A new version keeps every segment, shard and pack of the version before byte for byte and appends one segment with the documents new or changed since: its own term shards, document shards and packs (`buildIndex(videos, names, { previous })`, or `IndexBuilder` with `previous` for streaming). A search runs over every segment and joins the results.

**Slots.** Each document has a slot number, fixed when it is first indexed: lower is newer, and ranking ties go to the lower slot, as the on-device index breaks ties by newest. A fresh build numbers its documents 0, 1, 2… newest first, exactly as before. A later version numbers its new documents below every earlier slot, so new videos still come first among ties. An entry lists slots relative to its segment's lowest, so a segment's bytes do not depend on what comes after it.

**Edits, removals, creators' names.** `buildIndex` with `previous` indexes exactly the videos given: a video whose event changed (an edit), or whose creator's name changed, goes into the new segment and keeps its slot, so it keeps its place in the ranking; a video no longer given is marked dead. The manifest lists the dead copies ([segment, slot]); the client and the node leave them out. Tested: after an edit and a removal, search gives exactly what on-device search gives over the new set of videos, in both modes (`test/dsearch-update.test.ts`).

**Merging.** Segments would pile up, one per version, and each search would look in all of them. So when `mergeFactor` (default 8) of the newest segments are of one size class (sizes within a power of 8), they are merged into one: their live documents rebuilt into a new segment, keeping their slots, so the ranking does not change. Older segments are not touched. Merging every segment gives exactly the shards and packs a fresh build gives (tested). A viewer updating across a merge fetches the merged segment again; with a factor of 8, each document is fetched again about once per power of 8 the index grows by.

**The client.** A pack store (`packs`, a Map by sha256; in the app, IndexedDB) keeps the packs between sessions. `sync()` takes every pack it holds, checks its hash against the signed manifest (a damaged copy is fetched again, tested), and fetches only the others, in the manifest's order. `fullOffer(manifest, store)` gives the label's size, from the manifest (the app adds the price): "Download the search index (199 MB)", or, holding an earlier version, "Update the search index (2.7 MB)" (measured at 100,000 videos, after 1,000 new ones: [Measurements](#measurements)). It stays off by default, because of its size: it reveals nothing about searches.

**What an update reveals.** The packs a viewer fetches are those added since the version it held, so the node learns which version that was, and the relay sees how much was fetched. This says how long ago the viewer last updated, nothing about what they search. A viewer that last updated long ago is one of fewer, so a node could tie its two updates together; fetching the whole index each time would avoid that, at the cost the append-only layout removes. The label says it.

**What it costs** ([Measurements](#measurements), loaded machine). The first download is 23 MB at 10,000 videos and 199 MB at 100,000 (3 and 24 packs, fetched in 2.1 and 13.9 s here). After 1% new videos (100 and 1,000), a viewer holding the version before fetches one pack: 290 KB and 2.7 MB, 1.2% and 1.3% of the index, in about a second and 2 to 4 s. A search then takes 75 / 32 ms (median, latency 0), against 49 / 74 ms for on-device search over all events on the same machine at the same time. The term records' new format (a part number and a piece count each, for the pieces below) adds 2 bytes per record: 0.8 MB at 10k, 2.8 MB at 100k.

**What it does not do.**
- A video indexed late (published before the last version, but first seen now) gets a new, lowest slot, so among videos with an equal score it ranks as if it were the newest, until a fresh build renumbers everything. Edits keep their slot and are not affected.
- Dead copies stay in their packs until a merge reaches their segment.
- A creator renaming re-indexes all their videos (each one's entries hold the name's words).

## In the app: "Search the whole index"

Built 2026-12-25: `full` as a setting of ppk·tube, in Network & wallet. **Off by default**; search over the listings cached on the device stays the default, unchanged.

**What the viewer sees.** Whose index it is (the publisher the site names in its `config.json`, `search`, with its key), and what it reveals and to whom. Turning it on asks for the size and the price, and stops: "Download the search index (23 MB, up to 9 sat)", from the signed manifest and the nodes' signed offers. Nothing is downloaded or paid before the viewer presses that. The most agreed to covers the dearest of the (at most three) nodes used and the mint's fees; the download stops and asks again rather than pass it.

**Whom to trust is the viewer's choice, with the publisher named.** A publisher chooses what is in its index and can leave videos out. It cannot make a video up, or have one match words it does not hold: every result is its creator's signed event, checked on the device (`src/tube/dsearch/held.ts`). If the site names another publisher later, the index held stays in use, the page says so, and the new one is a new offer.

| Who | Learns |
|---|---|
| The search node | That someone downloaded this version, when, and, on an update or a resumed download, which packs they already had. Not the address, unless the viewer turned network privacy off |
| The OHTTP relay | The viewer's address, which node, when, and how many bytes: so that this address downloaded an index, or an update |
| The Nostr relays (through their gateways) | That someone asked for this publisher's index and its nodes' offers: when the setting is turned on, and at each "Check for an update" |
| The mint | That someone paid one node a few times in a row |
| The site | Nothing: the search worker's script is loaded with every page, by everyone |
| Anyone | **Never the words**: with the index on the device, nothing a search sends depends on them |

- **A search sends nothing of its own.** The app's poll of the Nostr relays goes on, as on every page and the same on every page (TUBE.md). Results do not fetch their preview pictures by themselves: a mirror would see which videos the words found, and could guess the words; "Show previews" does, and says so. "Send searches to relays too" is set aside. This holds too when there is no index to search and the page falls back to the cached listings. *Opening* a result is a viewing, and shows what a viewing shows.
- **Routes** (`src/web/tube/search-routes.ts`). With network privacy Required, only through the site's OHTTP relay, encrypted to a key the node's own offer pins, never a relay and node of one operator (same key, family or host, as far as is known: the site can name the relay operator's keys, `ohttp.operator`). Preferred gives the same here: a download can wait. If no node is left, the page says why and nothing is sent to any. Off, the viewer's own choice, goes directly, and the label says the node sees the address.
- **Never by itself.** Nothing looks for updates in the background: it would show the relays and a node that a viewer with an index is there. So an index ages until the viewer asks; listings cached since it was made are shown under the results.
- **Kept** in IndexedDB (`src/web/tube/index-store.ts`): each pack once checked, before the next is paid. "Delete it" removes all of it. Anyone using this browser can see that it is there.
- **When something goes wrong**, searches use the cached listings, and the page says why:

| | What happens |
|---|---|
| Interrupted, stopped, or no node answers | The packs here stay; only the rest is offered and paid later |
| A lying node | Its pack is discarded, the node is not asked again in this visit, another goes on; the price of that one pack is lost |
| No room | Said before paying where the browser tells; else it stops, keeps the pack just paid for in the page, and offers to go on for this visit only |
| A damaged copy | Found on opening; only the damaged packs are offered again |
| An older index from a relay | Ignored |
| Two tabs | One downloads (a Web Lock); the other finds the packs here and does not pay again |
| The worker fails or is silent for 30 s | The cached listings, with a message; the packs stay |

What can still be lost: the price of one pack, to a lying node or to a page closed while a pack is on its way.

**The publisher** (`src/tube/dsearch/publisher.ts`) is run by the site: it reads every listing, name and deletion on its Nostr relays, applies the site's rules, appends what changed, has the nodes store and serve it, and only then signs and announces it. A relay that does not answer in full skips the round, so its videos do not look deleted. In the demo, Commons publishes one, served by two nodes (127.0.0.21:7601 and 127.0.0.22:7602).

**Measured in a browser** (`scripts/bench-fullsearch.ts`; Brave headless, everything on one desktop at load average 35 to 40, 10,000 synthetic videos, two runs):

| | |
|---|---|
| Download | 23.0 MB in 3 packs |
| Paid | 8 sat: 3 to the node, 5 in mint fees (test mint) |
| Size and price shown after | 0.9 and 1.0 s |
| Download, payment, checks, storing and opening | 3.6 and 3.0 s |
| First search of the next visit, opening the index | 1.3 and 0.8 s |
| Memory of the page's process (worker included) | 82 MB before; 276 MB at most; 213 to 216 MB after 27 searches |
| A search, in the worker | median 74 and 50 ms, slowest 491 and 265 ms |
| A search, until its results show | median 93 and 96 ms, slowest 506 and 323 ms |
| Longest hold-up of the page's own thread | 94 and 222 ms while downloading; 60 ms and none while searching |

Not measured: 100,000 videos in a browser (199 MB to download), phones, real networks.

**Tests**, written against a first version without the guards, 15 of 16 failing there: `test/fullsearch.test.ts` (consent, budget, routes, resuming, no room, a lying node, another publisher, damage, two tabs; every request recorded during searches: none), `test/fullsearch-page.test.ts` (the search page asks no one, whatever the words; 4 of 5 failed on the page as it was), `test/fullsearch-publisher.test.ts`. `scripts/fullsearch-smoke.ts` does it in a browser against the demo, comparing what each search sends with what opening "About" sends.

## `query`: one answer size

Recommendation 3, built (2026-12-23). Before, a `query` answer held each word's whole entry and the top documents, padded to a power of two of at least 16 KiB. The relay knows the searcher's address, and it saw the class: 16 KiB to 4 MiB at 1M videos, so roughly how common the words were.

**Pieces.** A term's entry larger than an eighth of the index's piece size (`piece`, 4 KiB by default) is split, in slot order, into pieces of at most that size. Each piece is a record of its own in the term shard, with its own Merkle path to the shard's root. The word's header comes first (part 0): its count and, for each piece, its first document, how many it holds and the OR of their field bits. Smaller entries stay whole in the header. Records are keyed (term, part) and sorted, so a header and its pieces sit together. The client checks that a piece is the record right after its header and says exactly what the header says of it. `full` puts the pieces back together (tested: exactly the entries a build without pieces gives). At 1M videos, 152,122 of the 2,266,655 term records are pieces; "so", the largest entry (1.8 MB), is a header and 448 pieces. A PIR database could hold the same records, one value per (term, part), none larger than a piece; that is for the `pir` branch to use or not.

A word longer than 100 letters (`MAX_TERM`) is indexed by its prefixes up to 100 letters only; a `query` never looks up a longer word. Before (found while fixing the review below), one creator's word of about 4,000 letters stopped every publisher's build, its header being larger than a piece, and a long word added a key of every length up to its own. Fail-first, `test/dsearch-answer.test.ts` on bc8c8e1: "the entry of "xxx…" needs a header of 5009 bytes, more than a piece (4096): build with larger pieces". It builds now.

One video adds at most 4,096 terms (`MAX_DOC_TERMS`, tokenizer `ppk-tokens-3`). Above that it keeps its whole words (title, tags, creator name, description, in that order), then its prefixes, shortest first; `docBits`, which the client checks a document's event against, applies the same cap, so it agrees with the entries. A video's words and prefixes come to a few hundred: at most 465 in the synthetic catalogue, and 3,563 for a description of 5,000 characters in which every word is different. Before (the second review round), one event of 600 distinct 100-letter words (60.6 KB) added about 59,000 terms. Fail-first, `test/dsearch-answer.test.ts` on 08876a5: "the index grew by 2871931 bytes (476127 to 3348058), for an event of 60599" (the review measured 4 MB with its event). Now the same index is 577 KB, of which the event itself is 61 KB. A video over the cap cannot be found by its longest prefixes; its whole words still find it.

**One answer.** `query` is now one request and one answer. Every answer for an index is exactly `answer` bytes, a field of the signed manifest (256 KiB by default): JSON padded with spaces. The client refuses any other size. The answer holds each word's header in every segment (or the proof that it has none there), then whatever proves the top results, chosen by the node until the answer is full (`src/tube/dsearch/answer.ts`):

- a piece's OR in its header bounds what any document in the piece could score, without the piece;
- a document's signed event gives its exact score;
- a result is **proven** when nothing left out could rank above it: it scores more, or as much with a newer slot.

The node runs the evaluation the client will run, and adds what the strongest unproven thing lacks: a piece (the one with the fewest documents, of the words it lacks) or an event, so it knows when to stop. It adds an item only while the most that item could take still fits. That is known before the item is fetched: its place in its shard is known, so its proof's length is, and the manifest gives each shard's largest record (the seventh field of its entry) and, for a term shard, its largest header (the eighth). The fill stops at the first item that might not fit, not at its actual size, so the client can tell exactly where it had to stop. That leaves a little room unused at the end of an answer that is not complete: under 1% at 256 KiB (median, below). The client shows up to 20 results; `proven` says how many are certainly the top ones, `complete` whether all are. The rest are real matches, ranked exactly among themselves, but better ones may exist, and the client says so. Tested: what is proven is exactly the top of what on-device search finds (`test/dsearch-answer.test.ts`).

The words' order still does not go to the node, so neither side counts on it for what is left out. The title-phrase bonus (+2, several words as a phrase in the title) is possible for a document unless two of the words are in none of its title words, whole or as a prefix.

**What a node can still do: refuse.** There is one right answer to a query, and the client accepts only that one. It checks every part against the signed manifest and rebuilds each from what it checked (the record re-encoded, the path as verified). Then it runs the node's fill again over what was sent (`replayAnswer`): the fill must ask for nothing that was not sent, and its answer, as JSON, must be exactly the bytes sent, then only spaces. So a node cannot leave out what the fill would have added, send other records in its place (real, proven events that match no word, say), reorder anything, or pad inside its JSON. Tested: a node that sends only headers, one that sends another word's record as a piece, and one that reorders its answer are flagged, and the honest node answers.

This is the fix for the review's finding 2 (2026-12-24). Before, the client counted the room a node left only from the trailing spaces, and nothing checked that what was sent was what was needed. Three nodes were accepted: one that padded inside its JSON (0 results, against an honest node's 20), one that filled its answer with real events matching no word, and one that hid one chosen video, the honest first result. Fail-first, `test/review-dec-search.test.ts` on bc8c8e1: "the withholding node was accepted (caught 0): 0 hits, 0 proven, complete false (honest: 20 hits, 20 proven)", "the padding node was accepted (caught 0): 0 hits…" and "video 14 (honest rank 1) is gone and nobody was caught: 19 hits, 0 proven". All three are caught now. Running the fill again costs the client what it costs the node: 0.5 ms at 100k videos (median; at most 13 ms, below). The review also suggested asking a second node whenever an answer is not complete. That was not done: the relay would see the second request, and so learn that the words were very common, which is what the one answer size hides. And a node that proves less than another would only be outvoted by it, not caught.

**When the headers alone do not fit** (many words, or many segments), the answer says `over` and holds as many headers as fit, in order. The client checks them. It cannot know the next header's size without it, but it knows the most and the least it can take. At most: the shard's largest header (the manifest's eighth field) or, if the word is absent there, the record before where it would be (up to a piece) and the next word's header, each with the shard's longest path. At least: one record of one byte with the shard's shortest path. If even the most would have fitted, the node lied and is caught. If even the least would not have, `over` is certain and the client stops there: every node holds the same records, so every node would say the same; one lookup, one payment. In between, the client asks one more node. If that node's answer holds every header, or more of them, every part proven, the first node stopped early and is caught, and that answer is used. If it says the same, the search is refused. With only one node, the client takes its word and says so. Two nodes that say the same false `over` are believed.

That second lookup is the cost. The relay sees two requests, so it learns that something was wrong (a node failed or lied) or that the words were very common; the label says so. The second node learns the words. It happens only when the headers nearly fill the answer: of each catalogue's 60 searches (one to three words, one segment), none was `over` at any size from 64 to 512 KiB (`overUnsure` in `scripts/bench-dsearch.ts`); it takes many words, or an index of many segments. Tested both ways in `test/dsearch-answer.test.ts`: a certain `over` is one lookup; an uncertain one is two, with no node caught. On 08876a5 the uncertain case made one lookup.

This is the second round's finding 8 (2026-12-24). Before, the client took any `over` whose next header might not have fitted at its largest. The largest allowed two records of up to a piece each, about 11.7 KB, whatever the next header's real size (a few hundred bytes). So whenever the headers came within that of the answer size, a node could stop one header short, say `over`, and end the search; the honest node was never asked. Fail-first, `test/review-dec2-search.test.ts` on 08876a5: ""proondthoupen sout": every header fits (1877 of 13630 bytes, 11753 to spare, honest: 1 proven) yet the liar's 'over' was taken; lookups sent: http://liar.invalid". Now the liar is caught and the honest node answers. The largest header narrows the uncertain range: the most a header can take fell from about 12.5 KB to 7.5 KB (median over the synthetic vocabulary, at 10k to 1M videos; the least is about 0.4 KB). The client checks that every header proven is no larger than the manifest says, and that the record after an absent word's place is a header; if not, the publisher is at fault.

Before the first round (finding 11), the client asked and paid the next node, then the next, for any `over`. The relay saw several lookups, so it learnt that the search had many or very common words, and a node could claim `over` without being caught. Fail-first: "one search of very common/many words: 3 lookups through the relay, 3 sat paid". The review suggested capping the number of words instead, so that headers always fit. That would leave few words once an index has several segments: the most a header can take is up to about 10 KB, so 256 KiB guarantees only about 26 word-segments.

The client also no longer sends what a node refuses: more than 32 words, or a word longer than 100 letters. Fail-first, `test/dsearch-answer.test.ts` on bc8c8e1: "no node answered for 33 word(s) with a valid proof" (it was sent). A node sent one anyway (by another program) refuses it at once, in a few bytes. From the first round to the third it padded that refusal to the answer size and held it, which protected no one, since no client sends it (below).

A refused payment of a lookup as the client sends it (well-formed, `LOOKUP_BYTES` long, with a token) is answered the same way since the second round (finding 14): its 400 (a token from another mint or unit, too little after the fee, not decodable, or refused by the mint) is padded to the answer size and held until 250 ms after the payment was refused, as an answer is held from when it was paid. Before, it went at once, small. Fail-first, `test/review-dec2-search.test.ts` on 08876a5: "token at another mint: 400, 31 bytes after 2 ms". The headers still differ. Through OHTTP they travel inside the encapsulated response, which the gateway pads (PADMÉ: at 256 KiB, to a multiple of 8 KiB), so the relay does not see the difference.

What no client sends is refused at once and small since the third round (finding 7): a malformed body, a lookup with no token (402, with its NUT-18 payment request), and a refused token on a body of another size. The second round padded and held all of these too, so anyone could have a node send 256 KiB for about 200 bytes, free, and hold it in memory meanwhile. Fail-first, `test/review-dec3-search.test.ts` on 02c3595: "no body: 20 requests of 191 B -> "HTTP/1.1 400 Bad Request", 5248680 B back (1374x); no token: 20 requests of 213 B -> "HTTP/1.1 402 Payment Required", 5250780 B back (1233x) (a paid lookup: 12.8x). 200 unpaid requests pending at once held 40.0 MiB in the node". Now each is 2x, and none is held. A node also holds at most 64 paid lookups at once (`maxHeld`, `DEFAULT_MAX_HELD`: 16 MiB of answers). Past that it refuses at once with a small 503, before it redeems the token, and the client takes the token back. Fail-first, `test/dsearch-refusals.test.ts` on 02c3595, with `maxHeld` 1: "second lookup: 200, 262144 bytes after 1532 ms".

Since the fourth round (finding 5), only a paid lookup takes one of those places. A token that does not decode is refused at once and small. A refusal that is held (its token decodes, but is of another mint or unit, too little, or refused by the mint) takes no place, and its padding is made only when it leaves, so a refusal waiting holds no answer in memory. In the third round every lookup with any `X-Cashu` took a place before its token was looked at, and refusals held theirs. So 64 requests with a junk token every 250 ms turned every paid lookup away with a 503, for free. The client then turned the node away and paid a take-back. Done to every node but one, that sends every search to the one. Fail-first, `test/review-dec4-search.test.ts` on 0033b4e: "64 lookups with a junk token (nothing paid, no mint asked) held all 64 places for the hold; the honest, paid search then failed … The junk lookups got 16795776 B back for 1324992 B sent (12.7x, free)"; `test/dsearch-refusals.test.ts`: "junk token: 503, 41 bytes after 1 ms", and a paid lookup turned away (503) while a refusal was held. Taking a place now costs a payment. Lookups paid at the same moment can pass the check together, so a node can hold a few more than 64, all paid.

**Smaller fixes from the same review.**

- A node fills an answer for at most 100 results, so the client asks for no more. Before, a search for 150 results got an honest node flagged as a liar after it was paid (finding 14; fail-first: "search('art', 150): no node answered for 1 word(s) with a valid proof").
- Every number in an answer (a slot, a segment, an index) must be a safe integer. Before, a document sent under its slot as a string ("5") passed the check, so the publisher was blamed and the search failed with no other node tried (finding 20; fail-first: "the search failed, blaming the publisher"). Now the node is caught. (A piece's part number is read from its proven record, not from the answer.)
- Every lookup's body is 20 KiB (`LOOKUP_BYTES`, in UTF-8 as sent): room for the longest the client sends, 32 words of 100 letters at up to 3 bytes each, twice over (as terms and as words). At first, bodies were padded by JavaScript string length, so a search in Cyrillic or Japanese was a few bytes longer than one in Latin letters (finding 19; fail-first: "request bodies in bytes: {"privet mir":2048,"привет мир":2066,"日本語の動画":2072}"). Then they were padded to a multiple of 2,048 bytes in UTF-8, so a long query still went as 4,096 or more (second round, finding 13; fail-first, `test/review-dec2-search.test.ts` on 08876a5: "request bodies in bytes: {"fractal":2048,"東京の夜景をドローンで撮":4096}"). One size costs 18 KB more upload per search, against a 256 KiB answer. Refusing longer queries on the client would have kept 2 KiB, but refused some searches in scripts of 3 bytes a letter.
- A node that takes the payment and then refuses (any answer that is not 2xx) is caught, so it is not paid again. The client takes the token back. If the mint says (NUT-07) the token is spent, and the take-back was not carried out, the node redeemed it, and the client flags it. Before (second round, finding 9), that node was asked first, and paid, on every search. Fail-first, `test/review-dec2-search.test.ts` on 08876a5: "five searches paid the node that keeps each token and answers 500 5 times (never flagged: none; the wallet tried 5 take-backs, each failed)". The same holds for pack requests. Flags last as long as the client.
- If the mint cannot settle the take-back (out of reach, or it cannot tell whether it carried it out), the node is not caught. The token is set aside and taken back 2, 10, 30, 60 and 120 s later, apart from any search, while it stays unsettled. A later "spent" never blames the node: it may be the first take-back's own, carried out with its answer lost. A stored wallet also keeps that take-back for "Take it back" (`ViewerWallet.pay`'s new `takeBack` tells the cases apart: back, spent, unsure; an `unsure` that is `idle` is known to have done nothing). Before (third round, finding 5, since the second round), any failed take-back caught the node and dropped the token. Fail-first, `test/review-dec3-search.test.ts` on 02c3595: "the node was caught ("took the payment and refused the request (HTTP 503): the token could not be taken back") though its token is still UNSPENT at the mint (it never redeemed it)"; and `test/dsearch-refusals.test.ts`: the token taken back 2 s after the mint answers again, the node not caught.
- A node that refuses a paid request, inside its encrypted answer, is asked after the others for 30 s, doubling each time to at most 32 minutes, for the rest of the session (as the player does with seeders). Before (third round, finding 11), a node that refused without redeeming was asked first on every search: each time two swaps' fees, a second lookup the relay saw, and the words to two nodes. Fail-first, `test/review-dec3-search.test.ts` on 02c3595: "5 searches asked the node that always refuses 5 times … the wallet paid 10 sat beyond what reached the node that answered". Now it is asked once. When no other node answers, it is still asked.
- **A request that gets no answer changes nothing the relay can see in later searches** (fourth round, finding 7). The relay can make any one request fail, so in the third round, when a fetch threw, it could turn that node away for this one session. Each later search then asked in an order no other session used, for up to 32 minutes. The relay could read that mark again after the device's address changed. Fail-first, `test/review-dec4-search.test.ts` on 0033b4e: "after the relay dropped one request to X (its token taken back: nothing lost), this session's next searches went first to ["http://y.invalid","http://y.invalid","http://y.invalid"], every other session's to ["http://x.invalid","http://x.invalid","http://x.invalid"]". The rule now: **only what the relay cannot bring about alone changes later searches.** That is a refusal inside the node's encrypted answer, or the mint's word on the token. On no answer, the client takes the token back:
  - **Back** (the node never redeemed it): nothing more. Later searches ask the node first, as every session does, each with a new token. Fail-first, `test/dsearch-refusals.test.ts` on 0033b4e: a node whose every lookup was lost was asked once and then after the other (order 0,1,1,1,…).
  - **No token goes twice.** In the fourth round an unspent token went with the node's next lookups, up to 3 (`KEEP_SENDS`), to save the take-back's fee. A node that neither redeemed it nor answered could then link those lookups' words to one session, and could do so on purpose. Privacy wins over cost, so that is gone: the token is taken back and the fee paid. Fail-first, `test/dsearch-refusals.test.ts` on 99b31f3: five searches with node 0's lookups lost sent it 2 tokens, 3 of them again ("sentTwice: 3, tokensToSilent: 2"; now 0 and 5).
  - **The cost, plainly:** a node that never answers costs a take-back fee on each search that asks it, until its offer expires. (A node's offer, kind 10069, is replaceable and carries no expiry today: the cost lasts as long as the offer is listed.) Measured on the test mint (`input_fee_ppk` 100, lookups of 1 sat), same test: 5 searches cost 20 sat with node 0 silent, 14 sat with every lookup answered, 1.2 sat more a search. The relay sees nothing new: the order is the same, and a token's presence and value are padded inside the request.
  - **Spent or PENDING:** the node may have kept it. At the second such token in a session (`KEPT_TOKENS`), the node is caught (finding 12). Before, a node that redeemed every token and closed the connection was never caught. It was paid each time its back-off ended: "in an hour of a search a minute, the node that redeems each token and never answers was paid 7 times (caught: never)". Now it is paid twice. A relay can still get an honest node caught in one session, but only by passing two of its lookups (the node is paid for both) and dropping the answers. Dropping a request alone no longer changes anything.
  - **Not settled** (the mint does not answer, or cannot tell whether it carried the take-back out): set aside and tried again, as after a refusal.
  - The same holds for a node's free info page, which says which packs it holds and is fetched once per session. If it got no answer, the third round took the node to hold nothing, and the session never asked it again: the same kind of mark, set at the session's start. Now the node is taken at its offer's word, as holding every pack. Fail-first, `test/dsearch-refusals.test.ts` on 0033b4e: with the info request to node 0 dropped, no lookup went to node 0.
- **A token PENDING** at the mint after a node had it is in a payment (a melt) the node started. It counts as kept (above) and is checked again at 2, 10, 30, 60 and 120 s. If it is spent in the end after a refusal, the node is caught, as if the token had been spent at once. If it comes back, it is not counted. Before, a node that refused while its own redeem was PENDING was never blamed: the PENDING take-back was taken for the mint's not answering. Fail-first, `test/dsearch-refusals.test.ts` on 0033b4e: "caught once its PENDING token was spent" and "caught at the second" failed. The client reads this from the seeder work's flags on `takeBack`'s `unsure` (branch `tseed`, 00eb72a): `pending` (an input is PENDING), `idle` (this take-back did nothing) and `noRoom` (no room in the store to write it down, so it stopped before the mint). `src/lib/viewer-wallet.ts` is as on `tseed`: search adds nothing to it.
- **One lookup forwarded twice** by the relay no longer gets an honest node caught (round 5, 2026-12-24): the node's gateway refuses the repeat. See "A relay cannot use one request twice" in [TUBE.md](TUBE.md). Test: `test/review-dec5-search.test.ts`.
- While a PENDING token is checked again, a later "spent" is the node's unless a take-back between may have done it. One the mint could not settle may have, so the node is not caught. One that is `idle` (refused with nothing signed, PENDING again, or stopped before the mint) cannot have, so it is. Before, any take-back between that failed cleared the node. Fail-first, `test/dsearch-refusals.test.ts` on 9d3ae3a (707d1c1 merged with `tseed`): "a take-back that did nothing cannot have spent it: the node did" failed; the case of a take-back the mint could not settle passed before and after.
- Tokens set aside to be taken back again live in the client's memory only. They are not written to the wallet's store, so a page closed first loses them, each worth a lookup's price. (A take-back the mint could not settle is also in a stored wallet's own record, for "Take it back".)
- A node whose offer names another mint, or another unit, is not asked at all: it would read the words, then refuse the token. Fail-first, `test/dsearch-refusals.test.ts` on 02c3595: "no lookup (no words, no token) went to the node of another mint" failed.
- The manifest is version 3 since the third round, for the shards' largest header (`ShardRef[7]`) and tokenizer `ppk-tokens-3`, both added in the second round. The client reads only that version with that tokenizer. Of another, it stops and says the index was built by another version; it catches no node and blames no publisher. An update starts only from such an index; from another it asks for a fresh build. Before, both stayed at version 2. An update built on an earlier build would have kept that build's segments, tokenized another way or without the largest header, and the client would have blamed the publisher. Fail-first, `test/dsearch-refusals.test.ts` on 02c3595: the v2 and `ppk-tokens-2` manifests were read and their search sent ("no node answered for 1 word(s) with a valid proof"), and the update was built.

**Time.** A node takes longer to fill an answer for very common words, and the relay sees when the answer leaves. So the node holds every answer until 250 ms after it was paid for (`answerMs`, default `DEFAULT_ANSWER_MS`). That is above every fill time measured at the default answer size but one, on a loaded machine (below), and it adds up to that much to each search.

Before (finding 13), the hold started when the request arrived, before the node redeemed the token at the mint. A mint 300 ms away used the whole hold up, and the fill time showed again. Fail-first, `test/review-dec-search.test.ts` on bc8c8e1, with the mint 300 ms away: "rare 363 ms, common 377 ms". Timed from the node's swap at the mint, those answers took 9 to 14 ms for a rare word and 26 to 39 ms for five common words. Now they take 258 to 266 ms for both, with the mint near or far. The mint's time does not depend on the words; it is now added to each search (20 to 30 ms with the local test mint) instead of hidden in the hold. The review's test compared medians of five within 8 ms. On this loaded machine the shared test mint's own swap time varied by up to 160 ms, so the test sometimes failed on that alone, with rare words slower than common ones as often as not. It now measures what the relay can learn, in 15 pairs of a rare and a common search, interleaved (which goes first alternating), with the mint near and 300 ms away:

1. the node's time from taking the payment (where the hold starts) to the end of its answer, on the clock the test, the node and the mint's proxy share, must not depend on the words: no gap of 5 ms or more is shown between the fastest of each kind, and no shift of more than 5 ms between the two (below);
2. the mint cannot tell the searches apart: the node's one swap per search asks the same of it every time (the same fields, numbers of inputs and outputs, and amount);
3. as the relay times the answers, no shift is shown of more than 5 ms plus twice the typical paired difference of the mint's own swap times in the same run.

"Shown" is weighed against the run's own noise. With no word effect, swapping the rare and the common search within a pair is as likely as not (which went first alternates), so each statistic is compared with what the 2^15 swaps give. The shift is the Hodges-Lehmann estimate of the paired differences with its exact 99% interval (Wilcoxon signed-rank); it is shown only if the whole interval is beyond the margin. The gap between the fastest searches of each kind is shown only if fewer than 0.5% of the swaps give one as large. Load only adds time, so the fastest searches are where a cost that depends on the words shows.

That version of the test (comparing medians, and timing from the end of the swap) passed 5 runs of 5 at load average 15 to 17, and failed 3 of 3 on bc8c8e1. Then it failed once in a full-suite run: with the mint near, three common searches took 291 to 350 ms after the swap, against 257 to 280 for rare ones, and the median paired difference was 6.1 ms. Nothing after the hold depends on the words. Measured by instrumenting the node (2026-12-24, at load average 27): headers left 0.6 ms after the hold and the body 0.3 ms later for both words, with no garbage collection after the hold in 60 searches; from taking the payment to the answer's end took 253.2 ms for a rare word and 253.0 ms for common words (median). What varied was the node's own work between the end of its swap and taking the payment: 10 to 124 ms, the same 9.5 ms of CPU for both words (9.6 and 9.4 ms on the main thread, no GC), waiting for a loaded CPU. Its median was 4 to 9 ms higher for common words in two runs and 4 ms lower in a third: noise. Still, the node now encodes its answer and waits for its writes to reach the disk before the hold, so only the bytes are sent after it (encoding 256 KiB takes longer for some scripts than for others).

With four CPU-bound processes beside the usual load (load average 23 to 28 on 16 cores) the new test passed 5 runs of 5. The node's time from payment to answer was mostly 251 to 260 ms for both words; the largest shift was 1.0 ms, and every 99% interval reached within 10 ms of zero. Under the same load it failed 3 runs of 3 on bc8c8e1 (the same one-line `paid` call added there, to time from the same point). With the mint 300 ms away a rare word took 1 to 97 ms after the payment and the common words 27 to 218 ms. The fastest of each were 25 to 29 ms apart (p 0.0001), and the shift was 51 to 96 ms (99% intervals from 30 ms up). Timed from the end of the swap, as before, it lost that power under this load: the node's payment work hid the fill, and one of 3 runs on bc8c8e1 passed (gap 23.7 ms, p 0.03; interval from -3.9 ms).

**What the relay learns now.** One request of one size and one answer of one size per search, leaving about 250 ms after the payment: that a search was made, and when. Not how common the words are. A second request is rare: a node failed or was caught, or said the words' headers do not fit and that was not certain (above). The label says so: "…The relay, which knows your address, sees requests and answers of one fixed size, one of each per search: that you searched, and when, not how common your words are. A second (rare) shows it that a node failed or lied, or that your words were too common for one answer…". It also says that the second node learns the words. Fail-first, `test/dsearch-privacy.test.ts` on main: "every answer is the same size" failed with "answer sizes the relay saw: rare 34848, common 67616"; "every answer leaves the node no sooner than its fixed time" failed with "\"sierpinski\": answered after 36 ms (fixed time: none)". Both pass now.

**What it costs.** Measured offline over each catalogue's 60 queries (`scripts/bench-dsearch.ts`, "answers"): each query's one answer filled at four sizes, the client's check of it (the fill again), and what the client proves from it. "Before" is the size class the old answer had, computed from the same index: each word's whole entry and the events ranking needed, rounded up to a power of two. Measured again on 2026-12-24 after the review's second round, from fresh builds, at load average 9 to 12 on 16 cores. The second round does not change the fill: 08876a5, before it, gives the same at 10k. The table measured earlier that day did not reproduce at 10k and 100k (it had 59 and 56 searches complete at 256 KiB, and 99.5% and 94.8% proven). A fresh build on 8241209, the commit it was measured for, also gives 57 complete at 10k, so it was measured on code before that commit's final state. 1M reproduces exactly. The numbers below replace it.

| | 10k videos | 100k | 1M |
|---|---|---|---|
| Before: answer size class, median / 90th percentile / largest | 32 KiB / 256 KiB / 256 KiB | 128 KiB / 512 KiB / 1 MiB | 512 KiB / 4 MiB / 4 MiB |
| Now: every answer | 256 KiB | 256 KiB | 256 KiB |
| Searches complete (all 20 results proven), at 64 / 128 / **256** / 512 KiB | 52 / 55 / **57** / 60 of 60 | 44 / 45 / **51** / 56 | 40 / 44 / **47** / 53 |
| Results shown that are proven, at 256 KiB | 98.6% | 85.1% | 87.4% |
| Searches whose headers alone did not fit (`over`), at any size | 0 | 0 | 0 |
| Node time to fill an answer at 256 KiB: median / 90th percentile / largest | 0.5 / 2.9 / 7 ms | 0.7 / 8.8 / 18 ms | 1.1 / 13 / 20 ms |
| Client time to check it (the fill again, proofs not counted): median / 90th percentile / largest | 0.3 / 2.3 / 5 ms | 0.5 / 7.9 / 13 ms | 0.7 / 13 / 19 ms |
| Left unused at the end of an answer not complete, at 256 KiB: median / most | 0.6% / 0.8% (3 answers) | 0.8% / 1.6% (9) | 0.6% / 2.0% (13) |
| Pieces in an answer at 256 KiB: median / most | 0 / 6 | 1 / 32 | 1 / 42 |
| Manifest (each shard's largest record and largest header added: about 5%) | 41 KB | 315 KB | 2.69 MB |

So one size costs bandwidth at small catalogues and saves it at large ones: 8 times the old median at 10k, twice at 100k, half at 1M (and a sixteenth of the old 90th percentile there). 256 KiB proves every result for 57 of 60 searches at 10k, 51 at 100k and 47 at 1M. The first measurement, on a machine loaded with other work (load average 23 to 40), had fill times up to 308 ms; this one, at most 20 ms (69 ms at 1M at 128 KiB). Both are below the 250 ms hold but for that one.

**What it does not do.**

- Searches of several very common words may not fit: the answer fills with pieces before it finds enough documents having all the words. The client shows what it found and says how many results are proven; at 1M, 13 of 60 searches were partial at 256 KiB.
- Two words both common in titles, or a word repeated ("sout sout"), need many events. The index does not record word order, so only the events can rule out the phrase bonus. The old answer had the same problem; it sent at most 80 events, and `full` still stops at 80 and is approximate past that.
- The 250 ms hold hides fill times below it, not above. A node working harder than that (a larger answer size, a slower machine) shows it.
- An honest `over` that the manifest cannot settle costs a second lookup, which the relay sees and which shows a second node the words (above).
- A publisher could understate a piece's OR in a header, and a client that never fetched that piece would not notice. Anyone who rebuilds the index from the same events would, since the build is deterministic. A publisher that understates a shard's largest record is caught when a larger record from that shard reaches a client; until then an honest node can look as if it left out an item that in fact did not fit.
- The client's check ties node and client to one fill: a node that fills answers another way is refused, so changing the fill is a change for both, as a change of format would be.
- A request with a token that is refused still gets 256 KiB for 20 KiB, as a paid lookup does (12.8x), unpaid. That keeps an honest client's refused payment from showing at the relay. Through a relay the node cannot tell senders apart, so it cannot limit them one by one; at most 64 lookups are held at once.
- A node at its 64 held paid lookups refuses at once and small, so the relay sees that it was busy. The client asks the next node. Filling the places costs 64 lookups' payments every 250 ms.
- A relay can get a node caught in one session by dropping two of its answers after the node was paid for them. That changes which nodes the session asks, a mark it can read later. It costs the viewer two payments to that node. Dropping requests alone leaves no mark.
- A node that never answers costs a take-back fee on each search that asks it, until its offer expires (offers carry no expiry today), and each such search also goes to a second node, which then sees the words too. A back-off would cut both, but no answer is something the relay can cause, so a back-off on it is a mark the relay sets.
- A video over 4,096 terms cannot be found by its longest prefixes.
- Events and pieces travel as base64 inside JSON. A binary answer would hold about a third more in the same size.

## Threat model: who learns what

### Each party alone

| Party | Sees | Does not see |
|---|---|---|
| **Search node** (`query`) | The words of each search, its results, when. Tokens that link nothing (tested). In `bucket`, the shards, and from them the words. | The address (OHTTP). Who paid. Anything tying two searches together but their words and their timing. |
| **OHTTP relay** | The searcher's address, which node (gateway), how many requests, their padded sizes, when. | Words, shards, tokens, results. |
| **Mint** (through its own gateway) | Each swap the searcher's wallet makes to pay, and the node redeeming that token moments later: "someone paid node N, now". | The address. The words. Which searcher (fresh proofs, no DLEQ). |
| **Funding host** | Which nodes hold which packs; their check results; what it pays them. | Anything about searches, unless it also runs a node or a relay. |
| **Publisher** | Nothing about searches. It chooses what is indexed: leaving a creator out shows in the `sources` digest when anyone rebuilds from the same events; indexing a video under words its event does not contain is caught by the client. | – |
| **Nostr relays** | Node offers and index commitments are fetched with the same request by everyone. Watching a result then asks for that video's comments and offers (TUBE.md, "What each party still learns", 5). Since 2026-12-23 through OHTTP and a gateway beside the relay, so without the address (TUBE.md, "Nostr relays through OHTTP"). | The address (with network privacy on). |

### Colluding parties

| Together | What they learn | Measured |
|---|---|---|
| **Relay + node** (one operator, or two that share logs) | The address joined to the words, by timing: the relay knows when it forwarded each request to the node's gateway, the node when it arrived. | Every search, in `test/dsearch-routes.test.ts`. Under load, joining in arrival order was right for 99 to 100% of searches at up to 400 a second (`scripts/dsearch-timing.ts`, below). |
| **Node + mint** | Nothing more: the token's proofs carry no DLEQ, so the swap that made them cannot be told. | `test/dsearch-linkability.test.ts` (tokens that keep DLEQ do link, as the test's control shows). |
| **Node + key server** | Which result was then watched, by timing: a search for "piano lesson" answered at *t*, keys for one of its results bought from *t* + 5 s. In a crowd this is a guess, with few searchers a near-certainty. | Not identifiers, so not in the linkability model; same situation as the key server's own timing (TUBE.md, 3). |
| **Node + Nostr relay** | Which result was then watched, by timing: the Nostr relay sees a result's comments asked for seconds after the node answered. Until 2026-12-23 it also saw the address, over WebSocket; Nostr reads now go through OHTTP, so neither has it. | Not measured. This is why a search node must never run a Nostr gateway (TUBE.md, "Nostr relays through OHTTP"): it would be this pair in one party. |
| **Relay + mint** | Nothing about searches: the relay already knows the address and the timing. | – |
| **Funder + node or relay** | As that node or relay. A funder running its own nodes and relays is an operator like any other: the routes keep its relay and its node apart only if it says they are one operator, or they share a host. | – |
| **Node + the searcher's ISP** | The ISP sees traffic to the relay with timing; the node sees the words with timing: the same join as relay + node, less precise. | Not measured. |

## The OHTTP baseline in depth

### a. What the node learns from the query, and what links one searcher's queries

The node reads the words (normalised: lower case, accents removed, sorted, tags marked), and the results it sends back. Before this round it also got the query as typed, with its capitals, spacing and punctuation, which is a fingerprint; now two ways of typing the same search send the same bytes (tested).

Can it tie one searcher's searches together, or to what they watch next?

| Link | Can the node use it? | Why |
|---|---|---|
| **Payment token** | No | A fresh token per request, without DLEQ proofs: the node and the mint together cannot tell which swap made it (`test/dsearch-linkability.test.ts`). A token reused, or one keeping its DLEQ, would link; the test's control shows the model catches that. |
| **The connection** | No | Each request is its own OHTTP message with a fresh HPKE context; the relay's connections to the gateway carry everyone's requests. |
| **A session** | Barely | A session's first search also fetches the manifest and the node's info page (free, the same for everyone), so the node can see that a session began. Nothing in it ties that session to a later one. |
| **Shared rare words** | Yes | A search refined ("sourdough", then "sourdough bread") shares a word nobody else searched. In the collusion test, the node alone linked exactly that pair. Spreading searches over nodes (`spread`) leaves each node fewer of one person's searches to link. |
| **Timing** | Yes, at a quiet node | Two searches a minute apart, when nobody else searched, are probably one person's. A busy node blurs this. Not modelled as identifiers. |
| **Order of shard fetches** (`bucket`) | No longer | It followed the words' order and the results' ranking; shards are now fetched in number order. |
| **Shards not fetched** (`bucket`) | No longer | A shard cached from an earlier search was not fetched again, so a search's requests showed what that session had fetched before. Shards are now fetched afresh for each search. |
| **Later key purchases** | Only with others | The node alone never sees a purchase. With the key server, or with the Nostr relay, timing ties a search to the viewing that follows (above). |

### b. Relay and node colluding: does spreading help?

Measured with the linkability model (`test/dsearch-routes.test.ts`). Three operators, A, B and C, each run a node and a relay, each on its own address. Three devices ("me" and two others) each make six searches in `query` mode, each device from its own address. Each relay records the address of each request and when it came, each node the words and when they came. A colluding relay and node join their records by timing. The test checks the join against the truth: it was never wrong.

"Exposed" means the address joined to the words, for one of "me"'s six searches. "Pairs linked" counts pairs of "me"'s searches that a party can tie together, by the address or by a word only "me" searched.

| Routes | Exposed to one operator (worst) | Exposed to two colluding operators (AB, AC, BC) | Pairs linked by relay A, B, C | Pairs linked by node A, B, C |
|---|---|---|---|---|
| One operator's relay and node (nothing prevented it before this round) | **6 of 6** | 6, 6, 0 | 15, 0, 0 | 1, 0, 0 |
| A fixed pair: relay A, node B | 0 | 6, 0, 0 | 15, 0, 0 | 0, 1, 0 |
| `guard`: one relay per session, node per search | 0 | 3, 3, 0 | 15, 0, 0 | 0, 0, 0 |
| `spread`: both per search | 0 | 3, 2, 1 | 6, 3, 0 | 0, 0, 1 |

What it shows:
- **Separating operators is what matters.** With one operator at both ends, every search is exposed and linked. With two, none is, unless they collude.
- **Spreading divides the exposure; it does not remove it.** Against two colluding operators, a fixed pair exposes all or nothing, and `guard` and `spread` expose part. In expectation, with a fraction *f* of operators colluding, about *f*² of searches are exposed whichever way routes are chosen. `guard` concentrates the risk: if the guard relay is honest, nothing is ever exposed. `spread` gives every colluding pair a sample of everyone's searches.
- **A relay links everything it carries by address.** It cannot read the words, but under `guard` it knows that this address searched six times. `spread` cuts that to each relay's share.
- **The default is `guard`.** Most searchers are then never exposed. A colluding pair gets all of one guard's users' searches to the nodes it runs, and nothing from anyone else.

### c. Search nodes relaying for each other

No separate relay operator is needed: a node can run a relay too (`relay` option). Its offer names the relay (`["relay", <url>]`), which runs on the node's own address and connects to gateways from it. Tested: through node A's relay, node B read the words and never saw the address, and relay A saw the address and none of the words.

**The route must use two operators.** A node that relays to itself, or to a node it colludes with, is the relay-and-node case above. The client checks what it can (`sameOperator`): the same key, a declared family (`["family", <pubkey>, …]`, like Tor's MyFamily), or the same host. When only such a route exists, it sends nothing, not even directly (tested). What it cannot catch is an operator that hides: two keys, two hosts, no family. Against that, only spreading over many independent operators helps, and the table above shows how much it helps.

**How relays are paid, without the payment linking anything.** Three ways were weighed:

| | How | What it reveals | Verdict |
|---|---|---|---|
| **Nodes pay relays** (built and tested, but no program calls `settleRelays` by itself yet, and what is owed is in memory only) | The node's gateway tells it which relay each request came through (`X-PPK-Via`: the relay's address, its TCP peer, which the node sees anyway, with a secret so a client cannot write it). Each paid request credits that relay a share of the price (`relayShare`, default 0.2). `settleRelays` pays each relay owed at least 1 sat, by channel, in a batch (hourly, say). A relay whose channel the node's purse cannot fund now (`ShortOfFunds`) is logged and skipped, its amount kept for the next batch; the others are paid. | Nothing from the searcher: the relay is paid by the node, out of the node's own wallet, in batches unrelated to any one search (tested: the settlement carries none of the searcher's tokens, words or address). The mint sees node B pay node A a sum per hour. | Chosen. No extra mint operation per search; the relay forwards junk for nothing (only paid requests count); a replayed request carries a spent token, so it is refused and not counted. |
| The searcher pays the relay | A second fresh token per request, in the outer request to the relay | Nothing new to the relay (it has the address already). The mint sees two swaps per search and both redemptions, and can pair them by timing; it would then also need the relay and the node to make anything of it. | Works, but doubles the mint's work and the fees per search. |
| A channel to the relay | The searcher opens a payment channel with the relay | The channel is a long-lived identifier: it links the searcher across addresses (home, work, phone) | Rejected |

`test/dsearch-routes.test.ts` runs the chosen way end to end: three searches through relay A to node B, B owes A 3 sat at a share of 0.5, pays it in one channel payment, and A's records of the settlement contain nothing of the searcher.

### d. Timing, when one operator runs both

`scripts/dsearch-timing.ts`: 32 searchers, each from its own address, search through one relay to one node at random (Poisson) times; nodes charging nothing, so each search is one request; an index of 2,000 videos. Two passive joins: each node request to the latest relay request that arrived before it, and the *n*-th node request to the *n*-th relay request (the relay forwards in the order requests arrive).

| Searches per second at the node | Searches | Right: latest arrival before | Right: in order | Relay arrival to node arrival, median |
|---|---|---|---|---|
| 1 | 40 | 100% | 100% | 0.95 ms |
| 10 | 100 | 96.0% | 100% | 0.99 ms |
| 100 | 1,000 | 91.6% | 100% | 0.65 ms |
| 400 | 2,000 | 72.3% | 99.1% | 0.60 ms |

A crowd does not hide anyone from a relay and node that collude. The relay forwards at once and the hop takes under a millisecond, so requests reach the node in the order they reached the relay: matching them in order was right 99 to 100% of the time, even at 400 searches a second. Only the naive "latest arrival" rule gets confused by a crowd (72% at 400 a second). And this is a passive pair: a relay that wanted certainty could simply forward to its partner one request at a time. The only defences are not letting one operator hold both ends (built), or more hops with mixing, as mixnets do.

**Mixnets, for comparison only.** Loopix (USENIX Security 2017) sends each message through several mix nodes, each holding it for a random, exponentially distributed delay, and every client sends cover traffic at a steady rate, so even an observer of the whole network cannot match what goes in with what comes out. Nym is a deployed network built on that design, with mix nodes paid in its own token. Against our relay-and-node pair, a mixnet would put several independent hops and seconds of delay between the address and the words. The cost is latency, constant cover traffic (bandwidth, and battery on phones) and a separate network to depend on. OHTTP has one hop and no mixing, so it protects only against parties that do not share logs.

## Option (c): private information retrieval

PIR lets a client fetch entry *i* of a server's database without the server learning *i*. Single-server schemes based on lattices touch every byte of the database for every query, so the server's work grows with the index, and either the client downloads a "hint" first or each query carries large keys.

Nothing was written from scratch. Three existing implementations were built and run on this machine at the index's own shapes; a fourth was reviewed.

| Implementation | Kind | Maintained? | Browser client | Run here |
|---|---|---|---|---|
| [YPIR](https://github.com/menonsamir/ypir) (Menon, Wu; USENIX Security 2024), YPIR+SP mode | index PIR, no hint, no client state | research code; last change April 2025 | no (Rust, AVX-512) | yes |
| [Respire](https://github.com/AMACB/respire) (Burton, Menon, Wu; CCS 2024) | index PIR for small records, with batching | research code; last change August 2024 | no (Rust) | yes |
| [ChalametPIR](https://github.com/itzmeanjan/chalametpir) (FrodoPIR + binary fuse filter, ia.cr/2024/092) | **keyword** PIR: look up by the word itself | yes: v0.8.0, July 2025 | yes: the client builds to WebAssembly | yes |
| [Apple swift-homomorphic-encryption](https://github.com/apple/swift-homomorphic-encryption) | keyword PIR, used in production (Live Caller ID Lookup) | yes: 1.2.0, December 2026 | no (Swift) | no: no Swift toolchain here; reviewed only |

Measured on an AMD Ryzen 7 9800X3D (8 cores, 16 threads) shared with other work: the load average was 16 to 38 throughout, so every time below is an upper bound. Harnesses and raw results are outside the repository (a Rust harness for ChalametPIR, the authors' own binaries for YPIR and Respire); the commands are in "Measurements".

**Looking up a word: ChalametPIR, keyword PIR.** One key per term, a value of 256 bytes. ChalametPIR pads every value to the longest, so a term's whole entry cannot be the value (the longest is 1.8 MB at 1M videos); 256 bytes holds a word's count and about 80 of its results in rank order, which is the whole entry for most words and the first results of common ones.

| Terms | Catalogue | Server setup, per index version | Server memory | Hint (once per version, the same for every client) | Client setup | Upload per word | Download per word | Server per word | Client per word |
|---|---|---|---|---|---|---|---|---|---|
| 10,000 | (a test) | 0.4 s | 0.1 GB | 1.5 MB | 0.06 s | 51 KB | 0.9 KB | 0.15 ms | 7 ms |
| 100,000 | (a test) | 5.6 s | 1.1 GB | 1.6 MB | 0.6 s | 475 KB | 0.9 KB | 1.1 ms | 81 ms |
| 382,336 | 10,000 videos | 126 s | 4.1 GB | 1.8 MB | 2.2 s | 1.75 MB | 1.0 KB | 4.6 ms | 287 ms |
| 1,373,593 | 100,000 videos | 12.5 min | 14.5 GB | 1.8 MB | 8.7 s | 6.2 MB | 1.0 KB | 13 ms | 0.89 s |
| 2,114,533 | 1,000,000 videos | about 23 min (extrapolated) | about 22 GB | 1.8 MB | about 13 s | about 9.5 MB | 1.0 KB | about 20 ms | about 1.4 s |

Client times are native code; in a browser, through WebAssembly, expect them to be slower.

**Fetching shards or documents by number: YPIR+SP.** No hint and nothing kept per client: each query carries its own keys.

| Database | Records | Setup | Upload | Download | Server per query |
|---|---|---|---|---|---|
| Term shards, 10k videos | 200 × 64 KiB (13 MB) | 8.7 s | 487 KB | 233 KB | 207 ms |
| Term shards, 100k | 1,300 × 64 KiB (85 MB) | 7.8 s | 487 KB | 233 KB | 232 ms |
| Term shards, 1M | 10,500 × 64 KiB (688 MB) | 12.3 s | 588 KB | 233 KB | 258 ms |
| Documents, 10k | 10,000 × 2 KiB (20 MB) | 0.7 s | 588 KB | 12 KB | 20 ms |
| Documents, 100k | 100,000 × 2 KiB (205 MB) | 2.4 s | 1.39 MB | 12 KB | 41 ms |
| Documents, 1M | 1,000,000 × 2 KiB (2 GB) | 17.4 s | 7.8 MB | 12 KB | 209 ms |

(Term shards are cut into 64 KiB pieces: the largest shard, 1.95 MB at 1M, would otherwise set every record's size.)

**Small records in batches: Respire.**

| Database | Records fetched | Upload | Download | Server | Client keys, sent once |
|---|---|---|---|---|---|
| 262,144 × 256 B (64 MiB) | 1 | 2.3 KB | 2.0 KB | 0.30 s | 3.9 MB |
| 1,048,576 × 256 B (256 MiB) | 1 | 4.1 KB | 2.0 KB | 0.61 s | 3.9 MB |
| 1,048,576 × 256 B (256 MiB) | 32 at once | 67 KB | 31.8 KB | 9.4 s | 4.6 MB |

What the numbers say:

1. **Looking up the words privately is practical.** With ChalametPIR the node's work per word is milliseconds, and the hint is the same for every client, so nothing ties one client's queries together. The costs are elsewhere. The upload grows with the number of terms (about 4.5 bytes per term): 1.75 MB per word at 10,000 videos, 6.2 MB at 100,000, about 9.5 MB at 1,000,000. The client's work grows too: 0.9 s per word and 8.7 s of setup at 100,000 videos, natively. And the server's setup, for each new index version, takes 2 minutes and 4 GB at 10,000 videos, 12.5 minutes and 14.5 GB at 100,000. (The prototype below measured the client's memory too: it holds 3.1 GB at 10,000 videos and 11.0 GB at 100,000, which rules out browsers.)
2. **Fetching the results privately is not.** Once the client knows the result numbers, fetching their signed events from a node in the clear gives the words away (the document shards alone do, above). By PIR it costs one query per result: 20 results at 1M videos is 156 MB of upload and 4 s of server time with YPIR+SP. Respire batches 32 records for 67 KB, but at 9.4 s of server time for 256 MB of 256-byte records, and video events are about 1.3 KB each.
3. **A hybrid would avoid fetching results at all.** The device keeps a small card per video (number, title, creator, thumbnail hash, event id, about 100 to 150 bytes): about 1.5 MB at 10,000 videos, 15 MB at 100,000, 150 MB at 1,000,000. That is a twelfth of `full`. The words are looked up by PIR, the results ranked and shown from the cards, and a video's signed event is fetched only when it is opened, which already tells the key server and the Nostr relays. Prototyped and measured in "PIR prototype" below: one-word searches get their exact top 20; searches of two or three words, a fifth to a third of it.
4. **Keys kept per client would link queries.** Respire (like Spiral) needs the client's public keys at the server, 3.9 MB. Kept between queries, they tie together everything that client asks; sent with every query, they cost 3.9 MB each. ChalametPIR and YPIR+SP keep nothing per client.
5. **Maintenance and browsers.** Only ChalametPIR has releases (v0.8.0, July 2025) and a client that builds to WebAssembly; it is one person's project and has not been audited. YPIR and Respire are the authors' research code, without releases. Apple's library is maintained and in production, but its server is Swift and it was not run here; no numbers are quoted for it.
6. **No in-app prototype at the time.** The node is TypeScript and every candidate's server is Rust or Swift; a node would run it beside itself. The harness above exercises the real exchange (setup, hint, query, answer, decode, values checked) at the index's shapes. A prototype followed: "PIR prototype".

## PIR prototype

Recommendation 5, built and measured: ChalametPIR (the published 0.8.0 crates) for the word lookups, in a sidecar beside a search node, and cards on the device for the results, at 10,000 and 100,000 videos. The code is on branch `pir` at e024ae9, and is not merged: nothing here uses it. It was built on the index as it was before the append-only packs and pieces (main at 726c10f); PIR's costs depend on the terms and their entries, not on how packs and pieces are laid out.

**Short answer:** it works end to end, and the node does not learn the words. The node's side is cheap: milliseconds per word. But it is not worth taking further with this library. The client keeps the scheme's public matrix in memory (3.1 GB at 10,000 videos, 11.0 GB at 100,000). A browser cannot hold it: the WebAssembly client built here is as fast per word as native code on one thread, but cannot set up past about 6,000 videos. Every word costs 1.75 MB of upload at 10,000 videos and 6.2 MB at 100,000. And with 256-byte values, a search of two or three words finds about a third of its true top 20 results at 10,000 videos, and a fifth or less at 100,000.

### What was built (branch `pir`)

| Part | Code | What it does |
|---|---|---|
| Sidecar | `pir/src/bin/server.rs` (`ppk-pir-server`) | ChalametPIR's server. The node hands it the database on stdin (one value per term), it runs the setup, returns the hint, then answers queries. Length-prefixed frames on stdin and stdout: it listens on no port. |
| Client | `pir/src/bin/client.rs` (`ppk-pir-client`) | ChalametPIR's client, for Node: setup from the hint, a query per word, the answer decoded. |
| Client for browsers | `pir/wasm`, `src/tube/dsearch/pir-wasm.ts` | The same client crate as WebAssembly (166 KB, 60 KB gzipped). It seeds the crate's default generator from the browser's `crypto.getRandomValues`. Plain exports, no wasm-bindgen; the wrapper is browser-safe. Up to about 6,000 videos (below). |
| Values, cards, the client | `src/tube/dsearch/pir.ts` | The value format and its signature, the cards, the publisher's PIR event (kind 30070), the label (`REVEALS_PIR`), and `PirSearch`: lookups paid per request, checked, ranked, shown from the cards. |
| Node side | `src/tube/dsearch/pir-node.ts` | The publisher's step (`publishPir`: sign every value, build the cards); the database built from the index the node already serves; the sidecar; the node's routes (`startPirService`); the client's engine in Node. |
| Node and relays | `node.ts` (`pir` option); `ohttp-gateway.ts`, `ohttp-relay.ts` (`maxRequest`) | Routes `/dsearch/<x>/pir/hint` and `/pir/cards` (free, the same for everyone) and `/pir/query` (paid like a lookup), and the offer tag `["pir", <index>, <hint sha256>, <price>, <unit>]`. A PIR query is megabytes, and relays and gateways take at most 1 MiB: on the branch both take a limit (default unchanged), and a node serving PIR raises its own, allowing for the OHTTP client's padding. |
| Tests | `test/dsearch-pir.test.ts` | Fail-first where behaviour was fixed or asserted: what is noted "tested" below. |
| Benchmark | `scripts/bench-pir.ts` | The synthetic catalogues of `bench-dsearch.ts`: signing, cards, recall, the sidecar's and the client's setup, memory and time per word, end to end through a relay. |

**How a search goes.**
1. The publisher, after building the index, signs every term's **value** and builds the **cards**, then signs a PIR event naming the index's manifest hash, the cards' sha256 and the signatures file's.
2. A node serving the index builds the database from the index it already holds (values are deterministic; only the signatures come from the publisher), checks the cards it rebuilds from the index's own documents against the event, and starts the sidecar. Its offer names the hint by sha256.
3. The client downloads the cards (checked against the event) and the node's hint (checked against the offer, so every client gets the same one), and sets up. It derives the scheme's public matrix from the manifest hash itself, never taking it from a node, which could otherwise try to choose a matrix with a trapdoor.
4. Per word, one query, the same size for every word, paid with a fresh token and sent through the OHTTP relay like `query`. The answer decodes to the word's value; the client checks the publisher's signature, ranks the postings and shows the results from the cards. Nothing more is fetched until a video is opened.

**A term's value** is 256 bytes (ChalametPIR pads every value to the longest): the publisher's signature (64 bytes, BIP-340, over the manifest hash, the term and the rest), then the term's entry cut to fit. That is how many videos the term is in, then as many postings as fit, best first (the term's own score, then newest), in runs of equal field bits with document numbers delta-coded: a median of 134 postings when cut at 10,000 videos, 98 at 100,000. A one-word search therefore gets its true top results exactly, however common the word; a search of several words gets what the cut lists share.

**Cards**: per video, its event id (32 bytes), thumbnail sha256 (32), creator (a number into a table of names) and title. On the synthetic catalogue that is 118 bytes a video: 1.18 MB at 10,000 videos and 11.8 MB at 100,000 (0.64 MB and 6.4 MB gzipped). Results are ranked (with the phrase bonus) and shown from them; a video's signed event is fetched only when it is opened. Thumbnails are not fetched for results: fetching one tells whoever serves it which result is on screen.

### What it reveals

| Party | Learns |
|---|---|
| Node | That a lookup was made on this index, and when, and how many in a search (about the number of words). Not the word: every query is the same size, and two queries for one word share no more than queries for two different words (tested: under 1% of elements equal either way; byte histograms uniform). |
| Relay | The address, how many lookups, each the same size (1.77 MB through the relay at 10,000 videos, 6.29 MB at 100,000). |
| Relay and node together | The address joined to the number and timing of lookups. Still not the words. |
| Nostr relays, key server | What is watched afterwards, as with every mode. |

The label the prototype shows (`REVEALS_PIR`): "Not your search words: each word is looked up by private information retrieval, so the node answering does not learn which word it was. The node and the relay (which knows your address) learn how many words you looked up, and when; every lookup is the same size. Results are shown from cards already on your device; opening one fetches its video, which tells the Nostr relays and the key server what you watch, as with any search. A node can hide a word's results (your device cannot tell that from a word not in the index), but cannot change them: each answer is signed by the index's publisher. For a common word, only its best-ranked videos are found. Prototype: the PIR library is not audited."

Two smaller leaks. The number of lookups gives away the number of words; padding every search to three lookups would hide it, at three times the upload. And the published client refuses a query when adding its marker to one of the word's three positions overflows 32 bits, although the arithmetic is modulo 2^32: about 3 queries in 512 at these sizes. Nothing is sent then, so the client draws a fresh query (tested). The cost: a query sent never has those three positions in the lowest 1/512 of values, so the server can rule out about 0.6% of words per query, about 0.01 bits.

### Integrity: what a lying node can do

The Merkle proofs of `query` cannot come with a PIR answer: a value is a cut entry, and its path to the shard's root (up to 21 × 32 bytes) would not fit. The publisher's signature takes their place, at 64 of the 256 bytes. It ties the value to the word and to the index version the client trusts (the manifest hash in the publisher's signed index event).

| A node or its sidecar… | Caught? | How |
|---|---|---|
| alters a value: adds, drops or reorders postings, changes the count | Yes | The signature fails. The node is flagged, and the word is asked of another node (tested). |
| answers with another word's value, or an older index's | Yes | The signature covers the word and the manifest hash. |
| hands some clients a hint of their own, to tell their queries apart | Yes | The hint's sha256 is in the node's signed offer, which everyone fetches with the same request; a hint that does not match is refused. |
| chooses the public matrix | Cannot | The client derives the matrix from the manifest hash. |
| serves wrong cards | Yes | sha256 in the publisher's PIR event; the node checks the cards it rebuilds before serving them. |
| spoils an answer, or refuses | **No** | ChalametPIR decodes nothing for a word not in the index and for a spoiled answer alike, so the client reports the word as absent (tested). A node can hide any word's results. Asking a second node about absent words would catch it (a lookup more, which tells neither node anything); so would a filter of the index's terms on the device (about 9 bits a term: 0.4 MB at 10,000 videos, 1.5 MB at 100,000). Neither is built. |
| spoils only the answers to a word it guesses, and watches for a reaction (a selective-failure attack) | Only if the client reacts where the node can see | After a bad answer the client never asks that node again in the session. Lookups are unlinkable (OHTTP, a fresh token each, one hint for all), so the node cannot see a client move on. A client that showed an error and let the viewer search again at the same node would tell it which word it had hit. |
| (the publisher) cuts or signs a value that does not match its index | Not by the client | Values are deterministic, so anyone who rebuilds the index can rebuild every value and check every signature, as with the index itself. |

### Measurements

The same machine, shared with other work: the load average was 10 to 50 during these runs, so times are upper bounds. Synthetic catalogues as in "Measurements", built by the same code, with the prototype's benchmark.

| | 10,000 videos | 100,000 videos |
|---|---|---|
| Terms (words and prefixes); of them whole words | 382,336; 65,543 (17%) | 1,373,593; 253,025 (18%) |
| Publisher: signing every value, building the cards | 51 s (one thread) | 185 to 228 s (two runs) |
| Signatures file (for nodes) | 24.5 MB | 87.9 MB |
| Cards (to the device, once per index version) | 1.18 MB (0.64 MB gzipped), 118 B a video | 11.8 MB (6.4 MB gzipped), 118 B a video |
| Server setup, per index version | 153 s, 4.3 GB at peak, 0.27 GB after | 14 to 15.5 min (two runs), 14.7 GB at peak, 0.96 GB after |
| Hint (once per node and index version, the same for everyone) | 1.82 MB | 1.82 MB |
| Upload per word (one query) | 1.75 MB | 6.19 MB |
| Download per word (one answer) | 1.0 KB | 1.0 KB |
| Server time per word | 5.9 ms (90th percentile 8.2) | 18 to 25 ms (two runs; 90th percentile 41) |
| Client setup | 2.6 s, 3.1 GB resident | 10.6 s, 11.0 GB resident |
| Client time per word: 16 threads / one thread (as WebAssembly in a browser) | 0.36 s / 3.4 s | 1.2 s / 11.0 s |
| Client: decoding an answer | 0.01 ms | 0.01 ms |
| End to end per word: through the relay, a fresh token from the test mint | 0.44 s (90th percentile 0.50) | 1.7 s (90th percentile 2.1) |
| First search of a session (hint, setup, self-check, lookup) | 3.3 s | 17.4 s |

Every value decoded right (16 of 16 words in the index at 10,000 videos, 19 of 19 at 100,000), and every word not in the index came back absent.

**What a viewer's device pays.** Before the first search: the cards (1.18 / 11.8 MB, or 0.64 / 6.4 MB gzipped, at 10,000 / 100,000 videos, once per index version), the node's hint (1.82 MB; it does not compress) and, in a browser, the client (60 KB gzipped). Per word: 1 sat at the prototype's price (0.1¢; as for `query`, one request), 1.77 / 6.29 MB up through the relay and 1.3 KB down, and 0.36 / 1.2 s of computing on 16 threads (3.4 / 11 s on one), while holding 3.1 / 11.0 GB of memory for the session.

**Recall**, against the full entries. It is computed offline, since values are deterministic, for 1,060 searches drawn as the benchmark draws them (one to three words from the text's own distribution, a fifth ending in a prefix); 963 of them have results in the full index at 10,000 videos, 991 at 100,000. "Recall@20" is the share of the true top 20 (ranked from the full entries, with the phrase bonus) found among the top 20 ranked from the values. With signed values (192 bytes of postings), and in brackets without signatures (256 bytes):

| | 10,000 videos | 100,000 videos |
|---|---|---|
| Terms cut | 1,157 (0.3%) [885] | 17,390 (1.3%) [12,710] |
| Searches with a cut word | 651 of 963 (68%) | 810 of 991 (82%) |
| The 10 commonest terms: videos each (median); postings kept | 7,642; 95 (1.2%) [128] | 75,041; 87 (0.1%) [117] |
| One word: recall@20 | 100% (the exact top 20, every time) [100%] | 100% [100%] |
| One word: all matches found (mean) | 55% [58%] | 35% [36%] |
| Two words: recall@20, mean (median) | 36% (15%) [39%] | 20% (0%) [23%] |
| Three words: recall@20, mean (median) | 33% (0%) [36%] | 11% (0%) [11%] |
| Searches that find nothing although the full index has results | 165 of 963 (17%) [150] | 269 of 991 (27%) [251] |

So: one word, exact; several words, poor, worse as the catalogue grows, and worst when a rare word meets a common one (recall@20 26% at 10,000 videos, 20% at 100,000), because the common word's cut list holds only its best-ranked videos, which rarely include the rare word's. The signatures cost up to 3 points of recall. Larger values would help a little and cost every value, since all are padded to the longest.

### Problems found in the published crates

1. **The client keeps the public matrix in memory**: 1,774 rows by about 1.15 columns per term, 4 bytes each. Measured: 3.1 GB at 10,000 videos, 11.0 GB at 100,000. A 32-bit WebAssembly module allocates at most 2 GiB at once (below), a phone has far less. A client could instead generate the matrix piece by piece and prepare queries in advance (FrodoPIR's offline phase), but the crate does not offer that, and adding it means changing the cryptographic code.
2. **One thread in a browser.** The crate multiplies in parallel; WebAssembly in a browser gets one thread unless the page is cross-origin isolated. On one thread a query takes 3.4 s at 10,000 videos and 11.0 s at 100,000, natively, and WebAssembly is no faster (below).
3. **Filter parameters are serialised with `usize`**: 68 bytes from a 64-bit server, while a 32-bit (WebAssembly) client expects 56 and refuses them. The prototype's WebAssembly client rewrites them (the values fit).
4. **The overflow refusal** above.
5. From reading the source, not run: the matrix's size is a 32-bit product, which overflows at about 2.42 million filter slots, about 2.15 million terms. The 1,000,000-video catalogue (2,114,533 terms) is just under it.

**Earlier figures, completed.** The table under "Option (c)" gives the server's memory, which is its peak during setup (after setup it keeps 0.27 GB at 10,000 videos, 0.96 GB at 100,000), but not the client's, which is the larger problem (1 above).

### The client as WebAssembly

Built from the same client crate and tested: it returns the same posting lists as the native client. It seeds the crate's default generator from the browser's `crypto.getRandomValues`, and the client checks before any lookup that two queries for one word differ. Timed in Node 24 and in a headless Chromium 153 (Playwright's, on `about:blank`: no server), one thread, beside the native client, on the same index and sidecar:

| Videos (terms) | 1,000 (67,603) | 5,000 (235,077) | 10,000 (382,336) | 100,000 (1,373,593) |
|---|---|---|---|---|
| Query (upload per word) | 0.33 MB | 1.10 MB | 1.75 MB | 6.19 MB |
| Matrix the client holds | 0.59 GB | 1.95 GB | 3.11 GB | 11.0 GB |
| Native, 16 threads: setup; per word | 0.4 s; 0.07 s | 1.3 s; 0.21 s | 2.6 s; 0.36 s | 10.6 s; 1.2 s |
| Native, one thread: per word | 0.58 s | 2.2 s | 3.4 s | 11.0 s |
| WebAssembly in Chromium: setup; per word | 0.9 to 1.2 s; 0.58 s | 5.0 s; 2.0 s | cannot set up | cannot set up |
| WebAssembly in Node: setup; per word | 2.8 to 3.4 s; 0.57 s | 13.4 s; 1.9 s | cannot set up | cannot set up |

Per word, WebAssembly (with SIMD) is as fast as native code on one thread. Setup is slower because V8 runs the one long setup call in its baseline compiler: with `--no-liftoff`, Node's setup at 1,000 videos falls from 2.8 s to 0.5 s. The limit is memory. The crate keeps the matrix in one allocation, and a 32-bit module cannot allocate more than 2 GiB at once (tested: 2.13 GB sets up, 3.11 GB traps). That caps a browser at about 300,000 filter slots, about 260,000 terms: some 6,000 videos of the synthetic catalogue, with prefixes. Whole words only, 100,000 videos (253,025 terms) would just fit, at about 2.1 GB of the tab's memory and about 2 s a word. A 64-bit WebAssembly build would lift the cap, but needs a nightly Rust toolchain; and 11 GB is more than a tab, or a phone, should hold.

### Is it worth taking further?

Not with ChalametPIR. The node's side is fine, but the client cannot run where search runs. It needs gigabytes of memory, which a browser cannot hold past about 6,000 videos, and seconds per word on one thread. Each word costs megabytes of upload, which every relay must also carry. And common words, which most searches contain, come back cut. What would make PIR for words worth another look:
- **A scheme whose client keeps no large matrix and sends small queries.** YPIR+SP sends 0.5 to 1.4 MB per query at these sizes and keeps no hint (above); Apple's keyword PIR is maintained and in production, but its server is Swift. Either needs each word mapped to a record number by a public hash (two or three queries per word), or a filter like ChalametPIR's.
- **Whole words only.** Only 17% of terms at 10,000 videos (18% at 100,000) are whole words; the rest are prefixes. Dropping prefixes divides the client's matrix, the upload and the server's work by about 6 (5.4 at 100,000), at the cost of prefix search for the last word typed.
- **Recall needs more than 256 bytes per word** for the common words that are searched together, and every value pays for the longest.

Until then, `full` stays the only private way to search a whole catalogue, up to about 100,000 videos (recommendation 2), and on-device search stays the default.

## Integrity

Unchanged from the first commits, and tested in `test/dsearch.test.ts`. A node can refuse, but cannot change an answer unnoticed:

- Every term entry and every document comes with a Merkle path to its shard's root in the signed manifest; an absent word is shown by its two neighbours, adjacent in the sorted shard. Caught and tested: a node that drops a creator's videos from its entries, says a word is in no video, adds a video of its own, or answers from an older index. The client flags it, never asks it again, and gets the honest answer from another node.
- A `query` answer's pieces are checked too: each is the record right after its word's header, and says exactly what the header says of it. And the whole answer must be the one the node's fill gives over what was sent, byte for byte, so a node that leaves out what it had room for, sends other records in its place, reorders them or pads inside its JSON is caught (above, [`query`, one answer size](#query-one-answer-size)). The client ranks anyway.
- The publisher is checked too: every result is a validly signed video event, and each looked-up word's entry must say exactly what the event says. A publisher that indexes a video under words its creator never signed is refused.
- The index is deterministic: anyone can rebuild it from the same events and compare the manifest hash. Leaving a creator out changes the `sources` digest.
- `full` checks each pack's hash and each shard's hash within it.

What the Merkle checks cannot give: **completeness of the catalogue** (the publisher chooses which events to index; the client can trust several publishers, or rebuild) and **availability** (below).

## Availability, Sybil and lazy nodes

- **Availability.** Each pack is placed with several nodes; the client tries the next node holding it when one refuses, fails or is caught. A node can deny service, nothing more. The funder replaces nodes that fail checks, as the backup agent does (BACKUPS.md).
- **Lazy nodes.** A node is paid for storage only for periods in which it passes a chunk check (tested: one that threw away half a pack was caught, not paid for that pack, and paid for its others). A node that keeps nothing and fetches each challenged chunk from another node on demand passes; it still serves, at its own cost, so the index stays available. A node that answers from a stale index is caught by the Merkle checks.
- **Sybil nodes.** One operator with many keys can hold many replicas. For availability this is the backups' problem (spread packs over operators, never two pieces to one key). For privacy it is worse: the routes keep apart only the operators they can recognise. Spreading reduces what a hidden operator sees to about its share squared, as measured above; it does not reduce it to zero. Real separation needs operators who are known to be separate (as Apple's iCloud Private Relay contracts separate companies for its two hops), which a permissionless network can only approximate with reputation: the site's list, follows, how long a node has been paid.

## Economics

Prices in the benchmark are 1 sat per request (lookup, document, shard or pack). At $100,000 per bitcoin, 1 sat is a tenth of a cent.

**Storage: the funder pays.** A site, feed or curator pays nodes to keep the index, at storage hosts' prices (7 to 15 sat per GB-month, BACKUPS.md), per period and only after a chunk check:

| Catalogue | Index | Three copies at 10 sat/GB-month |
|---|---|---|
| 10,000 videos | 22.2 MB | 0.7 sat a month |
| 100,000 | 197 MB | 5.9 sat a month |
| 1,000,000 | 1.83 GB | 55 sat a month (5.5¢) |

So storage costs almost nothing: 0.007 to 0.015 sat per stored MB a month. Nodes earn from searches, not from storage.

**Searches: the searcher pays the node, the node pays the relay.**

| Mode | Paid per search (10k / 100k / 1M videos) | At $100,000/BTC |
|---|---|---|
| `query` | 1 sat (one request) | 0.1¢ |
| `bucket` | median 5 / 34 / 24 sat; 90th percentile 38 / 78 / 81 | 0.5¢ to 8¢ |
| `full` | nothing per search; a whole copy costs 3 / 24 / 221 sat (one per pack), again for each new index version | up to 22¢ a copy |
| PIR (words), prototype | 1 sat per word (one request each); per word the node's work is 6 / 25 ms and the upload 1.75 / 6.2 MB, at 10k / 100k | 0.1¢ a word |

A relay earns `relayShare` (0.2) of each paid request it carried, paid by the node in hourly batches.

What a request costs the node, against 1 sat: CPU for a `query` answer is 13 ms at 10,000 videos and 90 ms at 1,000,000 (measured, nodes not charging). The node keeps only 256 shards decoded, so at 1M most lookups read a shard from its pack and rebuild its Merkle tree; a larger cache, or trees stored with the packs, should remove most of that (not measured).. At 40 sat per core-hour, 90 ms is 0.001 sat; a 256 KiB answer at $0.01 per GB is 0.003 sat. The price is set by what the market bears, not by cost.

**The mint is the limit.** Each paid request is two swaps: one by the searcher's wallet to make a fresh token, and one by the node to redeem it before answering. One Nutshell mint on SQLite does about 100 swaps a second (PERFORMANCE.md), so about 50 paid requests a second: 50 `query` searches a second, or 2 `bucket` searches. Payment also takes time: 45 to 95 ms per request in `query` (paid against free: 116 ms against 21 at 10,000 videos), and most of the `bucket` time (2.6 s paid, 0.2 s free, at 100,000). Channels would cut the mint's work, but a channel is a long-lived identifier that ties a searcher's searches together, so they are used only where identity is already known: funder to node, node to relay.

**What each payment reveals:**

| Payment | To the payee | To the mint |
|---|---|---|
| Searcher to node: a fresh token per request, no DLEQ | Nothing: not who paid, not which earlier searches (tested) | Someone swapped (without an address: the mint is reached through OHTTP), and node N redeemed about that much moments later. Per node, search volume over time. |
| Funder to node: a channel, per period, after a check | Who funds it, which it knows anyway | That this funder pays this node each period |
| Node to relay: a channel, hourly | How many paid requests it carried to that node, which it knows anyway | How much traffic relay A carried to node B each hour; nothing per search |

## Fit with Nostr

- **Everything is a signed event.** The index commitment is an addressable event (kind 30069, per publisher and index name), naming the manifest by its sha256. A node's offer is replaceable (kind 10069): URL, mint, prices, indexes served, its OHTTP gateway keys (the same `ohttp` pin tags as seeders' and storage hosts' offers, TUBE.md), its relay and its family. Both kinds are ours, not standard; if this went further they would want a NIP.
- **Discovery of nodes is private.** Every client asks relays for the same kinds (all node offers, a publisher's commitments), whatever it searches.
- **The index is built only from public NIP-71 events** and kind 0 names. Anyone can publish one; sites and curators can each publish their own, and a client can trust several and compare.
- **Against NIP-50.** A NIP-50 search tells the Nostr relay the query; until Nostr reads went through OHTTP (2026-12-23), together with the address. `query` mode tells a node the words but not the address, and the node's answer can be checked, which a relay's cannot.
- **What Nostr does not give:** the relays still see which result is opened, by its comments and offers asked for (TUBE.md, 5); since 2026-12-23 not the address, which reaches only the OHTTP relay, and since 2026-12-24 in requests and answers of one size, so the OHTTP relay cannot tell the video by its comment count either.

## Measurements

All on synthetic catalogues (`scripts/lib/dsearch-synth.ts`): really signed NIP-71 events, titles of 3 to 9 words and descriptions of 8 to 60 drawn from a Zipf vocabulary of 400,000 made-up words (s = 1.05), 4,000 tags, a creator per 20 videos. Queries are drawn the same way (popular words searched more): one, two or three words, a fifth of them ending in a prefix. One node and one relay on this machine, the client through the relay, each search paid with a fresh token from a Docker test mint. "Latency" is added to every request the client makes (50 ms: a round trip to a relay far away). The machine was shared and loaded (load average 16 to 38), so times are pessimistic.

Commands: `tsx scripts/bench-dsearch.ts --sizes 10000,100000,1000000 --latency 0,50 --queries 20` (and `--free --modes query,bucket` for nodes charging nothing; `--doc-only` for the inference from document shards alone), `tsx scripts/dsearch-timing.ts`. Results are written to `out/dsearch-bench/`.

**The index**

| | 10k videos | 100k | 1M |
|---|---|---|---|
| Terms (words and prefixes) | 382,336 | 1,373,593 | 2,114,533 |
| Term shards; size median / largest | 153; 59 / 93 KB | 1,057; 53 / 283 KB | 8,126; 42 KB / 1.95 MB |
| Document shards (128 videos, about 167 KB) | 79 | 782 | 7,813 |
| Index (terms + documents) | 22.2 MB (9.2 + 13.0) | 197 MB (66.5 + 130) | 1.83 GB (529 MB + 1.30 GB) |
| Packs of 8 MiB | 3 | 24 | 221 |
| Manifest | 37 KB | 293 KB | 2.5 MB |
| The events themselves | 12.7 MB | 127 MB | 1.27 GB |
| Build (one thread) | 4.1 s | 35.6 s | 6 min |

The largest entries are the commonest prefixes ("so", "sou", "sout": 913,000 videos, 1.8 MB at 1M). Because every term shard is padded to the largest, a term shard costs 1.95 MB to fetch at 1M although the median is 42 KB.

**Per search, through the relay** (median, with 90th percentile where it matters; 20 queries; latency 0 / 50 ms)

| | Mode | Time | Requests | Up | Down | Paid | Node CPU | Relay CPU |
|---|---|---|---|---|---|---|---|---|
| 10k | `query` | 116 / 215 ms | 1 | 2 KB | 66 KB (p90 262 KB) | 1 sat | 27 ms | 1.6 ms |
| | `bucket` | 374 / 611 ms (p90 3.0 / 4.6 s) | 5 (p90 38) | – | 0.77 MB (p90 6.4 MB) | 5 sat | 67 ms | 3.7 ms |
| | `full` | 14 / 8 ms after a sync of 22 MB in 0.8 / 0.6 s | 0 (sync: 3) | – | 0 | 0 (sync: 3 sat) | 0 (sync: 0.3 s) | 0 (sync: 42 ms) |
| | on-device, all events | 3.4 ms | 0 | – | 0 (load: 12.7 MB, 0.1 s; 141 MB of memory) | 0 | – | – |
| 100k | `query` | 161 / 250 ms | 1 | 2 KB | 262 KB (p90 524 KB) | 1 sat | 45 ms | 1.3 ms |
| | `bucket` | 2.6 / 3.8 s (p90 5.7 / 9.9 s) | 34 (p90 78) | – | 6.0 MB (p90 13.6 MB) | 34 sat | 474 ms | 24 ms |
| | `full` | 73 / 75 ms after a sync of 197 MB in 4.1 / 4.9 s | 0 (sync: 24) | – | 0 | 0 (sync: 24 sat) | 0 (sync: 2.1 s) | 0 (sync: 0.3 s) |
| | on-device, all events | 49 ms | 0 | – | 0 (load: 127 MB, 1.5 s; 763 MB) | 0 | – | – |
| 1M | `query` | 232 / 282 ms | 1 | 2 KB | 524 KB (p90 4.2 MB) | 1 sat | 108 ms | 1.9 ms |
| | `bucket` | 1.9 / 2.8 s (p90 6.6 / 9.0 s) | 24 (p90 81) | – | 6.2 MB (p90 17.6 MB) | 24 sat | 435 ms | 33 ms |
| | `full` | 99 / 91 ms after a sync of 1.83 GB in 30 / 40 s | 0 (sync: 221) | – | 0 | 0 (sync: 221 sat) | 0 (sync: 18 s) | 0 (sync: 2.3 s) |
| | on-device, all events | 502 ms | 0 | – | 0 (load: 1.27 GB, 12 s; 6.1 GB) | 0 | – | – |

With nodes charging nothing (latency 0): `query` 21 / 116 / 205 ms and `bucket` 55 / 215 / 251 ms at 10k / 100k / 1M; node CPU per `query` 13 / 46 / 90 ms. Payment is most of the difference.

Every session also fetches the manifest first: 37 KB, 293 KB or 2.5 MB, the same for everyone.

**What the node works out in `bucket` mode** (one-word searches; `inference.ts`)

| | 10k | 100k | 1M |
|---|---|---|---|
| Word identified from term shard + document shards | 24 of 26 | 29 of 31 | 32 of 32 |
| Terms in the word's term shard (median) | 2,505 | about 1,300 | 259 |
| From the document shards alone: exactly | 7 of 26 | 17 of 31 | not run |
| From the document shards alone: at most 5 candidates | 13 of 26 | 25 of 31 | not run |

**After this round (2026-12-23): append-only `full`, one-size `query`.** `tsx scripts/bench-dsearch.ts --sizes 10000,100000 --update 0.01 --latency 0,50 --queries 20`, and `--sizes 1000000 --stats-only` for the offline answers at 1M ([above](#query-one-answer-size)). The machine was more loaded than for the tables above (load average 23 to 40 on 16 cores, other work running), so compare times within these tables, not with those above: on-device search, run alongside, took 49 and 74 ms here against 3.4 and 49 ms above.

| | 10k videos | 100k |
|---|---|---|
| The whole index (`full`'s first download) | 23.0 MB, 3 packs: "Download the search index (23 MB)" | 199 MB, 24 packs: "Download the search index (199 MB)" |
| Term records that are pieces | 922 of 383,351 | 13,034 of 1,386,766 (1M: 152,122 of 2,266,655) |
| After 1% new videos (100 / 1,000), what a viewer holding the version before fetches | 290 KB, 1 pack (1.2% of the index): "Update the search index (290 KB)" | 2.7 MB, 1 pack (1.3%): "Update the search index (2.7 MB)" |
| Building that update | 0.5 s | 2.2 s |
| Manifest, fetched every session | 40 KB | 305 KB (since 2026-12-24, with each shard's largest record and largest header: 41 KB, 315 KB; 2.69 MB at 1M) |

| Per search, through the relay (median, with 90th percentile; latency 0 / 50 ms) | Mode | Time | Down | Node CPU |
|---|---|---|---|---|
| 10k | `query` | 642 / 642 ms (p90 908 / 833 ms) | 256 KiB, every search | 54 / 39 ms |
| | `full` | 75 / 25 ms (p90 284 / 537 ms), after a sync of 23 MB in 2.1 / 2.5 s; the update: 290 KB in 1.1 / 0.9 s | 0 | 0 |
| | on-device, all events | 49 ms | 0 (load: 12.7 MB in 0.8 s; 154 MB of memory) | – |
| 100k | `query` | 382 / 423 ms (p90 684 / 1,188 ms) | 256 KiB, every search | 35 / 20 ms |
| | `full` | 32 / 13 ms (p90 377 / 141 ms), after a sync of 199 MB in 13.9 / 8.1 s; the update: 2.7 MB in 3.7 / 1.9 s | 0 | 0 |
| | on-device, all events | 74 ms | 0 (load: 127 MB in 2.2 s; 800 MB) | – |

At the relay, every `query` search was 274,263 bytes in both directions together, except a session's first, which also fetched the node's info page (the same for every viewer). Before, the answer alone ranged from 16 KiB to 1 MiB at 100k. A `query` now takes at least the 250 ms hold and a payment. Every search in this run was complete: all its results proven (these 20 queries have few matches, a median of 9 and 4 results).

## Against on-device search

Today's app searches on the device, over the listings it already holds: every viewer fetches the same lists, so relays learn nothing from a search, but the search covers only what the device fetched. To search a whole catalogue on the device, the device needs the catalogue; the "on-device, all events" rows show what that costs.

| | Reveals per search | Before the first search | Per search | Covers |
|---|---|---|---|---|
| **On-device (default)** | Nothing | The listings every viewer fetches | Nothing | What the device holds |
| On-device, whole catalogue | Nothing | 12.7 MB / 127 MB / 1.27 GB of events; 141 MB / 763 MB / 6.1 GB of memory in this implementation | 3 / 49 / 502 ms | Everything |
| **`full`** | Nothing (the node learns that a copy was taken, and on an update which version was held) | 23 MB / 199 MB / 1.84 GB, 3 / 24 / 221 sat; then, per version, only what was added (290 KB / 2.7 MB after 1% new videos) | 14 / 73 / 99 ms, nothing sent | Everything |
| **`bucket`** | The words, to the node, nearly always; the address and the number of requests, to the relay | Manifest | 0.8 / 6.0 / 6.2 MB, 5 / 34 / 24 sat, 0.4 / 2.6 / 1.9 s | Everything |
| **`query`** | The words and results, to the node; the address, and that a search was made, to the relay | Manifest | 256 KiB at every size (before: 66 / 262 / 524 KB, by how common the words were), 1 sat, at least 0.25 s | Everything; for several very common words, partial results, said so |
| PIR for words + cards (prototype; 10k / 100k) | Not the words; how many lookups (about the number of words), to the node and the relay; the address, to the relay | Cards 1.2 / 11.8 MB, hint 1.8 / 1.8 MB; client setup 2.6 / 10.6 s holding 3.1 / 11.0 GB of memory | 1.75 / 6.2 MB up per word, 1 sat each; 6 / 25 ms of server time; 0.36 / 1.2 s of client time (3.4 / 11.0 s on one thread) | Everything for one word; for two or three, a third (10k) to a fifth or less (100k) of the top 20 |

`full` is on-device search with the index fetched from paid nodes. It reveals nothing more than the default, so it is the only distributed mode that could become a default under the rule that privacy comes first. Its cost is the download, which grows with the catalogue: reasonable at 10,000 videos, heavy on a phone at 100,000, impractical at 1,000,000.

## Recommendation

1. **Keep on-device search the default.** No mode here reveals less, and only `full` reveals as little. (Still so with `full` in the app: it is off until the viewer turns it on.)
2. ✅ **Build `full` next, for catalogues up to about 100,000 videos.** (Built 2026-12-23: [`full`, append-only](#full-an-index-that-grows-by-appending). Fail-first, `test/dsearch-update.test.ts` on main: "version 2 kept 0 of version 1's 5 packs" and "version 2: fetched 6 of 6 packs, 96894 of 96894 bytes (not the whole index again)"; both pass now. Measured: 23 MB and 199 MB to download at 10k and 100k videos; after 1% new videos, an update of 290 KB and 2.7 MB, one pack each; searches as fast as on-device search on the same machine.) It is the one way to search past the device's listings without telling anyone anything. Two things are needed first: an append-only layout, so a new index version adds packs instead of changing them all (document shards are ordered newest first today, so one new video shifts every shard and forces a fresh download of everything), and a way to fetch only the newest packs. Offer it as "download the search index (197 MB)", off by default because of its size, not its privacy.
3. ✅ **Keep `query` opt-in, with its label, through `guard` routes only.** (Its answers are now one size per index, 256 KiB, made of fixed-size proven pieces, and held to a fixed time; the label says what the relay learns: [`query`, one answer size](#query-one-answer-size). Fail-first, `test/dsearch-privacy.test.ts` on main: "answer sizes the relay saw: rare 34848, common 67616" and "\"sierpinski\": answered after 36 ms (fixed time: none)"; both pass now. After the December review, 2026-12-24: the client accepts only the one right answer, so a node can refuse but not choose what to leave out; a search whose headers do not fit is one lookup; the hold starts after payment. After its second round: a false `over` is caught; a node that keeps a payment and refuses is not paid again; every lookup request is one size, and every refusal is padded and held; one video adds at most 4,096 terms.) It is cheap and fast, and it reveals the words to one node that does not know who asked. It stays opt-in and labelled.
4. ✅ **Drop `bucket`.** (Done 2026-12-23: the client refuses the mode, its label is gone, the node no longer serves single shards and the benchmark no longer runs it; `inference.ts`, its test and the benchmark's offline check keep the measurement. Fail-first: `test/dsearch-privacy.test.ts`, "'bucket' is not offered", failed on main with "Missing expected exception".) It was meant to hide the words from the node; measured, the node works them out from the shards nearly every time, and it costs 5 to 34 times as much as `query` (each of those sats a separate payment, two swaps at the mint), and takes seconds. It reveals about what `query` reveals, at many times the price. Keep it in the code as the measured negative result, not as an offered mode.
5. ✅ **Prototype PIR for words, with cards on the device, at 100,000 videos.** (Done 2026-12-24 on branch `pir`, e024ae9, not merged: "PIR prototype". Fail-first, `test/dsearch-pir.test.ts` on that branch: 10,000 queries failed with "Encountered arithmetic overflow while adding the query indicator" until the client drew again; a 100,000-video query through a relay got 413 until the node's limit allowed for padding; all pass now.) **Not worth taking further with ChalametPIR.** It hides the words from the node, whose work is milliseconds a word, and a node cannot change an answer unnoticed. But the client holds 3.1 GB at 10,000 videos and 11.0 GB at 100,000, so a browser can set it up only to about 6,000 videos; it takes seconds a word on one thread and uploads 1.75 to 6.2 MB a word; and searches of several words find a fifth to a third of their top results. Look again only with a scheme whose client keeps no large matrix, over whole words only.
6. **Relays: nodes relay for each other and are paid by the node they carry to**, as built. Never one operator at both ends; the client sends nothing rather than use such a route.

## What stays open

- **The Nostr relays and the key server still see what is watched next.** A node working with either can join a search to the viewing that follows, by timing. The Nostr relays no longer see the address: since 2026-12-23 the app's reads (comments, offers, listings) and its posts go through the OHTTP relay to a gateway beside each Nostr relay (TUBE.md, "Nostr relays through OHTTP"), and `test/nostr-linkability.test.ts` shows it links nothing that reading over WebSocket did not; it is the default wherever OHTTP is on. What is left is timing and content: the filters still name the video a page is about, and with few viewers the gateway can join one page to the next by when they are read, where one connection used to join them for certain. (Since 2026-12-24 Nostr requests and answers are one size each way, posts are held at the gateway, and what a page asks no longer depends on what the device cached: TUBE.md.) A search node must never run a Nostr gateway. This is the same for on-device search: it is about watching, not searching.
- **Operators who hide.** Routes keep apart only the operators they can recognise. One operator with two keys on two hosts and no declared family defeats them; spreading lowers the exposure to roughly the square of its share.
- **A relay and a node that collude** join address to words for every search they both carry (measured: 99 to 100% at up to 400 searches a second). Only mixing hops (as in mixnets) would change that, at a cost in latency and cover traffic.
- **`query` answers are one size now** (256 KiB), so the relay no longer learns how common the words were from them, and the client accepts only the one right answer, so a node can refuse but not choose what to leave out. Left: a node that takes longer than the 250 ms hold shows it in the timing; searches of several very common words do not fit, and the client shows partial results; two words common in titles need many events, since the index does not record word order; an honest `over` that the manifest cannot settle costs a second lookup, which the relay sees; a refused token still gets 256 KiB for 20 KiB, as a paid lookup does, though what no client sends is refused small; a publisher could understate a piece's bits in its header, or a shard's largest record, which only a rebuild (or the shard) would show; answers are JSON with base64 inside, a third larger than binary. The pieces are records a PIR database could hold as they are (one value per (term, part), at most 4 KiB).
- **The mint's capacity**: two swaps per paid request. `query` at scale needs several mints, or a way to pay for several requests at once without a lasting identifier.
- **Index updates** no longer force a full new download in `full`: a viewer fetches the packs added since its version (above), plus a merged segment now and then. An update still tells the node which version the viewer held. A PIR server would still need a new setup per version (minutes, gigabytes of memory), unless it too works per segment.
- **The manifest** is 2.7 MB at 1M videos. (`query` fetches it every session; the app's `full` keeps it, and fetches one only when the viewer checks for an update.)
- **Node CPU** per `query` grows with the index and with how common the words are: filling one answer took a median of 1 to 6 ms and at most about 0.3 s, offline (above), and the node keeps only 256 shards decoded, so at 1M most lookups also read a shard from its pack. A larger cache, or Merkle trees stored with the packs, should remove most of that.
- **PIR for words** has no candidate whose client fits a browser at 100,000 videos ("PIR prototype"). With PIR, a node can also hide a word's results undetected, short of asking a second node or keeping a filter of the index's terms on the device.
- **Not measured:** real networks, many nodes, many relays; phones; real catalogues (word distributions here are synthetic).
- **Kinds 30069 and 10069** are this prototype's own and would need a NIP.
