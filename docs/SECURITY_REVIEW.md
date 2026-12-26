# Security review packet: pay-per-key proof of concept

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


> **2026-12-25:** a later review of the whole project found and fixed more, some of it against what is said below
> (2.3, 2.9, 6.6): [REVIEW-55-2026-12-25.md](REVIEW-55-2026-12-25.md).


For a human security auditor. Prepared on 2026-12-21 by an AI agent (Claude), from the git worktree `/games/Projects/pay-per-key-resilience`, branch `resilience`.

How to read the references:
- `path:line` refers to the `resilience` branch as of 2026-12-21, on top of `175645b`.
- "Observation" marks something the preparer noticed while reading. No test confirms it. Treat it as a lead, not a finding.

---

## 1. Scope and status

- This is a **proof of concept**. It runs against **test mints with test money**. README.md:11 says: "Only test mints with a fake Lightning backend are used. Do not use it with real money."
- **Nothing has had a human security audit.** The reviews so far were done by AI agents (section 5).
- The mints are Nutshell 0.22.1 in Docker with the FakeWallet Lightning backend (package.json, `mint:start`, `mint:start:msat`). A third mint, built from Nutshell PR #1220, supports the NUT-03 PR #463 rerandomized swaps (`mint:start:rr`, port 3341). A regtest setup with two LND nodes exists but is uncommitted (`scripts/regtest.sh`, `test/regtest.test.ts`).
- The wallet library is `@cashu/cashu-ts` 4.15.0 (node_modules/@cashu/cashu-ts/package.json:3).
- Every demo service listens on 127.0.0.1 over plain HTTP. Examples: the key server (src/lib/keyserver.ts:569), the watchtower (src/tube/watchtower.ts:191) and the vault (src/cli/tube-demo.ts:157).

### Main components

| Component | Paths |
|---|---|
| Packager: per-segment AES-128 keys, signed manifest | src/lib/packager.ts, src/lib/crypto.ts, src/lib/manifest.ts, src/lib/canonical.ts |
| Key server (HTTP 402, NUT-24) | src/lib/keyserver.ts, src/cli/keyserver.ts |
| Locked prepaid proofs (offline acceptance) | src/lib/locked.ts |
| Payment channels (NUT-XX "Spilman" draft) | src/lib/spilman/*.ts, src/lib/channel-wire.ts, src/lib/channel-payer.ts, src/lib/channel-receiver.ts, src/lib/native-secp.ts |
| Key server money and durable state | src/lib/mint-purse.ts, src/lib/state-db.ts, src/lib/multi-mint.ts |
| Viewer wallets | src/lib/viewer-wallet.ts, src/lib/seed-wallet.ts, src/lib/multi-mint.ts |
| Browser player and site app | src/web/session.ts, src/web/paying-loader.ts, src/web/main.ts, src/web/tube/app.ts, src/web/tube/resilience.ts |
| Vault (wallet on its own origin) | src/web/vault/vault.ts, src/web/vault-client.ts |
| Nostr discovery, demo relay, demo Blossom mirror | src/tube/nostr.ts, src/tube/relay.ts, src/tube/blossom.ts |
| Creator identity and recovery | src/tube/creator-keys.ts, src/tube/identity.ts, src/tube/publish.ts |
| Curated sites, sponsorship, commission | src/tube/site.ts, src/tube/site-server.ts |
| Paid seeders, demand | src/tube/seeder.ts, src/tube/demand.ts, src/lib/pow.ts |
| Paid storage, backups, endowments | src/tube/storage.ts, src/tube/backup.ts, src/lib/erasure.ts, src/lib/merkle.ts, src/lib/endowment.ts, src/tube/endowment.ts |
| Watchtower | src/tube/watchtower.ts |
| Threshold key release | src/lib/release.ts, src/tube/release-agent.ts |
| HTLC fair-exchange experiment (not used by the player) | src/experiments/htlc-fair-exchange.ts |

---

## 2. Threat model per actor

Each actor has four parts: what it is trusted with, what it can do if malicious, what stops it, and what it learns.

### 2.1 Viewer (payer)

- **Trusted with:** its own ecash, its channel keys and its prepaid refund keys.
- **Can do if malicious:**
  - **Block the close of an ordinary-mode channel.** The viewer has the mint sign one deterministic commitment output in advance. After expiry it refunds the whole funding (docs/CHANNELS.md:104; test/spilman-close-blocking.test.ts). This is the main open money risk. It is detected, not prevented (section 6, E5).
  - Re-share keys or decrypted video (GAPS C1, docs/GAPS.md:40).
  - Name itself as the referring site to get a rebate (GAPS P10, docs/GAPS.md:26).
  - Send hostile `POST /channel/open` requests. This endpoint needs no authentication (docs/CHANNELS.md:250).
  - Post fake "wanted" notes (GAPS D8, docs/GAPS.md:63).
- **What stops it:**
  - Online tokens are redeemed at the mint before the key goes out (src/lib/keyserver.ts:481-487).
  - Locked proofs are accepted offline only after checking the DLEQ, a lock to the creator alone, the locktime margin and the used-secret list (src/lib/locked.ts:80-104). Accepted proofs are stored before the key goes out (src/lib/keyserver.ts:475).
  - Channel payments are checked offline: a BIP-340 signature on the deterministic commitment, and a balance that only goes up (src/lib/spilman/receiver.ts:294-305). Each payment is stored before the key goes out (src/lib/channel-receiver.ts:627-630; responses wait for `db.durable()` at src/lib/keyserver.ts:385-389).
  - Prepaid credit needs an HMAC request code (src/lib/channel-receiver.ts:619-620).
  - Hostile opens are refused by arithmetic before any curve work (src/lib/spilman/receiver.ts:254-268).
  - Blocked-close detection (src/lib/spilman/receiver.ts:347-383) and the `closeAbove` cap (src/lib/channel-receiver.ts:595-596).
  - Rerandomized mode, on a mint that supports it (src/lib/spilman/rerandomize.ts; src/lib/spilman/receiver.ts:244-246).
  - Proof of work on wanted notes (src/tube/demand.ts:47-51).
- **What it learns:** the manifest (prices, key server URL, mints, hashes) and the keys it buys. In sponsored viewing it receives keys the site bought (src/web/session.ts:350).

### 2.2 Creator

- **Trusted with:** the 12 words, which give the Nostr key and, by derivation, the lock key and the manifest key (src/tube/creator-keys.ts:38-64). Also the cold recovery key, the segment keys, and commission owed to sites.
- **Can do if malicious:**
  - Sell a wrong key. The viewer loses one segment's price and stops (src/web/session.ts:494; GAPS P7, docs/GAPS.md:23).
  - Not pay commission it credited (GAPS P8, docs/GAPS.md:24).
  - Keep credit the viewer signed ahead without serving keys. This is bounded by what was signed ahead (docs/CHANNELS.md:135-139).
  - Publish a key-release terms event and split keys, then refuse to collect. That only hurts the creator.
- **What stops it:**
  - The viewer checks the plaintext hash from the signed manifest (src/web/session.ts:306-311).
  - Credited commission is visible to the site at `GET /referrals/<site>` (src/lib/keyserver.ts:396-400).
  - The viewer recovers channel change from the mint without the creator (docs/CHANNELS.md:75-78; src/lib/spilman/sender.ts:335-356). The refund opens after expiry (src/lib/spilman/sender.ts:371).
- **What it learns:** through its key server, which segments of which video are bought, when, from which IP, and (with channels) which purchases share one pseudonymous payer (GAPS V2, docs/GAPS.md:48). It also learns which site referred the viewer (`X-PPK-Referrer`, src/web/session.ts:366, src/lib/keyserver.ts:501).

### 2.3 Key server

The key server is the creator's online component. It is listed apart from the creator because it may be rented or run on a hot machine.

- **Trusted with:**
  - the lock key, used to redeem locked proofs and as the channel receiver key (src/cli/tube-demo.ts:128-131; src/lib/keyserver.ts:290);
  - every segment key in plaintext (`<out>/private/<id>/keys.json`, read at src/lib/keyserver.ts:373);
  - the state DB holding the purse, queued proofs and channel signatures (section 3);
  - the watchtower account key (src/lib/keyserver.ts:80).
- **Can do if malicious or compromised:** everything a malicious creator can do. A thief of the lock key can take queued locked proofs and close open channels to itself. docs/TUBE.md:274-279 notes that the lock key is derived from the Nostr key, so stealing the words or the Nostr key also gives the lock key. The reverse is not true: the lock key does not reveal the Nostr key, because the derivation is one-way HKDF (src/tube/creator-keys.ts:35).
- **What stops it:** nothing technical inside the key server. The state directory is created with mode 0700 (src/lib/keyserver.ts:186). Key files are written with mode 0600 (src/lib/packager.ts:182). Nothing is encrypted at rest.
- **What it learns:** see 2.2. It never sees a viewer identity beyond the IP, the timing and the channel pseudonym (docs/FINDINGS.md:90).

### 2.4 Mint

- **Trusted with:** custody of every balance (GAPS P6, docs/GAPS.md:22).
- **Can do if malicious:**
  - lose, freeze or steal balances, or shut down (docs/GAPS.md:22);
  - drop keysets early, which is fatal for endowments locked for years (docs/BACKUPS.md:377-382);
  - collude with a payer in the ordinary-mode blocked close.
- **What stops it:**
  - Spreading money over several mints, with a per-mint cap (src/lib/keyserver.ts:229-256; src/lib/multi-mint.ts:24, :138-152).
  - DLEQ checks on everything accepted offline (src/lib/spilman/channel.ts:290-303; src/lib/locked.ts:101; src/lib/release.ts:184; src/lib/endowment.ts:411).
  - Exactly one signature with a DLEQ per output on every channel swap (src/lib/spilman/channel.ts:434-450).
  - A keyset's id must match its keys (src/lib/spilman/receiver.ts:162-165).
  - The keyset must outlive the channel (src/lib/spilman/receiver.ts:250).
- **What it learns:**
  - Swaps and their timing; it cannot link a top-up to a spend, because of blind signatures (docs/FINDINGS.md:92).
  - For channels, a two-party `SIG_ALL` lock at open and close, with per-proof blinded keys (GAPS V3, docs/GAPS.md:49).
  - For **locked batches**, the lock is a plain P2PK lock to the creator's lock key (src/lib/locked.ts:57). That key is announced publicly in NIP-61 kind 10019 (src/tube/publish.ts:108). So the mint can attribute locked-batch redemptions to a creator. The same applies to release-agent creator parts (src/lib/release.ts:88-89).
  - Endowment spends show the same auditor keys every time (docs/BACKUPS.md:396-398).
  - Moves between mints link by amount and timing (docs/WALLET.md, "Moving links a little").

### 2.5 Site (curated sites, sponsorship, commission)

- **Trusted with:**
  - its Nostr key and its commission payout key, in plaintext in `site.json` (src/tube/site-server.ts:69-78);
  - a wallet and channels in `wallet.json.db` (in `wallet.json` until 2026-12-26; back up both) and `channels.json` (src/tube/site-server.ts:123, :127);
  - its curation policy.
- **Can do if malicious:**
  - Apply a different curation policy than it publishes (GAPS T3, docs/GAPS.md:34).
  - Buy each key once and reuse it for every viewer (GAPS C2, docs/GAPS.md:41).
  - Hand a viewer a wrong key. The viewer catches this (src/web/session.ts:350).
  - Claim commission. It can only receive what the creator's terms allow (src/lib/keyserver.ts:587-590), on keys actually sold: a retried channel payment is served again but counts no sale and credits nothing (src/lib/channel-receiver.ts, `payNow`; audit 2026-12-22 F1, F2).
  - Send its claim more than once, or several claims at once. Each auth event is accepted once, and a site's claims run one at a time (src/lib/keyserver.ts:605-630; audit F3).
- **What stops it:**
  - Sponsored keys are checked against the manifest (src/web/session.ts:350).
  - Commission is capped by the creator's terms and limited to the sites the creator lists (src/lib/keyserver.ts:587).
  - Commission is credited only on a sale. A retry is the latest channel payment repeated exactly (balance, signature, and its request code), and credits nothing, names no channel referrer and counts no sale. A header nobody signed is refused (audit F1, F2).
  - A claim needs a NIP-98-style signed event from the site's key (src/lib/keyserver.ts:178-197, :649). Each event is accepted once, until it is too old to be accepted anyway (`auth-seen`): checked and remembered in one statement, `INSERT … ON CONFLICT DO NOTHING`, accepted only if it inserted the row (`Table.insertNew`; re-audit RS3). Rows too old to matter are pruned at each claim, not only at start (:647; re-audit R3: any key, owed nothing, could add one).
  - A site's claims run one at a time. The payout is debited from the record as it stands in the payout's own transaction, so a credit made during the claim (for example the surplus of an idle channel the claim closes to raise cash) stays owed (audit F3, F4). That transaction also checks that the debt still covers the payout (:672); if not, it is undone, the payout is not handed out, and the purse keeps its change (src/lib/mint-purse.ts `payOut`; re-audit RS3).
  - One key server per state db: it takes a lease row at start, before reading anything, and a second key server on the same db is refused while the first runs, in this process or another (src/lib/keyserver.ts:222, `StateDb.takeLease`; re-audit RS3). Each key server keeps its claim chains, channel usage and purses in memory, so two could each pay the same claim.
  - Payouts are locked to the payout key named in that event (src/lib/keyserver.ts:641-659).
  - Sponsorship abuse is limited per IP and video and by a daily budget (src/tube/site-server.ts:179-184; GAPS E3 says this is easy to evade).
- **What it learns:** in sponsored viewing, the viewer's IP and every segment watched (src/tube/site-server.ts:276, :181). The creator's key server sees the site's channel, not the viewer.

### 2.6 Seeder (paid bandwidth)

- **Trusted with:** ciphertext copies; its Nostr key and channel key in `identity.json` (src/cli/tube-demo.ts:261-263); a wallet file (src/cli/tube-demo.ts:264-265); a state DB with deterministic secrets (src/tube/seeder.ts:171-177).
- **Can do if malicious:**
  - serve wrong bytes, which costs the viewer one segment's price (src/web/session.ts:258-260);
  - refuse service;
  - log viewers.
- **What stops it:**
  - The viewer hash-checks every segment (src/web/session.ts:258).
  - The viewer tries free sources first and pays seeders only by channel signature (docs/SEEDING.md:65-76).
  - The seeder itself checks the manifest signature and every byte it copies (src/tube/seeder.ts:271, :287, :316-317).
- **What it learns:** which IP fetches which ciphertext. A seeder channel links one viewer's purchases from that seeder (GAPS D9, docs/GAPS.md:64).

### 2.7 Storage host (paid backups)

- **Trusted with:** erasure-coded ciphertext pieces; held endowment slots in `contracts.json`, written without an explicit mode (src/tube/storage.ts:94, :113); its endowment key in `endowment-key.json`, mode 0600 (src/tube/storage.ts:100-105).
- **Can do if malicious:**
  - delete a piece and still be paid for the current period (docs/BACKUPS.md:273-275);
  - run many hosts under different keys (GAPS D11, docs/GAPS.md:66);
  - refuse payments it already received, which it can still claim later (docs/BACKUPS.md:402-403).
- **What stops it:**
  - Random chunk challenges against a Merkle root (src/tube/backup.ts:174-186; src/lib/merkle.ts:68-105).
  - The host verifies the sha256 of uploads (src/tube/storage.ts:155).
  - Endowment slot checks (src/lib/endowment.ts:400-414).
- **What it learns:** the piece hashes and the backup agent's IP. It learns nothing about viewers.

### 2.8 Endowment auditor

- **Trusted with:**
  - its secp256k1 key in `key.json` (src/cli/tube-auditor.ts:26-30);
  - copies of every endowment payment, sealed to it with NIP-44 (src/lib/endowment.ts:435-444);
  - the backup record.
- **Can do if malicious:** any `threshold` of auditors together can move every unclaimed payment to themselves. Nutshell 0.22.1 allows this even after the locktime (docs/BACKUPS.md:366-371, :247-249, :271-273; GAPS D10, docs/GAPS.md:65). A lazy auditor is paid anyway (docs/BACKUPS.md:388-390).
- **What stops it:**
  - `SIG_ALL` binds signatures to the outputs (src/lib/endowment.ts:257-266).
  - Each honest auditor recomputes every output's `B_` and reads every lock (src/lib/endowment.ts:344-383, `B_` at :370).
  - An honest auditor signs only if the current host fails the auditor's **own** check and the new host passes it (src/tube/endowment.ts:243-250).
  - An honest auditor stops signing `marginSec` before the locktime (src/lib/endowment.ts:348).
- **What it learns:** the endowment schedule, the hosts' URLs and keys, and the piece hashes.
- **Observation:** `PUT /auditor/endowment` needs no authentication (src/tube/endowment.ts:480-490). `adopt()` checks the record's structure but not a signature by the creator (src/tube/endowment.ts:162-186). For an endowment id it already holds, it keeps the first record and merges later slots into it (:177-181). Hosts receive the terms before auditors do (src/tube/endowment.ts:597-605). Whether a host that knows the terms can plant a record with misleading placements first was not tested. (Fixed 2026-12-25: the record is signed by a key the endowment's id commits to; `test/endowment-attacks.test.ts`.)

### 2.9 Watchtower

- **Trusted with:** for each creator account, the complete close of each channel: a `/v1/swap` request with both signatures (src/lib/spilman/receiver.ts:461-465). It stores these in its own state DB, table `watched` (src/tube/watchtower.ts:84-86).
- **Can do if malicious:**
  - Withhold the close, so the viewer refunds after expiry. This is a liveness failure.
  - Submit early, which closes the channel at the uploaded balance.
  - It **cannot** redirect money. The outputs are deterministic and locked to each party (src/tube/watchtower.ts:5-12).
  - It cannot help with a blocked ordinary close (docs/GAPS.md:33).
- **What stops it:**
  - Uploads must be signed by the creator's account key (src/tube/watchtower.ts:160-164).
  - Only a higher balance replaces a stored close (src/tube/watchtower.ts:165-168).
  - The key server also closes 5 minutes before expiry on its own (src/lib/channel-receiver.ts:169).
- **What it learns:** for each account, the channel ids, balances and close times. One account key links all of a creator's channels at that tower.
- **Observation:** the fee token is received at src/tube/watchtower.ts:175. The resulting proofs are only counted (:176-178) and are not stored. The tower's earnings do not survive a restart.

### 2.10 Key-release agent

- **Trusted with:**
  - one Shamir share of every key of a video, in plaintext in its state DB, table `held` (src/tube/release-agent.ts:65, :151);
  - its secp256k1 key in `identity.json` (src/cli/tube-demo.ts:95-97);
  - creator parts it has co-signed, until the creator collects them (src/tube/release-agent.ts:185; table `owed` at :69).
- **Can do if malicious:**
  - Any `threshold` agents together can rebuild and sell the keys (docs/KEY_RELEASE.md:65-67).
  - An agent can serve a wrong share. That costs the viewer one extra share once (src/lib/release.ts:215-220).
  - An agent can go down while holding co-signed creator parts. They are then lost to the creator after the refund locktime (docs/KEY_RELEASE.md:73-76).
- **What stops it:**
  - The creator's part is locked 2-of-2 to the creator and the agent (src/lib/release.ts:88-89). The mint refuses the agent alone (docs/KEY_RELEASE.md:47-48).
  - Agents accept terms only if they are a valid event by the path's author (src/tube/release-agent.ts:143-144).
  - The viewer checks each combined key against the manifest (src/lib/release.ts:220).
- **What it learns:** what is watched, and the viewer's IP (docs/KEY_RELEASE.md:68-70).
- **Observation:** the agent checks the signature on the terms event, but the `shares` field is not covered by any signature (src/tube/release-agent.ts:143-151). The terms event is published on relays (src/tube/publish.ts:267). So anyone could replay the public event with other shares and overwrite an agent's stored shares. This was not tested. test/release.test.ts:56-57 covers only an impostor-signed event, while docs/KEY_RELEASE.md:29-30 says "nobody else can replace them".

### 2.11 Outside attackers

**Network observer** (all demo traffic is plain HTTP)
- **Sees:** every request, including `X-Cashu` tokens, `X-PPK-Channel` headers and comment events.
- **Can steal:** an online-mode token is a bearer token until the key server redeems it. The same holds for a watchtower fee token (src/tube/watchtower.ts:170). The following are not usable by an observer:
  - locked proofs, which are locked to the creator (src/lib/locked.ts:57);
  - channel payments, which are signatures needing the creator's co-signature (docs/CHANNELS.md:152);
  - commission payouts, which are locked to the site's payout key (src/lib/keyserver.ts:541).
- **Share transport:** shares travel to release agents in an HTTP PUT body (src/tube/publish.ts:264). On plain HTTP an observer of `threshold` uploads learns the keys.
- **Mitigations:** none built. Tor and Oblivious HTTP are listed as the answer (GAPS V1, docs/GAPS.md:47).

**Relay operator**
- **Can:** withhold or censor events. It sees subscriber IPs and queries.
- **Cannot:** forge events. Clients verify every event (src/tube/nostr.ts:224, :281). The demo relay also verifies on publish (src/tube/relay.ts:102).
- **Learns:** comments from one browser share one key (src/web/tube/app.ts:805-808; GAPS V4). Wanted notes use a fresh key each time (src/web/tube/app.ts:666).

**Mirror (Blossom) operator**
- **Can:** refuse, or answer 451 (src/tube/blossom.ts:141).
- **Cannot:** alter bytes without detection. The viewer checks every segment before paying (src/web/session.ts:208-210).
- **Learns:** IPs and the hashes fetched (docs/FINDINGS.md:91).
- **Legal position:** unclear (GAPS D4).

---

## 3. Where the money and secrets live

Nothing in this table is encrypted at rest. File modes are listed where the code sets them.

| Secret or asset | Where it is stored | At-rest protection | Who holds it | Cost of loss or leak |
|---|---|---|---|---|
| Viewer proofs, single-origin player | localStorage `ppk-wallet:<mint>#p:<secret>`, one key per proof (src/web/main.ts:44, src/web/local-store.ts) | none | viewer's browser, player origin | Loss: the balance. Leak (XSS, extension): the balance. |
| Viewer proofs, ppk·tube page ("pocket") | localStorage `tube-wallet:<mint>#p:<secret>`, one key per proof, and `#m:<quote>` per Lightning payment in flight (src/web/tube/resilience.ts:39, src/web/local-store.ts) | none | browser, site origin | Same; with the vault, at most what was granted (docs/WALLET.md:39). Several tabs share them: each writes only the keys of the proofs it added or spent (`ViewerWallet.saveEntries`, src/lib/viewer-wallet.ts:307), so two tabs writing at the same moment write different keys (audit 2026-12-22 S3; re-audit R1: one entry read, merged and written by each tab still lost writes made at the same moment). Also `#o:<id>` per swap or mint at the mint until its result is stored: that operation's output secrets and blinding factors, written before the request, padded to reserve room for the result (final audit Q2). Also `#!moved`: 64-bit hashes of what was moved from the single key (M1). |
| Viewer channel state, including the per-channel sender secret key | localStorage `tube-channels:<mint>#<channel id>`, one key per channel (src/web/tube/resilience.ts:42; written at src/lib/channel-payer.ts:304, `saveEntries`; key created at src/lib/spilman/sender.ts:141) | none | browser, site origin | Loss: the change of open channels until expiry, then the refund needs this key. Leak: anyone can sign the balance to the creator (docs/GAPS.md:51). Several tabs share them: each writes only the keys of the channels it opened, changed or forgot, and takes other tabs' removals and changes before acting (audit 2026-12-22 F6; re-audit R1, R4). A channel is forgotten once it is closed and its change stored (final audit Q1). |
| Viewer prepaid locked batch and its refund key | memory only (`purse` in src/web/session.ts:106; created at :430) | n/a | browser tab | Closing the tab loses unused prepaid proofs and their refund key. |
| Vault proofs | localStorage `vault:<mint>:proofs` on the vault origin (src/web/vault/vault.ts:45) | none; origin isolation only | vault origin | Leak: the whole balance. Loss: recoverable from the words. |
| **Vault 12 words** | localStorage `vault:<mint>:words` (src/web/vault/vault.ts:38-39, :129) | none | vault origin | Anyone with the words can spend everything (docs/WALLET.md:40). They are generated without asking the user to write them down. Restoring other words overwrites them (:128-130). |
| Vault NUT-13 counters, allowances | localStorage `vault:<mint>:counter:<keyset>` (src/web/vault/vault.ts:40), `vault:<mint>:allowances` (:56-57) | none | vault origin | Counter loss risks secret reuse. Allowance tampering lets a site pull up to its daily cap without asking. |
| Comment key | localStorage `tube:viewer-sk` (src/web/tube/app.ts:805-808) | none | browser | Links comments (GAPS V4). |
| Identity pins (trust on first use) | localStorage `tube:id:<key>` (src/web/tube/resilience.ts:145) | none | browser | Lost pins mean a contested chain is not followed. |
| **Key server state DB** | SQLite `<out>/private/state.db` by default (src/lib/keyserver.ts:185); dir mode 0700 (:186); WAL, `synchronous=FULL` (src/lib/state-db.ts:51-52) | none | key server | See the rows below. |
| purse (redeemed ecash) | table `purse`; other mints `mint:<id>:purse` (src/lib/mint-purse.ts:93, :102) | none | key server | Bearer ecash: a leak is theft. |
| queued locked proofs | table `locked-queue` (src/lib/mint-purse.ts:94) | none | key server | Spendable only with the lock key. Must be redeemed before the refund locktime. |
| used locked secrets | table `locked-seen` (src/lib/keyserver.ts:205, :212) | none | key server | Loss allows replay of accepted proofs. |
| channels | table `spilman-channels` (src/lib/channel-receiver.ts:173) | none | key server | Loss of the latest signature loses the balance. Loss of the record allows reuse of funding (docs/CHANNELS.md:220). |
| channel-to-mint map | table `channel-mint` (src/lib/keyserver.ts:314) | none | key server | Routing only. |
| commission owed, last payout | table `referrals` (src/lib/keyserver.ts:207) | none | key server | Debt to sites. |
| release payments collected | table `release-collected` (src/lib/keyserver.ts:269) | none | key server | Replay guard for collection. |
| lease | table `lease`, row `key-server` (src/lib/keyserver.ts:222; `takeLease`, src/lib/state-db.ts:148) | none | key server | Which key server runs on this db: a random id, host, process id, last renewal (every 10 s). Another is refused while it is live; a crash frees it at once on the same host (the process is gone), after 30 s elsewhere (re-audit RS3). |
| **NUT-13 seed and counters** | tables `wallet-seed` (64 random bytes, src/lib/state-db.ts:222-224), `counter-next`, `counter-saved` (:225-226); per mint with a `mint:<id>:` prefix | none | key server | The seed regenerates every output the server ever made. A leak lets the holder restore and race unspent outputs. |
| **multi-mint 'moves' journal** | table `moves`, shared and unprefixed (src/lib/mint-purse.ts:212-215); each record holds the melt's proofs and the NUT-13 counters at melt start (:45-65, :234) | none | key server | Proofs in flight. Losing the record loses them. |
| Earnings log | `earnings.jsonl`, appended with every redeemed batch (src/lib/keyserver.ts:197) | mode 0600 | creator | A plaintext copy of bearer proofs also held in the purse. |
| **Creator keys** | `creators/<slug>/creator.json`: `nostrSk`, `words`, `lockSk`, `manifestKeys.privateKeyPem` (src/tube/publish.ts:22-39, :73-85) | mode 0600; the directory is created without a mode (:84) | creator | The words give everything: identity, lock key, manifest key (src/tube/creator-keys.ts:60-64). |
| Recovery words | `creators/<slug>/recovery.json` (src/tube/publish.ts:94-96) | mode 0600; meant to be copied offline and deleted | creator | A thief can move the identity (docs/TUBE.md:268-270). |
| Derived lock key | derived by HKDF from the Nostr key (src/tube/creator-keys.ts:38-42); held by the key server as `locked.privkey` and `channels.privkey` (src/cli/tube-demo.ts:128-131); for the standalone CLI, a `lock-key` JSON file (src/cli/keyserver.ts:25-31, mode 0600) | as the file | key server | Leak: queued locked proofs, channel closes, release collections. |
| Derived manifest key (Ed25519) | in `creator.json` as PEM (src/tube/creator-keys.ts:45-50) | as the file | creator | Leak: forged manifests (but the Nostr event pins the manifest hash). |
| **AES segment keys** | `<out>/private/<contentId>/keys.json` (src/lib/packager.ts:182) | mode 0600; the directory is created without a mode (:166) | creator, key server | Leak: free viewing of that video. |
| Referral terms | `<out>/private/<id>/terms.json` (src/tube/publish.ts:183) | mode 0600 | creator | Integrity: the key server enforces them. |
| **Channel keys (receiver side)** | the receiver key is the lock key unless `channels.privkey` is set (src/lib/keyserver.ts:290) | as above | key server | As the lock key. |
| Watchtower account key | `creators/<slug>/tower-account.json` (src/cli/tube-demo.ts:108-112) | mode 0600 | key server | Leak: someone can upload higher-balance closes for the account. They must still be valid swaps. |
| **Watchtower-held closes** | tower `state.db`, table `watched` (src/tube/watchtower.ts:84-86, :183); dir mode 0700 (:83) | none | watchtower | They can only pay both parties their outputs. A leak gives balances and the ability to close early. |
| Watchtower fee income | not stored (src/tube/watchtower.ts:175-178) | n/a | watchtower | Lost on restart (observation). |
| **Release-agent shares** | agent `state.db`, table `held` (src/tube/release-agent.ts:65, :151) | none | each agent | `threshold` leaked shares give the keys. |
| Release-agent key, co-signed parts | `identity.json` (src/cli/tube-demo.ts:95-97, mode 0600); tables `owed`, `fee-queue`, `purse`, `seen` (src/tube/release-agent.ts:66-71) | file mode 0600; DB none | agent | Fees are bearer value. |
| **Site payout key and Nostr key** | `sites/<id>/site.json` (src/tube/site-server.ts:69-78) | mode 0600 | site | Leak: the attacker can claim the site's commission, locked to its own key. |
| Site wallet and channels | `wallet.json.db`, `channels.json` (src/tube/site-server.ts:123, :127; src/lib/file-store.ts:11) | mode 0600 | site | Sponsorship float. |
| **Endowment auditor key** | `key.json` in the auditor dir (src/cli/tube-auditor.ts:26-30); dir mode 0700 (:27) | mode 0600 | auditor | `threshold` leaked keys let an attacker take unclaimed host pay. |
| Auditor held slots, ledger | auditor store file (src/tube/endowment.ts:456), ledger file (:519) | mode 0600 for the store; none set for the ledger | auditor | Slots are locked; leaking them gives no money. |
| **Storage host endowment key and slots** | `endowment-key.json` (src/tube/storage.ts:100-105, mode 0600); slots in `contracts.json` (:94, :113, no mode set) | as stated | host | The key claims each period. |
| Seeder keys and wallet | `seeders/seeder-N/identity.json`, `wallet.json.db` (src/cli/tube-demo.ts:261-265, mode 0600); `state.db` with a NUT-13 seed (src/tube/seeder.ts:171-177) | as stated | seeder | Earnings. |
| **Multi-mint viewer purses** | one `ViewerWallet` per mint, each in its own store (src/lib/multi-mint.ts; src/web/tube/resilience.ts:37); pending melts are saved with the proofs (src/lib/viewer-wallet.ts:59-62, :87-90) | none | viewer | In-flight melts held aside. A browser wallet without NUT-13 cannot recover melt change after a crash (src/lib/viewer-wallet.ts:180-184; test/regtest.test.ts:108). |

---

## 4. Cryptography we do ourselves rather than calling a library

"Own design" means no spec covers the construction. "Spec" means the code implements a published draft or NIP. The draft's own vectors pass for NUT-XX (test/spilman-vectors.test.ts) and for NUT-03 PR #463 (test/nut03-rerandomized-vectors.test.ts).

Rows marked "library" call a vetted high-level API. They are listed because the surrounding composition is ours.

| # | Where | What it does | Built on | Spec or own |
|---|---|---|---|---|
| 1 | src/lib/spilman/params.ts:131-136 | Channel secret: ECDH, then SHA-256 of the compressed point, then HKDF-SHA256 (empty salt, info `Cashu_Spilman_channel_secret_v1`) | noble `getSharedSecret`, `hkdf`, `sha256` | NUT-XX draft (cashubtc/nuts PR #296 @ 0b88306) |
| 2 | src/lib/spilman/params.ts:140-194 | Channel-parameter TLV (BOLT-1 `bigsize`, `tu64`), then `channel_id = SHA256(tag‖tag‖tlv)`; record 26 for rerandomized mode | noble `sha256` | NUT-XX |
| 3 | src/lib/spilman/params.ts:85-121 | Parsing channel parameters received over the wire: points validated, sender ≠ receiver | noble `Point.fromHex().assertValidity()` | NUT-XX, our validation |
| 4 | src/lib/spilman/derive.ts:24-31 | HMAC-SHA256 output used as a scalar only if in [1, n), with one retry with 0xff appended | noble `hmac`, `sha256` | NUT-XX |
| 5 | src/lib/spilman/derive.ts:36-49 | Deterministic per-output nonces and blinding factors (`channel_id|context|amount|kind|index`) | row 4 | NUT-XX |
| 6 | src/lib/spilman/derive.ts:52-61 | Stage-1 key tweak `P + s·G` in raw point arithmetic; infinity rejected | noble `Point.add`, `multiply` | NUT-XX |
| 7 | src/lib/spilman/derive.ts:67-93 | Stage-1 tweaked secret key; stage-2 ephemeral `e`; NUT-28 P2BK blinding of the recipient key | cashu-ts `deriveP2BKSecretKey(s)`, `deriveP2BKBlindedPubkeys` | NUT-XX + NUT-28 |
| 8 | src/lib/spilman/channel.ts:187-229 | Funding secret template (2-of-2 `SIG_ALL`, refund after expiry) and deterministic outputs `B_ = blindMessage(secret, r)` | cashu-ts `blindMessage` (hash-to-curve inside) | NUT-XX / NUT-11 |
| 9 | src/lib/spilman/channel.ts:271-306, :420-427 | Offline funding check: exact deterministic secret, canonical compressed `C`, DLEQ verified with the deterministic `r` | cashu-ts `verifyDLEQProof_reblind` | NUT-XX / NUT-12; the canonical-`C` rule is ours |
| 10 | src/lib/spilman/channel.ts:367-385 | Commitment digest (NUT-11 `SIG_ALL` digest in ordinary mode) and BIP-340 sign/verify of the digest | cashu-ts `SigAll.computeDigests`, `schnorrSignDigest`; verifier in row 14 | NUT-XX / NUT-11 |
| 11 | src/lib/spilman/rerandomize.ts:119-175 | Tagged SHA-256; rerandomized `SIG_ALL` transcript (length framing, `SHA256(B_)` per output); digest signed directly as the BIP-340 message | noble `sha256` | NUT-03 PR #463 (SatsAndSports/nuts 1d528eb) |
| 12 | src/lib/spilman/rerandomize.ts:188-213 | `t(R)` by counter search; `B' = B + t·G`; effective blinding `(r + t) mod n`; infinity and zero rejected | noble `Point`, `sha256` | NUT-03 PR #463 |
| 13 | src/lib/spilman/channel.ts:322-357, :466-484 | Unblinding rerandomized outputs (DLEQ against `B + tG`); reading `R` from NUT-07; "same `R` on every funding proof" rule | cashu-ts `OutputData.toProof`, `hashToCurve` | NUT-XX rerandomized mode |
| 14 | src/lib/native-secp.ts:131-148, src/lib/spilman/verify.ts:159-175 | Swappable BIP-340 digest verifier on servers. Own length checks; the x-only key is taken by dropping the prefix byte | tiny-secp256k1 `verifySchnorr` (WASM libsecp256k1); cashu-ts `schnorrVerifyDigest` | composition; 803-case equivalence test (test/verify.test.ts, per docs/PERFORMANCE.md:30) |
| 15 | src/lib/spilman/receiver.ts:347-383, src/lib/spilman/settle.ts:116-133 | Blocked-close detection: NUT-09 restore used as a read-only "already signed?" oracle, then NUT-07 | cashu-ts mint API | own |
| 16 | src/lib/channel-wire.ts:68-70 | Request code for prepaid credit: HMAC-SHA256(channel secret, `ppk-key-request|id|path|balance`), truncated to 128 bits. Compared with `!==` at src/lib/channel-receiver.ts:620 (not constant time) | noble `hmac` | own |
| 17 | src/lib/channel-wire.ts:101-113 | Close request: BIP-340 over `SHA256("ppk-channel-close/"+id)` by the sender's natural key. Constant per channel: no nonce or time | noble `schnorr` | own |
| 18 | src/tube/watchtower.ts:54-61, :162 | Tower upload: SHA-256 of `JSON.stringify(['ppk-tower', id, balance, closeBy, swap])`, BIP-340 by the account key | noble `schnorr`, `sha256` | own |
| 19 | src/lib/keyserver.ts:157-175 | NIP-98-style HTTP auth for commission claims: kind 27235, ±120 s, method and path. No payload hash; no replay cache | nostr-tools `verifyEvent` | after NIP-98 |
| 20 | src/tube/blossom.ts:85-97 | BUD-02 upload authorization check | nostr-tools `verifyEvent` | BUD-02 |
| 21 | src/lib/locked.ts:74-105 | Offline acceptance of P2PK proofs: lock to the creator alone, locktime margin, used-secret list, DLEQ | cashu-ts `parseP2PKSecret`, `verifyMintSignatures` | NUT-11/12; the acceptance rules are ours |
| 22 | src/lib/release.ts:88-92, :153-186 | Release payments: 2-of-2 creator+agent lock and fee lock; offline acceptance rules | cashu-ts `P2PKBuilder`, `verifyMintSignatures` | NUT-11/12; rules ours |
| 23 | src/lib/release.ts:51-60 | Shamir split and combine of each 16-byte key | `shamir-secret-sharing` (library, described as audited at docs/KEY_RELEASE.md:22-23) | library; listed for completeness |
| 24 | src/tube/release-agent.ts:185 | Agent co-signs the creator's part | cashu-ts `signP2PKProof` | NUT-11 |
| 25 | src/tube/creator-keys.ts:34-42 | Lock key = HKDF-SHA256(Nostr sk, salt `pay-per-key`, info `pay-per-key/lock-key/v1`), reduced `mod (n−1) + 1`, negated to even y | noble `hkdf`, `secp256k1` | **own design** |
| 26 | src/tube/creator-keys.ts:45-50 | Manifest Ed25519 seed = HKDF-SHA256(Nostr sk, info `pay-per-key/manifest-key/v1`) | noble `hkdf`, `ed25519`; node `createPrivateKey` | **own design** |
| 27 | src/tube/creator-keys.ts:53-71 | 12 words to Nostr key; recovery key from its own words | nostr-tools `nip06` | NIP-06 (library) |
| 28 | src/tube/identity.ts:47-52 | Ownership proof: BIP-340 signature by the child key over the parent's 32-byte pubkey as the raw message | noble `schnorr` | NIP-D8 draft (nostr-protocol/nips PR #2114) |
| 29 | src/tube/identity.ts:139-187 | Key-chain resolution: contested chains, trust-on-first-use pins, `as_of` | rows 28 and nostr events | NIP-D8 draft, plus our contested and pin rules (no OpenTimestamps) |
| 30 | src/lib/canonical.ts:8-28 | Canonical JSON for everything signed: recursively sorted keys, `JSON.stringify` for scalars, non-finite numbers rejected | none | **own design**. Similar to RFC 8785 (JCS); whether it is byte-identical in all cases is unclear |
| 31 | src/lib/crypto.ts:62-67, src/lib/iso.ts:84-90, src/lib/manifest.ts:85-108 | Manifest signature (Ed25519 over canonical JSON); `contentId` = SHA-256 of a canonical subset, truncated to 128 bits; consistency checks | node `crypto.sign`, noble `ed25519.verify` | own design |
| 32 | src/lib/crypto.ts:19-30, src/lib/packager.ts:108-110, :146-147 | AES-128-CBC, PKCS#7; random 16-byte key and IV per segment; lower renditions reuse the segment's key with a fresh IV | node `createCipheriv`, `randomBytes` | HLS `METHOD=AES-128` (RFC 8216); key reuse across renditions is our choice (docs/FINDINGS.md:210) |
| 33 | src/web/session.ts:5, :306-311 | Key correctness check: WebCrypto AES-CBC decrypt, then SHA-256 compared with the manifest's plaintext hash | WebCrypto | own design |
| 34 | src/lib/merkle.ts:13-105 | Merkle tree over 4 KiB chunks (0x00 leaf and 0x01 node prefixes, odd node carried up); proof verification; challenge indices from `getRandomValues` with modulo | noble `sha256`, WebCrypto RNG | **own design** |
| 35 | src/lib/erasure.ts:13-135 | Systematic Reed–Solomon over GF(2^8) (polynomial 0x11d) with a Cauchy parity matrix | none | **own** (not cryptography; data integrity relies on hashes, docs/BACKUPS.md:415-421) |
| 36 | src/lib/pow.ts:32-61, :99-126; src/tube/demand.ts:47-51 | NIP-13 check with a committed target; miner reusing a SHA-256 midstate; weighting of wanted notes by work | nostr-tools `getPow`, noble `sha256.create().clone()` | NIP-13; the weighting is ours |
| 37 | src/lib/endowment.ts:114, :257-266, :344-383 | Endowment locks (k-of-n auditors, locktime, host refund, `SIG_ALL`); `SIG_ALL` spend; redirect check that recomputes `B_` from secret and `r` (:370) | cashu-ts `P2PKBuilder`, `SigAll`, `blindMessage` | NUT-11 composition; protocol ours |
| 38 | src/lib/endowment.ts:435-444 | Sealing slots to an auditor with NIP-44 v2, from a throwaway sender key | nostr-tools `nip44` | NIP-44 (library) |
| 39 | src/lib/state-db.ts:221-298 | Service wallet NUT-13: 64 random bytes used directly as the BIP-39 seed (no mnemonic); counters reserved durably before mint calls; recovery from saved or given counters with NUT-09 and NUT-07 | cashu-ts deterministic secrets, node `randomBytes` | NUT-13 composition; recovery rules ours |
| 40 | src/lib/seed-wallet.ts:12-64 | Viewer and vault words to NUT-13; restore scan with gap limits 300/100 | `@scure/bip39`, cashu-ts `batchRestore` | NUT-13 / NUT-09 (library) |
| 41 | src/experiments/htlc-fair-exchange.ts:43-50, :111 | Key wrap: key XOR the first 16 bytes of `SHA256("ppk-htlc-wrap"‖r)`. Experiment only, not in the player | node `createHash` | own design |
| 42 | src/lib/multi-mint.ts:17 | `mintId` = first 12 hex characters of SHA-256 of the mint URL, used as table prefix | noble `sha256` | own (not security; a collision would merge tables) |
| 43 | src/lib/spilman/sender.ts:141, src/lib/locked.ts:34-37, src/tube/backup.ts:39 | Fresh random secp256k1 keys: per channel, per refund, per bid request | noble `randomSecretKey`, nostr-tools `generateSecretKey` | library RNG |

Count: 43 rows. Rows 23, 24, 27, 38, 40 and 43 are thin wrappers over library calls. That leaves 37 rows where we compose or implement crypto ourselves.

The plan records one earlier deviation: Phase 7 used plain keys and binary amount splits instead of the draft (docs/plans/POC_PLAN.md:74). This was replaced by the exact draft in Phase 10 (docs/plans/POC_PLAN.md:105).

---

## 5. AI-agent reviews so far

**These are reviews by AI agents (Claude), not audits.** Every commit cited here carries a `Co-Authored-By: Claude` trailer. The docs call the channel review "independent" (docs/CHANNELS.md:104, :247). The record does not show whether a human took part.

| Review | Evidence | What it covered | What it found |
|---|---|---|---|
| Channel (NUT-XX) review | commit e58eabf; test/spilman-review.test.ts; test/channel-guard.test.ts; docs/CHANNELS.md:247-256 | The exact NUT-XX implementation (b26c56e, ef48bc9) against a live mint | **A payer can block the close in ordinary mode** by having the mint sign one commitment output first (test/spilman-review.test.ts:114). Fixed or hardened: proof-count caps; cheap rejection of hostile opens (:176); canonical `C` (:203); keyset expiry (:214); one signature per output (:229); crash windows (:241); the inverse-value scan (:58-59); refund only after expiry. |
| Blocked-close confirmation | commit f058bb2; test/spilman-close-blocking.test.ts | Fail-first test of the draft's claim that Charlie can always close | The draft's property fails (kept as a `todo` test). Close refused with 11003; the funding stays unspent; Alice refunds everything. |
| Rerandomized mode | commits 2dea8b4 / 8899b6e; test/spilman-rerandomized.test.ts; test/nut03-rerandomized-vectors.test.ts | NUT-03 PR #463 (SatsAndSports/nuts 1d528eb) against Nutshell PR #1220 (b7e5bf0) | The attack no longer blocks the close; the creator gets its full balance. The same attack on an ordinary channel on that mint is still refused (docs/CHANNELS.md:108). |
| Gap in the draft's checklist | commit ef1c24b; test/spilman-rr-unsupported-mint.test.ts | A rerandomized channel on a mint without the extension | Nothing in the draft tells Charlie to check the mint's advertisement. On 0.22.1 such a channel can never close (52 funded, 35 accepted, 0 to Charlie). Our code refuses it (src/lib/spilman/receiver.ts:244-245). |
| Batched blocked-close checks | commit 41a90df; test/channel-checks.test.ts | Mint load of the detection | Checks are now batched; a channel's first key no longer waits. |
| Performance review | commits 1065845, 3aa6b08, 8c8c78e; docs/PERFORMANCE.md | Key server throughput, mint request counts, player and home-page latency | libsecp256k1 checks (140 µs vs 750 µs) and group commit gave 529 to 2,102 keys/s (docs/PERFORMANCE.md:19-23). Blocked-close restores were the largest number of mint requests; they are now batched (:54). Two player bugs: play pressed before ready stalled; an early top-up click was lost (:70-71). Group commit keeps the crash guarantee (test/state-db-group.test.ts:66). Decision: the default payment mode stays `online` for privacy (:56; src/web/tube/app.ts:124). |
| Persistence and crash review (E1) | commit 413158d; test/persistence.test.ts:23 | Key-server restart at the worst moments | Moved channel state, used secrets, queued proofs, purse and commission to SQLite; NUT-13 recovery of unsaved swaps; NUT-09 recovery of unrecorded closes. Found and fixed a purse-overwrite race in commission payouts (commit message). Earlier, a wallet race (E6) was found by the seeding simulation (docs/GAPS.md:80). |
| Multi-mint (GAPS P6) | commit bd418fa; test/multi-mint.test.ts | Purses per mint, caps, moves by melt and mint, crash resume | FakeWallet mints cannot pay each other, so moves were tested for protocol and bookkeeping only (docs/WALLET.md:107-122). |
| Identity (GAPS D5) | commit c014b41; test/identity.test.ts | One secret per creator; NIP-D8 recovery; site relays following chains | No rotation NIP is merged. Without OpenTimestamps, conflicts are "contested" and pins are trust on first use (docs/plans/POC_PLAN.md:165-166; docs/TUBE.md:249-262). |
| Endowments (GAPS D10) | commits 911d36d, 6333aa2; test/endowment.test.ts; test/endowment-backup.test.ts | NUT-11 behaviour on Nutshell 0.22.1; auditor quorum | The main path stays open after the locktime; `n_sigs` binds only the main path; `SIG_INPUTS` signatures work with any outputs, hence `SIG_ALL` (docs/BACKUPS.md:242-261). The first full run caught a bug: the cheat was paid all three periods, because auditors in one process shared one record object (docs/BACKUPS.md:316-319). |
| Spam and fake demand (D2, D8) | commit 219ec78; test/antispam.test.ts; test/fake-demand.test.ts | NIP-13 on comments and wanted notes; seeder weighting | Fail-first: 200 free notes made a seeder copy a video nobody watches. After the change, 2,000 do not (docs/SEEDING.md:140, :149-150). |
| **Regtest Lightning (2026-12-21, not yet in the docs)** | uncommitted changes in src/lib/mint-purse.ts, src/lib/state-db.ts, src/lib/viewer-wallet.ts; untracked test/regtest.test.ts | Moves between two Nutshell mints on two LND regtest nodes with a channel | Two bugs found and fixed in src/lib/mint-purse.ts, plus one change in the viewer wallet. See below. |

### Regtest findings, 2026-12-21

**(a) A move held the purse's lock while waiting for the melt.** A Lightning payment stuck in flight then blocked every redemption at that mint.
- The fix: the melt now runs outside the purse's queue (src/lib/mint-purse.ts:239-248).
- The outcome is applied once, by whichever comes first: the melt's answer or a periodic `settleMoves()`. Both go through `applyMelt` and `settleMelt`, which act only while the move is still `melting` (:266-310). The key server runs `settleMoves` every 30 s when it has several mints (src/lib/keyserver.ts:221-227).
- Test: a hung move (payee node paused with `docker pause`) does not block a redemption; it survives a restart and finishes (test/regtest.test.ts:117-198).

**(b) After a crash, the change of a melt still in flight was not recovered.** Later operations had marked the NUT-13 counters past its change outputs as saved.
- The fix: when cashu-ts reserves the NUT-13 counters for the melt's change outputs, the move records that exact range (`onCountersReserved`, src/lib/mint-purse.ts:57-58, :244-247). After a crash it restores exactly that range (src/lib/mint-purse.ts:296; `recoverRange`, src/lib/state-db.ts:268). A counters snapshot taken when the move is recorded (:59-64, :234) is the fallback for a crash between reserving and recording; it uses the `since` parameter of `recover` (src/lib/state-db.ts:283).
- Test: the range is recorded (test/regtest.test.ts:165), and after recovery the fee matches a plain move's fee (:183).

**Viewer wallet, same day.** `ViewerWallet.payInvoice` also runs the melt outside the wallet queue (src/lib/viewer-wallet.ts:187-196). Proofs are held aside and saved before the mint sees them (:143-153).
- A browser wallet without deterministic secrets loses the fee-reserve change of a payment interrupted by a crash. The project measured 34 sat lost on a 30-sat payment that held a 64-sat proof.
- The test asserts the balance after such a payment and logs the amount not recovered (test/regtest.test.ts:106-110). `settlePending` drops the change on PAID (src/lib/viewer-wallet.ts:204-208).

---

## 6. Known open issues

### 6.1 docs/GAPS.md rows not marked fixed

| ID | Summary | Status in GAPS.md |
|---|---|---|
| P6 (docs/GAPS.md:22) | The mint holds the money | Spread over several mints, not removed. Real Lightning moves are not shown there. Release agents, commission and the watchtower use the primary mint only. |
| P7 (:23) | You pay before you get the key | Open. Loss bounded to one segment. |
| P8 (:24) | Commission is an IOU | Open |
| P9 (:25) | Commission comes in fractions of a sat | "A millisat mint makes it exact"; not marked fixed |
| P10 (:26) | Self-referral | Mitigated (creators list allowed sites) |
| T3 (:34) | A site's curation is only as honest as the site | Inherent; made visible, not prevented |
| C1 (:40) | Paying doesn't stop sharing | Inherent |
| C2 (:41) | A sponsoring site can buy each key once and reuse it | Inherent |
| V1 (:47) | Network metadata (IP, timing) | Open: Tor or Oblivious HTTP |
| V2 (:48) | A channel links purchases | Trade-off. Default stays `online`; channels opt-in |
| V4 (:50) | Comments from one browser are linkable | Open |
| D2 (:58) | Spam | Mitigated, not solved (PoW prices out bulk spam only) |
| D3 (:59) | Search and recommendations are weak | Open |
| D4 (:60) | Mirrors hold encrypted blobs they can't inspect | Open |
| D6 (:62) | Titles, descriptions, thumbnails are public | By design |
| D7 (:69) | Demo servers are minimal; other clients can't play | Open |
| D8 (:63) | Demand signals can be faked | Mitigated; an attacker who pays the work still triggers copies |
| D9 (:64) | Seeders see who fetches what; a seeder channel links purchases | Inherent |
| D11 (:66) | One operator can run many storage hosts | Open |
| D12 (:67) | A market needs fine-grained money | Open (use a millisat mint) |
| D13 (:68) | Reputation rests on whom a buyer trusts | Open |
| E3 (:78) | Sponsorship limits are per IP | Open |
| E4 (:79) | Site policy is a JSON file, no admin interface | Open |

### 6.2 Rows marked fixed or "mostly fixed" with stated residuals

| ID | Residual stated in GAPS.md |
|---|---|
| T1 (:32) | Colluding agents; Tor |
| T2 (:33) | A tower cannot help with a blocked ordinary close |
| V3 (:49) | A 2-of-2 `SIG_ALL` swap is visible as channel activity; amounts and timing correlate |
| V5 (:51) | The pocket and channel keys stay in the site's storage |
| D1 (:57) | D11 and D10's limits |
| D5 (:61) | No timestamps (NIP-03); backdated events by a stolen key; creators who never committed a recovery key; keeping the words in a signer |
| D10 (:65) | A colluding auditor quorum can take unclaimed pay, even after the locktime; one mint for years; fixed amounts; fixed auditor set; stale public record |
| M1 (:75) | No live streams |
| E1 (:76) | A commission payout lost in a crash is paid again |
| E2 (:77) | Mostly fixed; CPU-bound |
| **E5 (:81)** | **On mints without NUT-03 PR #463 (all three demo mints, 0.22.1), ordinary channels are still exposed to the blocked close.** Detected, and capped by `closeAbove` (500 sat in the demo, src/cli/tube-demo.ts:131). |

### 6.3 docs/plans/POC_PLAN.md, "Later / open" (lines 168-180)

- The channel draft's V3 extension (MuSig2 cooperative close) (:169).
- Watchtower closing expiring channels for offline creators with separate channel and payout keys (:170). A watchtower is built; separate keys are not.
- Key-release agents holding k-of-k XOR shares, paid per share (:171). The built version uses Shamir (src/lib/release.ts:22).
- Backups: spreading pieces by operator, network or region; endowments over several mints with separate auditor sets (:172).
- Commission escrow or atomic splits (:173).
- Curators (NIP-51); paying mirrors per byte; pay-to-comment (NIP-61) (:174).
- OpenTimestamps on rotation events (:175).
- Mints on real Lightning to show a move end to end; federated mints (:176). The regtest work in section 5 addresses the first part.
- A threshold key-release committee (:177). Marked pending in the plan.
- A ZK eligibility proof (age) (:178). Marked pending in the plan.
- Manifest discovery over Nostr; segments over BitTorrent or IPFS (:179). Marked pending in the plan.
- ZK contingent payment (:180). Marked pending in the plan.
- Phase 10 is still headed "IN PROGRESS" (:103), although every task item under it (lines 104-148) is marked done.

### 6.4 TODO / FIXME / XXX

`grep -rnE "TODO|FIXME|XXX|HACK" src test scripts` found no matches.

### 6.5 Documentation that contradicts the code

- docs/FINDINGS.md:67 says the used-secrets list "lives in memory". It is in SQLite since E1 (src/lib/keyserver.ts:205).
- docs/FINDINGS.md:163 says channel state persistence is "not yet done". It is done (src/lib/channel-receiver.ts:173-186).
- docs/SEEDING.md:19-20 and :36 list the watchtower and key-release agents as "designed" and "not built". Both are built (src/tube/watchtower.ts, src/tube/release-agent.ts).
- docs/KEY_RELEASE.md:29-30 says nobody else can replace a creator's shares. See the observation in 2.10.

### 6.6 Additional observations from preparing this packet (AI agent; 1, 3 and 7 since fixed)

These come from reading the code. Unless marked fixed, none is confirmed by a test, and each needs checking.

1. **Duplicate proofs in one locked token.** As of `175645b`, `acceptLockedProofs` checks `seen` for every proof before adding any of them (at `175645b`: src/lib/locked.ts:81, :97). It then sums every proof (:98). A token that lists the same proof twice may count twice and pass the price check. The duplicated batch would then fail at the mint. The failure path drops only SPENT proofs and re-queues the rest (src/lib/mint-purse.ts:182-188), so one bad proof may keep a whole batch from redeeming. That could last until the refund locktimes pass. `checkSharePayment` had the same pattern (at `175645b`: src/lib/release.ts:162, :184).
   **Fixed (2026-12-21), confirmed:** both `acceptLockedProofs` and `checkSharePayment` now reject a secret that appears twice in one payment (src/lib/locked.ts:83, src/lib/release.ts:163). Test: test/locked.test.ts, "rejects a locked proof presented twice".
2. **Other ways to poison a batch.** `acceptLockedProofs` does not look at `sigflag` or unknown tags (src/lib/locked.ts:92-99). Whether a `SIG_ALL` proof accepted offline breaks the shared batch swap at the mint is unclear.
3. **Replay of a locked proof without a locktime.** As of `175645b`, a proof with no `locktime` was accepted (`git show 175645b:src/lib/locked.ts`, lines 92-93). Its used-secret entry expires 8 days later (src/lib/keyserver.ts:145-154, :212). The table is pruned at start-up (src/lib/keyserver.ts:188). After that, the same, already redeemed proof would be accepted offline again and a key released. The batch would then drop it as spent.
   **Fixed (2026-12-21), confirmed:** offline acceptance now requires a refund locktime ("no refund locktime: pay online instead", src/lib/locked.ts:97-98). The project's own clients always set one. Test: test/locked.test.ts, "rejects a lock with no refund locktime".
4. **Free retry without a signature check.** A channel request for an item sold on that channel in the last 120 s is served without checking the signature or the request code (src/lib/channel-receiver.ts:611-612). Only the channel id and a well-formed header are needed. The docs describe this as an "exact retry" (docs/CHANNELS.md:154; docs/GAPS.md:41).
5. **The request code is compared with `!==`** (src/lib/channel-receiver.ts:620), not in constant time.
6. **The close request has no nonce or time** (src/lib/channel-wire.ts:101-105). One observed close signature can be replayed against the same channel.
7. **Recovery from given counters may re-add outputs sent away.** `recover(…, since)` keeps every unspent output not in the purse (src/lib/state-db.ts:283-296). An output created after the melt started and handed out (for example an unlocked watchtower fee token, src/lib/keyserver.ts:293-297) and not yet redeemed by its payee could be re-added to the purse. Whether this can happen in practice is unclear.
   **Fixed (2026-12-21); not shown to happen, closed anyway:** moves now record the exact NUT-13 counter range of the melt's change outputs (cashu-ts `onCountersReserved`), and recovery restores only that range (`recoverRange` in src/lib/state-db.ts). The counter snapshot is kept only as a fallback, for a crash in the milliseconds between reserving the range and recording it. Test: test/regtest.test.ts asserts that the range is on record and that the fee after recovery equals a plain move's.
8. **Watchtower fee proofs are not stored** (src/tube/watchtower.ts:175-178).
9. **Release-agent shares can be overwritten** by replaying the public terms event (2.10).
10. **Auditor records are unauthenticated** (2.8).
11. **The vault demo server sends no security headers** (src/cli/tube-demo.ts:154): no CSP and no `frame-ancestors`. The popup checks `window.opener` and `#popup` (src/web/vault/vault.ts:75, :168). An allowance granted "daily" lets any page at that origin pull up to `max(100, 4 × amount)` a day with no prompt (src/web/vault/vault.ts:163, :174).

---

## 7. Suggested audit focus

In priority order. Each item says why it matters.

1. **Offline acceptance in the key server: locked proofs and channel payments.**
   - Why: the key goes out before the mint sees the payment. Any accepted-but-invalid payment is a free key, and any accepted proof that cannot be redeemed is lost.
   - Code: src/lib/locked.ts:74-105; src/lib/keyserver.ts:460-496; src/lib/channel-receiver.ts:562-645; src/lib/spilman/receiver.ts:238-305.
   - Observations 1 to 5 in 6.6 are starting points.
2. **The Spilman implementation and its rerandomized mode.**
   - Why: it is a hand-written implementation of an unmerged draft (rows 1-15 of section 4). It has a known protocol flaw in ordinary mode (E5), and that mode is what the demo runs.
   - Check:
     - derivations and point arithmetic (src/lib/spilman/derive.ts, rerandomize.ts);
     - the funding check (src/lib/spilman/channel.ts:271-306);
     - the digest (:367-385);
     - recovery rules (:466-484; settle.ts);
     - whether `closeAbove` and the detection bound the loss as docs/CHANNELS.md:120-125 claims.
3. **State-DB crash consistency and the multi-mint moves.**
   - Why: the money's safety rests on "written before the key goes out" and on NUT-13 recovery.
   - Check:
     - group commit and `durable()` (src/lib/state-db.ts:84-133);
     - `atomic` savepoints (:137-181);
     - counter reservation before mint calls (:229-258);
     - `markSaved` ordering (src/lib/mint-purse.ts:142-150);
     - the new out-of-queue melt logic (src/lib/mint-purse.ts:222-310), which is uncommitted and one day old;
     - observation 7.
4. **The vault's origin isolation and browser-held secrets.**
   - Why: viewer money and the 12 words sit in localStorage with no encryption (section 3).
   - Check:
     - the postMessage protocol (src/web/vault/vault.ts:138-192; src/web/vault-client.ts);
     - the allowance rules (vault.ts:59-72, :174);
     - the lack of headers (observation 11);
     - channel keys and the pocket remaining on the site's origin (docs/WALLET.md:39).
5. **Creator key derivation and identity recovery.**
   - Why: one secret now gives the identity, the money lock and the manifests (src/tube/creator-keys.ts). Recovery follows a draft NIP without timestamps (src/tube/identity.ts:139-187).
   - Check: the own-design HKDF and reduction (rows 25-26), and the contested and pin logic.
6. **Authentication on the auxiliary services.**
   - Why: these services are new and lightly tested.
   - Check:
     - watchtower uploads (src/tube/watchtower.ts:152-186);
     - release-agent uploads (src/tube/release-agent.ts:135-153; observation 9);
     - auditor uploads and reviews (src/tube/endowment.ts:162-259, :480-501; observation 10);
     - commission claims (src/lib/keyserver.ts:157-175, :525-560).
7. **Own-design constructions with integrity roles:**
   - canonical JSON (src/lib/canonical.ts);
   - the Merkle proofs (src/lib/merkle.ts:68-92);
   - the erasure code, which is protected by hashes but hand-written (src/lib/erasure.ts).
8. **Privacy claims.**
   - Why: privacy is the project's stated priority (docs/PERFORMANCE.md:56).
   - Check what each party learns (section 2): plain P2PK locks expose the creator's lock key to the mint (src/lib/locked.ts:57), the referrer header (src/web/session.ts:366), and channel linkability (GAPS V2). Then compare these with the claims in docs/FINDINGS.md:88-93.

### Not verified while preparing this packet

- No server, test or demo was run. Every behaviour above comes from reading code, tests and docs.
- The "34 sat" figure in section 5 comes from the project's own report. The test pins the resulting balance and logs the loss (test/regtest.test.ts:109-110); the 34 figure itself was not reproduced here.
- Whether the canonical JSON in row 30 matches RFC 8785 in every case is unclear.
