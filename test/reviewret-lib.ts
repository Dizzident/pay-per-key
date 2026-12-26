/** Shared by the reviewret-*.test.ts files: small hand-made videos, plain hosts and seeders, all on port 0 on loopback. */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaymentRequest } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { encryptSegment, generateCreatorKeys, newIv, newSegmentKey, signManifest, type CreatorKeys } from '../src/lib/crypto.ts';
import { computeContentId, type Manifest } from '../src/lib/manifest.ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { pubkeyOf, seedOfferEvent, type NostrEvent, RelayPool } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder, type SeederOptions } from '../src/tube/seeder.ts';
import { startRetainerAgent, type RetainerPolicy } from '../src/tube/retainer.ts';
import type { CapacityOrder } from '../src/tube/capacity.ts';
import type { OhttpClient } from '../src/lib/ohttp.ts';

export const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
export const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
export const noMint = !up && `no mint at ${MINT}`;
export const newSk = () => bytesToHex(generateSecretKey());
export const now = () => Math.floor(Date.now() / 1000);
export const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function until(ok: () => boolean | Promise<boolean>, ms = 15_000, every = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return true;
    await sleep(every);
  }
  return false;
}

/** Things to undo, last first. */
export class Cleanup {
  private jobs: (() => unknown)[] = [];
  add(f: () => unknown) {
    this.jobs.push(f);
  }
  run = async () => {
    for (const f of this.jobs.reverse()) await Promise.race([Promise.resolve().then(f).catch(() => undefined), sleep(5000)]);
  };
}

export interface Video {
  manifest: Manifest;
  manifestSha256: string;
  /** The manifest file and every encrypted segment, by hash. */
  blobs: Map<string, Buffer>;
  keys: Buffer[];
}

/** A video of random bytes. `like`: another manifest (another creator, another title) that lists the same encrypted segments. */
export function makeVideo(o: { segments?: number; bytes?: number; title?: string; keyServer?: string; creator?: CreatorKeys; price?: number; like?: Video } = {}): Video {
  const creator = o.creator ?? generateCreatorKeys();
  const blobs = new Map<string, Buffer>();
  const keys: Buffer[] = [];
  const segments = o.like
    ? o.like.manifest.segments
    : Array.from({ length: o.segments ?? 6 }, (_, index) => {
        const plain = randomBytes(o.bytes ?? 2000);
        const key = newSegmentKey();
        const iv = newIv();
        const cipher = encryptSegment(plain, key, iv);
        keys.push(key);
        blobs.set(sha(cipher), cipher);
        return { index, uri: `seg${index}.ts`, duration: 4, iv: iv.toString('hex'), cipherSha256: sha(cipher), plainSha256: sha(plain), price: o.price ?? 1 };
      });
  const rest: Omit<Manifest, 'contentId'> = { version: 1, title: o.title ?? 'a video', creator: creator.publicKey, keyServer: o.keyServer ?? 'http://127.0.0.1:1', unit: 'sat', mints: [MINT], createdAt: new Date().toISOString(), segments };
  const signed = signManifest({ ...rest, contentId: computeContentId(rest) }, creator.privateKeyPem);
  const raw = Buffer.from(JSON.stringify(signed));
  if (o.like) for (const [k, b] of o.like.blobs) if (k !== o.like.manifestSha256) blobs.set(k, b);
  blobs.set(sha(raw), raw);
  return { manifest: signed.manifest, manifestSha256: sha(raw), blobs, keys: o.like ? o.like.keys : keys };
}

export async function listen(handler: (req: IncomingMessage, res: ServerResponse) => unknown): Promise<{ url: string; server: Server; close: () => void }> {
  const server = createServer((req, res) => void Promise.resolve(handler(req, res)).catch(() => res.destroy()));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, close: () => (server.closeAllConnections(), server.close()) };
}
export const bodyOf = async (req: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

/** A free host: every blob of these videos, or only their manifests. */
export async function host(videos: Video[], o: { only?: 'manifests' } = {}) {
  const hits: string[] = [];
  const s = await listen((req, res) => {
    const id = /^\/([0-9a-f]{64})/.exec(req.url ?? '')?.[1] ?? '';
    hits.push(req.url ?? '');
    const v = videos.find((x) => x.blobs.has(id));
    if (!v || (o.only && v.manifestSha256 !== id)) return res.writeHead(404).end();
    res.writeHead(200).end(v.blobs.get(id));
  });
  return { ...s, hits };
}

/** An honest seeder of this project. */
export const seeder = async (root: string, relays: RelayPool, o: Partial<SeederOptions> = {}) =>
  startSeeder({ name: 'Honest', dir: join(root, `seeder-${randomBytes(4).toString('hex')}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays, seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false, ...o });

export async function wallet(sats: number) {
  const w = await ViewerWallet.open(MINT);
  if (sats) await w.topUp(sats);
  return w;
}

export const challenge = (price = 1) => new PaymentRequest(undefined, undefined, price, 'sat', [MINT], undefined, true).toEncodedCreqA();
export const offer = (sk: string, v: Video, url: string, o: { price?: number; name?: string; expires?: number } = {}, tags: string[][] = []) =>
  seedOfferEvent({ name: o.name ?? 'S', manifestSha256: v.manifestSha256, url, price: o.price ?? 1, unit: 'sat', mint: MINT, expires: o.expires ?? now() + 3600 }, sk, tags);

/** Buy capacity from a seeder, as anyone with a Nostr key may. */
export async function buyCapacity(url: string, sk: string, v: Video, w: ViewerWallet, o: Partial<CapacityOrder> & { segments: number }) {
  const price = o.price ?? 1;
  const { token, cost } = await w.pay(o.segments * price);
  const order: CapacityOrder = {
    id: randomBytes(16).toString('hex'), contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: [], ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)),
    price, until: now() + 86_400, token, ...o,
  };
  const body = JSON.stringify(order);
  const res = await fetch(`${url}/capacity`, { method: 'POST', headers: { Authorization: authHeader('POST', `${url}/capacity`, sk, [['payload', sha(body)]]), 'Content-Type': 'application/json' }, body });
  return { status: res.status, body: (await res.json()) as NostrEvent & { error?: string }, cost, order };
}
/** A relay, a folder, a creator's keys and its agent, ready to run by `tick()`. */
export async function setup(clean: Cleanup, o: { video?: Video; sats?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-reviewret-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const pool = new RelayPool([relay.url]);
  clean.add(() => pool.close());
  const nostrSk = newSk();
  const lockSk = newSk();
  const video = o.video ?? makeVideo();
  const log: string[] = [];
  /** `sources`: where it says the video is, and where the tickets files go. */
  const agent = async (policy: Partial<RetainerPolicy>, more: { sats?: number; wallet?: ViewerWallet; sources?: string[]; testVia?: OhttpClient; videos?: () => Promise<{ manifest: Manifest; manifestSha256: string; sources: string[] }[]>; relays?: RelayPool; dbFile?: string } = {}) => {
    const w = more.wallet ?? (await wallet(more.sats ?? 200));
    const a = await startRetainerAgent({
      nostrSk, ticketSk: lockSk, dbFile: more.dbFile ?? join(root, `retainers-${randomBytes(4).toString('hex')}.db`), relays: more.relays ?? pool, wallet: w, checkMs: 0, testVia: more.testVia, log: (x) => void log.push(x),
      videos: more.videos ?? (async () => [{ manifest: video.manifest, manifestSha256: video.manifestSha256, sources: more.sources ?? [] }]),
      policy: { budgetPerDay: 200, maxSeeders: 3, firstSegments: 4, maxSegments: 16, minTests: 1, testEverySec: 0.001, minDelivered: 3, recordEverySec: 3600, ...policy },
    });
    clean.add(() => a.close());
    return { ...a, wallet: w };
  };
  return { root, relay, pool, nostrSk, lockSk, video, log, agent, ticketSk: ticketSecret(lockSk, video.manifest.contentId), creator: pubkeyOf(nostrSk) };
}
