# NUT-24 profile: selling HLS segment keys

`draft` `optional` `local draft: not submitted anywhere`

`profile of: NUT-24 (HTTP 402), NUT-18 (payment requests)` · `used by: nip-xx-paid-encrypted-media.md`

This profile pins down how a key server sells AES-128 HLS segment keys for Cashu ecash over HTTP 402, so that any NUT-24 wallet can buy them. It adds no new Cashu messages. Everything is NUT-24 and NUT-18 as written, plus the choices below.

Labels used below:

- **[standard]**: NUT-24 or NUT-18 as written.
- **[profile]**: a choice this profile makes within them.
- **[extension]**: optional, specific to the reference implementation (pay-per-key); clients and servers may ignore it.

## 1. Resource [profile]

```
GET <keyServer>/content/<contentId>/key/<index>
```

- `keyServer`, `contentId` and the segment count come from the creator's signed manifest (NIP draft §2). `index` is a decimal integer from 0.
- One key serves every rendition of that segment.
- Only `GET` is defined. Servers SHOULD answer `OPTIONS` for CORS.

## 2. Challenge [standard NUT-24, with profile fields]

A request without payment is answered:

```
HTTP/1.1 402 Payment Required
X-Cashu: creqA…
```

The decoded NUT-18 request:

| Field | Value |
|---|---|
| `a` | The price of this key, an integer in `u`. It MUST NOT exceed the segment's `price` in the manifest. [profile] |
| `u` | The manifest's `unit`. [profile] |
| `m` | The mints the server will take this payment at: a non-empty subset of the manifest's `mints`, preferred first. A server near a limit at some mint MAY leave that mint out. [profile] |
| `s` | `true`: single use. [profile] |
| `i` | Opaque. Clients MUST NOT depend on its form. |
| `d` | Optional human-readable description. |
| `t` | Absent: payment is in-band (NUT-24). |
| `nut10` | Optional. When present, it is a P2PK lock to the server's key (NUT-11). See §4. |

- Wallets MUST accept `creqA` and `creqB` (NUT-24). The reference server sends `creqA`.
- If no mint can take a payment, the server answers `503` instead of `402`.

A client MUST check the challenge against the verified manifest before paying:

- `a` ≤ the segment's `price`;
- `u` = the manifest's `unit`;
- `m` includes a mint it holds ecash at.

If any check fails, it MUST NOT pay.

## 3. Payment [standard NUT-24, one profile rule]

The client repeats the same `GET` with:

```
X-Cashu: cashuB…
```

- The token is from a mint in `m`, in unit `u`.
- **[profile] Fees:** the token's value MUST be at least `a` plus the mint's input fee for the token's proofs (NUT-02). The server swaps the proofs at once, and that swap pays that fee. NUT-24 as written says only "greater than or equal to the `a` amount".
- Overpayment is kept: there is no change. Clients SHOULD send exactly `a` plus fees. With cashu-ts: `wallet.send(a, proofs, { includeFees: true })`.

Answers:

| Status | When | Body |
|---|---|---|
| `200` | Paid. | Exactly 16 bytes: the AES-128 key. `Content-Type: application/octet-stream`, `Cache-Control: no-store`. [profile] |
| `400` | Malformed token; mint not in `m`; wrong unit; too little; already spent; a lock that does not satisfy `nut10`. [standard NUT-24] | A short reason, `text/plain`. |
| `404` | Unknown `contentId` or `index`. | |
| `503` | The server takes no payment now (see §2). | |

- A server MUST make the payment final before it returns the key. Either it redeems the proofs at the mint (a swap), or it accepts proofs locked to its own key whose locktime is far enough ahead (see §4).
- A replayed token MUST fail.
- On a `400` the token was not taken. A client SHOULD check its proofs' state (NUT-07) before reusing them.

The client then checks that the key decrypts the segment to the manifest's `plainSha256` (NIP draft §6). If it does not, the client stops paying this server for this content.

## 4. Locked proofs [standard NUT-18 `nut10`; profile and deviation]

A server that can accept proofs offline advertises `nut10` = `{ "k": "P2PK", "d": <its compressed secp256k1 key> }`.

- Proofs locked that way (NUT-11) can be accepted without a mint call, then redeemed in batches.
- **[profile]** The server MAY require a minimum locktime on such proofs, so that it has time to redeem them before the payer's refund path opens. The reference server requires 600 s.
- **Deviation:** NUT-18 calls `nut10` a required locking condition. The reference server advertises it as a preference: it also accepts unlocked tokens, and redeems those at once. A strict NUT-18 wallet will lock, and that is accepted. A wallet that ignores `nut10` is accepted too.

## 5. CORS [profile]

For browser clients, the server SHOULD send:

- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Headers: X-Cashu` (and the extension headers below)
- `Access-Control-Expose-Headers: X-Cashu` (and the extension headers below)

## 6. Privacy [profile]

- The key server learns, per request:
  - the network address;
  - the content and segment;
  - the time;
  - the mint and the amount.
- The ecash is unlinkable to its withdrawal (blind signatures, NUT-00).
- Clients SHOULD NOT send cookies, `Authorization`, `Referer` or other identifying headers on key requests.
- Key requests SHOULD be made only once the viewer has asked to play (the NIP draft explains the prefetch leak).

## 7. Extensions [extension]

None of these is needed to buy a key.

### 7.1 Payment channels

- When the server accepts them, the 402 also carries `X-PPK-Channels: /channel/info`. This is a path on the key server that describes the channels it takes.
- A client opens a channel per the Spilman NUT draft (`docs/spec/nut-xx-spilman-0b88306.md`, via `POST /channel/open`).
- It then pays each key with this header instead of `X-Cashu`:
  ```
  X-PPK-Channel: {"channel_id":"<64 hex>","balance":<int>,"signature":"<128 hex>"[,"code":"<32 hex>"]}
  ```
  - The header holds a balance update signed per that draft.
  - `code` binds one request to a balance already signed ahead. It is an HMAC under the channel secret over `ppk-key-request|<channel_id>|<path>|<balance>`.
  - The answers are those of §3.
- See `docs/CHANNELS.md`.

### 7.2 Referral commission

- A request MAY carry `X-PPK-Referrer: <64-hex site pubkey>` and `X-PPK-Commission: <percent>`.
- If the creator's terms allow it, the server credits the site and answers with `X-PPK-Commission-Credited: <msat>`.
- See `docs/TUBE.md`, "Commission for the site that sent the viewer".

### 7.3 Key-release agents

Threshold holders of key shares sell the shares under their own 402s while the creator's server is down. See `docs/KEY_RELEASE.md`.

## 8. Example

```
> GET /content/7e8ba1c8b131bf029247e370d1eb7d67/key/0
< 402 Payment Required
< X-Cashu: creqApWF0gaNhdGVub3N0cmFhW…         (a=2, u=sat, m=["http://127.0.0.1:3338"], s=true)

> GET /content/7e8ba1c8b131bf029247e370d1eb7d67/key/0
> X-Cashu: cashuBo2FteBVodHRwOi8vMTI3LjAuMC4xOjMzMzhhdWNzYXRhdIGi…
< 200 OK
< Content-Type: application/octet-stream
< <16 bytes>
```
