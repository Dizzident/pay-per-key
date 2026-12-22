#!/usr/bin/env node
/**
 * ppk-min-client: a second, independent client for paid encrypted media.
 *
 * Written from the drafts alone (docs/spec/drafts/nip-xx-paid-encrypted-media.md
 * and docs/spec/drafts/nut-24-segment-keys.md). It does not import anything from
 * this repository's src/: only nostr-tools, cashu-ts and node:crypto. It
 *
 *   1. finds a video on the given relays (NIP-71, kind 34235, `#t`),
 *   2. fetches the manifest by hash from Blossom (BUD-01), from the imeta url,
 *      its fallbacks, or the author's kind 10063 servers (BUD-03),
 *   3. verifies the manifest (sha256 = imeta x, Ed25519 signature over
 *      canonical JSON, contentId, d tag),
 *   4. if the event has the HLS imeta, fetches that playlist by hash and checks
 *      it says what the manifest says (segment hashes, IVs, key URIs),
 *   5. mints test ecash (NUT-04) and, per segment, fetches the ciphertext by
 *      hash, verifies it, asks for the key (HTTP 402 + X-Cashu, NUT-24/NUT-18),
 *      pays with a cashuB token, decrypts (AES-128-CBC, the manifest's IV) and
 *      checks the plaintext hash,
 *   6. writes the decrypted MPEG-TS to --out and prints a JSON summary.
 *
 * Usage:
 *   node interop/ppk-min-client.mjs --relay ws://127.0.0.1:7001 [--relay …]
 *     [--t pay-per-key] [--d <contentId>] [--mint <url>] [--budget 64]
 *     [--max-price 10] --out video.ts
 *
 * The mint must pay its own invoices (a test mint such as Nutshell with
 * FakeWallet): this client never pays Lightning.
 */
import { createHash, createDecipheriv, createPublicKey, verify } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { SimplePool } from 'nostr-tools/pool';
import { verifyEvent } from 'nostr-tools/pure';
import { Wallet, MintQuoteState, decodePaymentRequest, getEncodedToken } from '@cashu/cashu-ts';

const MANIFEST_MIME = 'application/vnd.pay-per-key.manifest+json';
const HLS_MIME = /^application\/(x-mpegurl|vnd\.apple\.mpegurl)$/i;
const HEX64 = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------- arguments
const args = { relay: [], t: 'pay-per-key', budget: '64', 'max-price': '10' };
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i].replace(/^--/, '');
  const v = process.argv[i + 1];
  if (k === 'relay') args.relay.push(v);
  else args[k] = v;
}
if (!args.relay.length || !args.out) {
  console.error('usage: ppk-min-client --relay <ws url> [--t tag] [--d contentId] [--mint url] [--budget sats] [--max-price sats] --out file.ts');
  process.exit(2);
}
const log = (msg) => console.error(`[min-client] ${msg}`);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (msg) => {
  throw new Error(msg);
};

// ---------------------------------------------------------------- 1. discover (NIP-71)
const pool = new SimplePool();
const events = (await pool.querySync(args.relay, { kinds: [34235], '#t': [args.t] }, { maxWait: 3000 })).filter(verifyEvent);
const imetas = (ev) =>
  ev.tags
    .filter((t) => t[0] === 'imeta')
    .map((t) => {
      const f = {};
      for (const entry of t.slice(1)) {
        const sp = entry.indexOf(' ');
        if (sp > 0) (f[entry.slice(0, sp)] ??= []).push(entry.slice(sp + 1));
      }
      return f;
    });
const candidates = events
  .map((ev) => {
    const all = imetas(ev);
    const manifest = all.find((f) => (f.m ?? []).some((m) => m.toLowerCase() === MANIFEST_MIME));
    const hls = all.find((f) => (f.m ?? []).some((m) => HLS_MIME.test(m)));
    const d = ev.tags.find((t) => t[0] === 'd')?.[1];
    return manifest && HEX64.test(manifest.x?.[0] ?? '') && d ? { ev, d, manifest, hls } : undefined;
  })
  .filter((c) => c && (!args.d || c.d === args.d))
  .sort((a, b) => b.ev.created_at - a.ev.created_at);
const video = candidates[0] ?? fail(`no paid video tagged #${args.t} on ${args.relay.join(', ')}`);
const title = video.ev.tags.find((t) => t[0] === 'title')?.[1] ?? '(untitled)';
log(`found "${title}" (${video.d}) by ${video.ev.pubkey.slice(0, 12)}…`);

// The author's Blossom servers (BUD-03), for when the announced URLs fail.
const serverList = (await pool.querySync(args.relay, { kinds: [10063], authors: [video.ev.pubkey] }, { maxWait: 2000 }))
  .filter(verifyEvent)
  .sort((a, b) => b.created_at - a.created_at)[0];
const authorServers = (serverList?.tags ?? []).filter((t) => t[0] === 'server').map((t) => t[1].replace(/\/$/, ''));
pool.close(args.relay);

/** GET a blob by sha256 from the first source that returns the right bytes (BUD-01; BUD-03 fallback). */
async function blobByHash(sha, urls, ext = '') {
  const sources = [...urls, ...authorServers.map((s) => `${s}/${sha}${ext}`)];
  for (const url of [...new Set(sources)]) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha256(bytes) === sha) return { bytes, url };
      log(`${url} sent bytes that do not match ${sha.slice(0, 12)}…: skipped`);
    } catch {
      /* next source */
    }
  }
  fail(`no source has blob ${sha}`);
}

// ---------------------------------------------------------------- 2–3. manifest
function canonicalJson(v) {
  if (v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) fail('non-finite number in manifest');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object')
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`;
  fail(`unsupported JSON type ${typeof v}`);
}

const manifestSha = video.manifest.x[0];
const got = await blobByHash(manifestSha, [...(video.manifest.url ?? []), ...(video.manifest.fallback ?? [])], '.json');
log(`manifest from ${new URL(got.url).origin}: sha256 matches the event`);
const { manifest: m, signature } = JSON.parse(new TextDecoder().decode(got.bytes));
if (m?.version !== 1) fail('unsupported manifest version');
const creatorKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: m.creator }, format: 'jwk' });
if (!verify(null, Buffer.from(canonicalJson(m)), creatorKey, Buffer.from(signature, 'base64url'))) fail('manifest signature is not valid');
const contentId = sha256(Buffer.from(canonicalJson({ creator: m.creator, title: m.title, createdAt: m.createdAt, segments: m.segments.map((s) => s.cipherSha256) }))).slice(0, 32);
if (contentId !== m.contentId) fail('manifest contentId does not match its contents');
if (video.d !== m.contentId) fail('event d tag does not name this manifest');
if (!m.segments.every((s, i) => s.index === i && Number.isInteger(s.price) && s.price >= 0 && HEX64.test(s.cipherSha256) && HEX64.test(s.plainSha256) && /^[0-9a-f]{32}$/.test(s.iv)))
  fail('malformed segments');
const maxPrice = Math.max(...m.segments.map((s) => s.price));
if (maxPrice > Number(args['max-price'])) fail(`manifest asks ${maxPrice} ${m.unit} per segment, more than --max-price`);
log(`manifest signed by ${m.creator.slice(0, 12)}…; ${m.segments.length} segments, up to ${maxPrice} ${m.unit} each; keys at ${m.keyServer}`);

// ---------------------------------------------------------------- 4. the HLS form, if announced
let segmentUrl = (s) => [];
if (video.hls && HEX64.test(video.hls.x?.[0] ?? '')) {
  const pl = await blobByHash(video.hls.x[0], [...(video.hls.url ?? []), ...(video.hls.fallback ?? [])], '.m3u8');
  let text = new TextDecoder().decode(pl.bytes);
  let base = pl.url;
  if (text.includes('#EXT-X-STREAM-INF')) {
    // Master playlist: the first variant is the main rendition (the manifest's `segments`).
    const variant = text.split('\n').find((l) => l && !l.startsWith('#'));
    const vsha = /([0-9a-f]{64})/.exec(variant ?? '')?.[1] ?? fail('master playlist variant is not hash-addressed');
    const v = await blobByHash(vsha, [new URL(variant, base).href], '.m3u8');
    text = new TextDecoder().decode(v.bytes);
    base = v.url;
  }
  const keys = [...text.matchAll(/#EXT-X-KEY:METHOD=AES-128,URI="([^"]+)",IV=0x([0-9a-f]{32})/g)];
  const uris = text.split('\n').filter((l) => l && !l.startsWith('#'));
  if (keys.length !== m.segments.length || uris.length !== m.segments.length) fail('HLS playlist and manifest disagree on the segment count');
  m.segments.forEach((s, i) => {
    if (keys[i][1] !== `${m.keyServer}/content/${m.contentId}/key/${i}`) fail(`HLS key URI ${i} is not the manifest's key server`);
    if (keys[i][2] !== s.iv) fail(`HLS IV ${i} differs from the manifest`);
    if (!uris[i].includes(s.cipherSha256)) fail(`HLS segment ${i} is not the manifest's ciphertext`);
  });
  segmentUrl = (s) => [new URL(uris[s.index], base).href];
  log(`HLS playlist from ${new URL(pl.url).origin} agrees with the manifest`);
}

// ---------------------------------------------------------------- 5. pay per key
const mintUrl = args.mint ?? m.mints[0];
if (!m.mints.includes(mintUrl)) fail(`the manifest does not list ${mintUrl}`);
const wallet = new Wallet(mintUrl, { unit: m.unit });
await wallet.loadMint();
const quote = await wallet.createMintQuoteBolt11(Number(args.budget));
for (let i = 0; ; i++) {
  const q = await wallet.checkMintQuoteBolt11(quote.quote);
  if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) break;
  if (i > 60) fail('the mint did not settle its invoice (is it a test mint?)');
  await new Promise((r) => setTimeout(r, 500));
}
let proofs = await wallet.mintProofsBolt11(Number(args.budget), quote.quote);
const balance = () => proofs.reduce((t, p) => t + (typeof p.amount === 'object' ? p.amount.toNumber() : p.amount), 0);
log(`minted ${balance()} ${m.unit} at ${mintUrl}`);

const plain = [];
let paid = 0;
for (const s of m.segments) {
  const cipher = (await blobByHash(s.cipherSha256, [...segmentUrl(s), ...new Set([...(video.manifest.url ?? []), ...(video.manifest.fallback ?? [])].map((u) => `${new URL(u).origin}/${s.cipherSha256}`))], '.ts')).bytes;

  const keyUrl = `${m.keyServer}/content/${m.contentId}/key/${s.index}`;
  const challenge = await fetch(keyUrl);
  if (challenge.status !== 402) fail(`key ${s.index}: expected 402, got ${challenge.status}`);
  const pr = decodePaymentRequest(challenge.headers.get('X-Cashu') ?? fail('402 without X-Cashu'));
  const amount = pr.amount?.toNumber() ?? fail('payment request without an amount');
  if (amount > s.price) fail(`key ${s.index}: asks ${amount}, the signed manifest says ${s.price}`);
  if (pr.unit && pr.unit !== m.unit) fail(`key ${s.index}: unit ${pr.unit}, manifest ${m.unit}`);
  if (pr.mints?.length && !pr.mints.includes(mintUrl)) fail(`key ${s.index}: our mint is not accepted (${pr.mints.join(', ')})`);

  const { keep, send } = await wallet.send(amount, proofs, { includeFees: true });
  const token = getEncodedToken({ mint: mintUrl, unit: m.unit, proofs: send });
  const res = await fetch(keyUrl, { headers: { 'X-Cashu': token } });
  if (res.status !== 200) {
    proofs = [...keep, ...send]; // not spent by the server: keep them (a real wallet would also check their state)
    fail(`key ${s.index}: payment refused (${res.status} ${await res.text()})`);
  }
  proofs = keep;
  paid += amount;
  const key = Buffer.from(await res.arrayBuffer());
  if (key.length !== 16) fail(`key ${s.index}: ${key.length} bytes, not 16`);

  const d = createDecipheriv('aes-128-cbc', key, Buffer.from(s.iv, 'hex'));
  const bytes = Buffer.concat([d.update(cipher), d.final()]);
  if (sha256(bytes) !== s.plainSha256) fail(`key ${s.index}: decrypts to the wrong plaintext (a bad key; do not pay for more)`);
  plain.push(bytes);
  log(`segment ${s.index}: ${cipher.length} bytes verified, key bought for ${amount} ${m.unit}, plaintext verified`);
}

// ---------------------------------------------------------------- 6. output
await writeFile(args.out, Buffer.concat(plain));
const summary = { title, contentId: m.contentId, author: video.ev.pubkey, segments: m.segments.length, paid, unit: m.unit, left: balance(), usedHls: !!video.hls, out: args.out };
console.log(JSON.stringify(summary));
process.exit(0);
