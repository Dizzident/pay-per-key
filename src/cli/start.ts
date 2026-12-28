/**
 * One part of a network, run by whoever wants that part (docs/guide/): a site, a creator, or a seeder.
 *
 *   npm run start:site    -- --name "My site"                             a small network of its own, or, with --join, a site on another's
 *   npm run start:creator -- --name "Ada" --join http://127.0.0.1:9000    sells the videos put in its folder
 *   npm run start:seeder  -- --name "Sam" --join http://127.0.0.1:9000    is paid to serve videos that are wanted
 *
 * `--join` is the address of any site: it says which mint, relays and mirrors its network uses. What is given once is kept
 * in the folder (`--dir`), so the next start needs no options. Everything listens on this machine only.
 */
import { chatSetting } from '../lib/tiers.ts';
import { chatOf, moderatorFile } from '../tube/chat.ts';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { generateSecretKey } from 'nostr-tools/pure';
import { noEndSlashes } from '../lib/end-slashes.ts';
import { fileWallet, readRecord } from '../lib/file-store.ts';
import { bytesToHex } from '../lib/iso.ts';
import { keyFile } from '../lib/key-file.ts';
import { onceMintAnswers } from '../lib/keysets.ts';
import { startKeyServer } from '../lib/keyserver.ts';
import { newSecpKey } from '../lib/locked.ts';
import { jsonAtMost } from '../lib/read-limit.ts';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { writeWhole } from '../lib/write-whole.ts';
import { startBlossom } from '../tube/blossom.ts';
import { POW, RelayPool, pubkeyOf } from '../tube/nostr.ts';
import { announceKeys, creatorDir, loadOrCreateCreator, moveUnderWay, packagedVideo, publishProfile, publishVideo, recoveryFile, refreshOhttpPins, slugify } from '../tube/publish.ts';
import { startRelay } from '../tube/relay.ts';
import { startSeeder } from '../tube/seeder.ts';
import { startSite } from '../tube/site-server.ts';
import { buildWeb } from '../web/build.ts';
import { Services, startOhttp, startWalletPage, type Ohttp } from './parts.ts';
import { answersOk } from './probe.ts';

const TEST_MINT = 'http://127.0.0.1:3338';
const ROLES = ['site', 'creator', 'seeder'] as const;
type Role = (typeof ROLES)[number];
const role = process.argv[2] as Role;
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};
if (!ROLES.includes(role)) stop('usage: npm run start:site | start:creator | start:seeder -- --name "…" [--join http://…] (docs/guide/)');

const { values: given } = parseArgs({
  args: process.argv.slice(3),
  options: {
    /** Where everything of this part is kept: keys, money, videos. */
    dir: { type: 'string' },
    name: { type: 'string' },
    about: { type: 'string' },
    join: { type: 'string' },
    /** Only for a site with a network of its own. */
    mint: { type: 'string' },
    /** The first of the ports used (a site takes the seven after it too). */
    port: { type: 'string' },
    /** Sat for each segment (4 s of video), for a creator or a seeder. */
    price: { type: 'string' },
    /** The least that starting one of its videos costs a viewer, in sat, for a creator (0: no minimum). */
    'min-buy': { type: 'string' },
    /** A creator's videos have a chat: yes, no, or a file that says which tiers (docs/CHAT.md). */
    chat: { type: 'string' },
    /** Percent of each payment: most a site may take (creator), or what this site asks (site). */
    commission: { type: 'string' },
    /** Segments a second that a seeder serves at most. */
    speed: { type: 'string' },
  },
});
type Settings = { [k in Exclude<keyof typeof given, 'dir'>]?: string } & { /** Of a seeder: the mint whose ecash is in its folder. */ ecashOf?: string };

const dir = resolve(given.dir ?? join('out', `my-${role}`));
await mkdir(dir, { recursive: true, mode: 0o700 });
const settingsFile = join(dir, 'settings.json');
const { dir: _, ...options } = given;
const kept = await readRecord<Settings>(settingsFile);
const settings: Settings = { ...kept, ...options };
/** A whole number, or the reason why not. */
const whole = (what: keyof Settings, otherwise: number, most: number): number => {
  const n = settings[what] === undefined ? otherwise : Number(settings[what]);
  return Number.isInteger(n) && n >= 0 && n <= most ? n : stop(`--${what} must be a whole number from 0 to ${most}`);
};
const name = settings.name?.trim() || stop(`Say what it is called, once: npm run start:${role} -- --name "…"${role === 'site' ? '' : ' --join http://127.0.0.1:9000'}`);
if (role !== 'site' && !settings.join) stop(`Say which network, once, by the address of any site on it: --join http://127.0.0.1:9000 (npm run start:site makes one)`);
const port = whole('port', { site: 9000, creator: 9100, seeder: 9200 }[role], 65_000);
const price = whole('price', 1, 1_000_000);
const minBuy = whole('min-buy', 0, 1_000_000);
const commission = whole('commission', role === 'site' ? 5 : 10, 100);
const speed = whole('speed', 8, 100_000);

const closers: (() => unknown)[] = [];
let ending = false;
const end = async (code = 0) => {
  if (ending) return;
  ending = true;
  for (const c of closers.reverse()) await Promise.resolve(c()).catch((e: Error) => console.error(e.message));
  process.exit(code);
};
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void end());

interface Network {
  mint: string;
  mints: string[];
  relays: { url: string; name: string; note: string }[];
  mirrors: { url: string; name: string; note: string }[];
  vault?: string;
  ohttp?: Ohttp;
}
/** What a site says of its network. */
async function networkOf(site: string): Promise<Network> {
  const url = `${noEndSlashes(site)}/config.json`;
  const c = await fetch(url, { signal: AbortSignal.timeout(10_000) }).then(async (r) => (r.ok ? await jsonAtMost<Partial<Network>>(r) : undefined)).catch(() => undefined);
  if (!c?.mint || !c.relays?.length || !c.mirrors?.length) return stop(`No site answers at ${site} (asked for ${url}). Is it running?`);
  return { mint: c.mint, mints: c.mints ?? [c.mint], relays: c.relays, mirrors: c.mirrors, vault: c.vault, ohttp: c.ohttp };
}
async function needMint(mint: string) {
  if (!(await answersOk(`${mint}/v1/info`, 5000))) stop(`No mint answers at ${mint}.${mint === TEST_MINT ? ' Start the test mint first: npm run mint:start (it needs Docker, and some seconds)' : ''}`);
}

console.log('This is a demonstration, not secure: test money only, on this machine only (README.md).\n');

if (role === 'site') {
  const joined = settings.join ? await networkOf(settings.join) : undefined;
  const mint = joined?.mint ?? noEndSlashes(settings.mint ?? TEST_MINT);
  await needMint(mint);
  const { tube, vault } = await buildWeb();
  let net = joined;
  if (!net) {
    // Its own network: an open Nostr relay, a mirror, the way to them that hides viewers' addresses, and the wallet page.
    const relay = await startRelay({ name: `${name} relay`, port: port + 1, dataFile: join(dir, 'relay.jsonl'), minPow: POW, log: console.log });
    closers.push(() => relay.close());
    const mirror = await startBlossom({ name: `${name} mirror`, port: port + 2, dir: join(dir, 'mirror'), log: console.log });
    closers.push(() => mirror.close());
    const services = new Services();
    closers.push(() => services.stop());
    const ohttp = await startOhttp(services, { dir: join(dir, 'ohttp'), mints: [mint], nostrRelays: [relay.url], ports: { relay: port + 3, mints: port + 4, nostr: port + 5 } });
    const wallet = await startWalletPage({ appDir: vault, port: port + 6, mint, ohttp });
    closers.push(() => wallet.close());
    net = { mint, mints: [mint], relays: [{ url: relay.url, name: `${name} relay`, note: 'open to everyone' }], mirrors: [{ url: mirror.url, name: `${name} mirror`, note: 'open to everyone' }], vault: wallet.url, ohttp };
  }
  const had = (['name', 'about', 'commission'] as const).filter((x) => given[x] !== undefined && given[x] !== kept?.[x]);
  if (kept && had.length) console.log(`${had.map((x) => `--${x}`).join(' and ')} counted at the first start only: change it in ${join(dir, 'site', 'policy.json')}\n`);
  const site = await startSite({
    dir: join(dir, 'site'), appDir: tube, port, mint, viewerMints: net.mints, vault: net.vault, mirrors: net.mirrors, readRelays: net.relays,
    ...(net.ohttp && { ohttp: { relay: net.ohttp.relay, gateways: net.ohttp.gateways } }),
    initialPolicy: { name, tagline: settings.about ?? 'You pay creators directly.', accent: '#ff5a3c', topics: {}, creators: { mode: 'open' }, commission: { percent: commission } },
    log: console.log,
  });
  closers.push(() => site.close());
  console.log(`
${name} is up: ${site.url}/
  What it carries and takes: ${site.policyFile} (edit it while this runs)
  Others join its network with: --join ${site.url}
Ctrl+C ends it. The next start needs only: npm run start:site${given.dir ? ` -- --dir ${given.dir}` : ''}`);
}

if (role === 'creator') {
  const net = await networkOf(settings.join!);
  await needMint(net.mint);
  if (!(await new Promise<boolean>((r) => execFile('ffmpeg', ['-version'], (e) => r(!e))))) stop('ffmpeg is not installed: it is needed to cut videos into segments');
  if (kept?.name && slugify(kept.name) !== slugify(name)) stop(`${dir} is the folder of ${kept.name}. For another creator, name another folder: --dir`);
  const { creator, created } = await loadOrCreateCreator(dir, name, settings.about ?? '', port);
  const unfinished = await moveUnderWay(dir, creator);
  if (unfinished) stop(unfinished);
  const home = creatorDir(dir, creator.slug);
  const ks = await startKeyServer({
    outDir: home, mintUrl: net.mint, mints: net.mints.filter((m) => m !== net.mint), port: creator.keyServerPort, earningsFile: join(home, 'earnings.jsonl'),
    locked: { privkey: creator.lockSk, retired: creator.retiredLockSks, flushMs: 15_000 }, channels: { maxLifetime: 86_400, closeAbove: 500 }, log: (m) => console.log(`[key server] ${m}`),
  });
  closers.push(() => ks.close());
  const pool = new RelayPool(net.relays.map((r) => r.url));
  closers.push(() => pool.close());
  // (For the other programs of a creator: tube:rotate, tube:live, tube:backup … --root <this folder>.)
  await writeWhole(join(dir, 'network.json'), JSON.stringify({ mint: net.mint, mints: net.mints, relays: net.relays, mirrors: net.mirrors }, null, 2));
  const blossoms = net.mirrors.map((m) => m.url);
  const [quiet, tell] = [(m: string) => void (/REFUSED|error/i.test(m) && console.log(m)), console.log];
  if (created) await publishProfile(creator, pool, blossoms, quiet, { mints: net.mints });
  else if (creator.moves) await announceKeys(creator, pool, quiet);
  const pins = () => refreshOhttpPins(dir, creator, pool).then((n) => void (n && tell(`${n} record(s) signed again with the present gateway keys`)), (e: Error) => console.error(`gateway keys: ${e.message}`));
  await pins();
  const daily = setInterval(() => void pins(), 86_400_000);
  closers.push(() => clearInterval(daily));

  const chatForAll = await chatOf(settings.chat).catch((e: Error) => stop(e.message));
  // Videos put in the folder are published, once each.
  const videos = join(dir, 'videos');
  await mkdir(videos, { recursive: true });
  const doneFile = join(dir, 'published.json');
  /** Encrypted already, and on no relay yet: gone on with, not made again (the content id, and of which file and words). */
  const halfFile = join(dir, 'publishing.json');
  const half: Record<string, { id: string; of: string }> = (await readRecord<typeof half>(halfFile)) ?? {};
  const done: Record<string, string> = (await readRecord<Record<string, string>>(doneFile)) ?? {};
  /** Still growing (being copied), or failed: looked at again later. */
  const seen = new Map<string, { size: number; mtime: number; next: number }>();
  interface About { title?: string; summary?: string; tags?: string[]; price?: number; minBuy?: number; commission?: number; chat?: unknown }
  const look = async () => {
    for (const f of (await readdir(videos)).filter((x) => /^\.(mp4|m4v|mov|mkv|webm|avi)$/i.test(extname(x))).sort()) {
      if (done[f] || ending) continue;
      const path = join(videos, f);
      const s = await stat(path).catch(() => undefined);
      if (!s?.isFile() || !s.size) continue;
      const last = seen.get(f);
      if (!last || last.size !== s.size || last.mtime !== s.mtimeMs) {
        seen.set(f, { size: s.size, mtime: s.mtimeMs, next: 0 });
        continue;
      }
      if (last.next > Date.now()) continue;
      const base = basename(f, extname(f));
      try {
        const about = JSON.parse(await readFile(join(videos, `${base}.json`), 'utf8').catch(() => '{}')) as About;
        const title = about.title ?? base;
        const at = about.price ?? price;
        if (!Number.isInteger(at) || at < 1) throw new Error('its price must be a whole number of sat, 1 at least');
        const least = about.minBuy ?? minBuy;
        if (!Number.isInteger(least) || least < 0 || least > 1_000_000) throw new Error('its minBuy must be a whole number of sat, 0 to 1000000');
        tell(`\npublishing "${title}" (this takes a while for a long video)…`);
        const chat = about.chat === undefined ? chatForAll : chatSetting(about.chat);
        const of = JSON.stringify([s.size, s.mtimeMs, title, at, net.mints, ...(least ? [least] : []), ...(chat ? [chat] : [])]);
        const packaged = half[f]?.of === of && (await packagedVideo(dir, creator, half[f]!.id)) ? half[f]!.id : undefined;
        const r = await publishVideo(creator, {
          packaged, onPackaged: (id) => ((half[f] = { id, of }), writeWhole(halfFile, JSON.stringify(half, null, 2))),
          input: path, title, summary: about.summary ?? '', hashtags: about.tags ?? [], pricePerSegment: at, minBuy: least, renditions: [{ height: 240, videoKbps: 300 }], chat,
          ...((about.commission ?? commission) > 0 && { commission: { max: about.commission ?? commission } }), mint: net.mint, mints: net.mints, blossoms, relays: pool, root: dir, log: quiet,
        });
        const took = [...r.relays.values()].filter((x) => x.ok).length;
        if (!took) throw new Error('no relay took the announcement');
        done[f] = r.contentId;
        await writeWhole(doneFile, JSON.stringify(done, null, 2));
        delete half[f];
        await writeWhole(halfFile, JSON.stringify(half, null, 2));
        tell(`published "${title}": ${at} sat for every 4 seconds${least ? `, ${least} sat at least to start` : ''}; announced on ${took} of ${r.relays.size} relay(s)`);
        if (chat) tell(`  with a chat: ${chat.tiers.map((x) => `${x.name} for ${x.price} sat`).join(', ')}. The code to moderate it ("I am the creator", under the chat) is in ${moderatorFile(home)}`);
      } catch (e) {
        console.error(`could not publish ${f}: ${(e as Error).message}; tried again in ten minutes, or when the file changes`);
        last.next = Date.now() + 600_000;
      }
    }
  };
  let earned = ks.purse();
  let looking = false;
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    void look().catch((e: Error) => console.error(e.message)).finally(() => (looking = false));
    if (ks.purse() !== earned) tell(`you hold ${(earned = ks.purse())} sat`);
  }, 2000);
  closers.push(() => clearInterval(timer));
  const words = resolve(recoveryFile(dir, creator.slug));
  tell(`
${name} is up, and holds ${earned} sat.
  Put videos in: ${videos}
  A video's title, price and tags: a file beside it (film.mp4: film.json), such as {"title": "My film", "price": 2, "minBuy": 10, "tags": ["music"]}
  ${chatForAll ? 'New videos have a chat.' : 'For a chat beside a video, add "chat": true there, or start with --chat yes.'}
  ${created ? 'NEW KEYS. ' : ''}Keep a copy of ${dir}, made while this is not running, and a new one now and then:
    who you are, the money you earned and the keys of your videos are there and nowhere else.
${existsSync(words) ? `  First write down the twelve words in this file and delete it, so that they are in no copy: ${words}\n    (with them you can move to new keys if somebody steals the first: docs/guide/creator.md)\n` : ''}  Keep this running: viewers buy keys from it.
Ctrl+C ends it. The next start needs only: npm run start:creator${given.dir ? ` -- --dir ${given.dir}` : ''}`);
}

if (role === 'seeder') {
  const net = await networkOf(settings.join!);
  await needMint(net.mint);
  if (price < 1) stop('--price must be 1 at least');
  // (What it holds and earns is ecash of one mint.)
  if (settings.ecashOf && settings.ecashOf !== net.mint) stop(`This seeder's money is ecash of the mint ${settings.ecashOf}, and the network at ${settings.join} uses ${net.mint}. To seed there, name another folder: --dir. (${dir} stays as it is.)`);
  settings.ecashOf = net.mint;
  await writeWhole(settingsFile, JSON.stringify({ ...kept, ecashOf: net.mint }, null, 2));
  const id = (await keyFile(join(dir, 'identity.json'), () => ({ nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk }))).keys;
  const store = await fileWallet(join(dir, 'wallet.json'));
  const wallet = await onceMintAnswers(() => ViewerWallet.open(net.mint, { store }), console.log);
  const relays = new RelayPool(net.relays.map((r) => r.url));
  const seeder = await startSeeder({
    name, dir: join(dir, 'blobs'), port, nostrSk: id.nostrSk, channelSk: id.channelSk, mintUrl: net.mint, price, priceCeiling: 3 * price, perSecond: speed, wallet, relays, earningsFile: join(dir, 'earnings.jsonl'),
    log: (m) => console.log(`[seeder] ${m}`),
  });
  closers.push(() => (relays.close(), store.close()), () => seeder.close());
  console.log(`
${name} is up at ${seeder.url} (${pubkeyOf(id.nostrSk).slice(0, 12)}…), and holds ${wallet.balance} sat.
  It copies videos that viewers ask for when the free mirrors are busy, and sells them at ${price} to ${3 * price} sat for every 4 seconds.
  Keep ${dir}: identity.json is who it is, wallet.json* its money.
Ctrl+C ends it. The next start needs only: npm run start:seeder${given.dir ? ` -- --dir ${given.dir}` : ''}`);
}
await writeWhole(settingsFile, JSON.stringify(settings, null, 2));
