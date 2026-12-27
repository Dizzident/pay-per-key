/**
 * Runs a small, complete pay-per-key video network on this machine:
 *   - two general Nostr relays (Relay B refuses to carry Rosa Quill),
 *   - two Blossom mirrors (Mirror A has taken Rosa's videos down),
 *   - one key server per creator,
 *   - three sites with their own rules: Commons (open, reads the general
 *     relays), GameHub (gaming only, no politics, ad-supported, 10% commission)
 *     and Calm Corner (invite-only),
 *   - Commons' search index: published by Commons, served by two search nodes,
 *     for viewers who turn on "Search the whole index".
 * Publishes the demo videos the first time. Needs the test mint running.
 */
import { DEFAULT_POLICY, ownStreams, ownVideos, startRetainerAgent, type RetainerPolicy } from '../tube/retainer.ts';
import { writeWhole } from '../lib/write-whole.ts';
import { rm, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extname } from 'node:path';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { startKeyServer } from '../lib/keyserver.ts';
import { buildWeb } from '../web/build.ts';
import { startBlossom } from '../tube/blossom.ts';
import { startSeeder } from '../tube/seeder.ts';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { keyFile } from '../lib/key-file.ts';
import { newSecpKey } from '../lib/locked.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../lib/iso.ts';
import { CURATORS, DEMO, SITES, type SiteId } from '../tube/demo-content.ts';
import { loadOrCreateCurator, publishList } from '../tube/curator.ts';
import { POW, RelayPool, pubkeyOf } from '../tube/nostr.ts';
import { announceKeys, creatorDir, entrustKeys, listCreators, loadOrCreateCreator, moveUnderWay, publishProfile, publishVideo, refreshOhttpPins } from '../tube/publish.ts';
import { OhttpClient, fetchGatewayPins, type PinnedKey } from '../lib/ohttp.ts';
import { relayHttpUrl } from '../tube/nostr-ohttp.ts';
import { answersOk, probe } from './probe.ts';
import { startReleaseAgent } from '../tube/release-agent.ts';
import { startWatchtower } from '../tube/watchtower.ts';
import type { SignedManifest } from '../lib/manifest.ts';
import { startRelay } from '../tube/relay.ts';
import { loadSiteIdentity, startSite } from '../tube/site-server.ts';
import { judgeVideo, type SitePolicy } from '../tube/site.ts';
import { startSearchNode } from '../tube/dsearch/node.ts';
import { startIndexPublisher } from '../tube/dsearch/publisher.ts';
import { ChannelPayer } from '../lib/channel-payer.ts';
import { fileWallet, readIfThere, readRecord } from '../lib/file-store.ts';
import { onceMintAnswers } from '../lib/keysets.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    /**
     * More mints, comma-separated (e.g. http://127.0.0.1:3339): key servers
     * accept them too, manifests list them, and the sites' viewers keep money
     * at each (GAPS P6). Off by default.
     */
    'extra-mints': { type: 'string', default: '' },
    /** Most a key server holds at any one mint before it refuses payment there (and, with --move-excess, moves the excess). */
    'max-per-mint': { type: 'string' },
    'move-excess': { type: 'boolean', default: false },
    fresh: { type: 'boolean', default: false },
    /** Segments per second each mirror serves before answering "busy" (default: unlimited). */
    'mirror-capacity': { type: 'string' },
    /** Run without the OHTTP relay and the gateways (GAPS V1): every server and Nostr relay then sees viewers' addresses. */
    'no-ohttp': { type: 'boolean', default: false },
    /** Each creator buys capacity ahead from the seeders that pass its tests (docs/RETAINERS.md), with test money. */
    retain: { type: 'boolean', default: false },
    /** Added to every port here (not the mint's), so that a second demo, with a --root of its own, can run beside the first. */
    'port-offset': { type: 'string', default: '0' },
  },
});
const offset = Number(a['port-offset']);
if (!Number.isInteger(offset) || offset < 0 || offset > 50_000) throw new Error('--port-offset must be a whole number from 0 to 50000');
const P = (port: number) => port + offset;
const capacity = a['mirror-capacity'] ? { perSecond: Number(a['mirror-capacity']), replicationPerSecond: Math.max(1, Math.ceil(Number(a['mirror-capacity']) / 2)) } : {};
const root = a.root!;
const mint = a.mint!.replace(/\/$/, '');
const extraMints = a['extra-mints']!.split(',').map((m) => m.trim().replace(/\/$/, '')).filter((m) => m && m !== mint);
const allMints = [mint, ...extraMints];

if (!(await answersOk(`${mint}/v1/info`, 5000))) {
  console.error(`No mint at ${mint} (or it did not answer within 5 s). Start the test mint first: npm run mint:start`);
  process.exit(1);
}
if (a.fresh) await rm(root, { recursive: true, force: true });
await mkdir(root, { recursive: true });

// Identities first: policies name creators, and creators name sites.
const creators: ({ demo: (typeof DEMO)[number] } & Awaited<ReturnType<typeof loadOrCreateCreator>>)[] = [];
for (const d of DEMO) creators.push({ demo: d, ...(await loadOrCreateCreator(root, d.name, d.about, P(7201))) });
const creatorPk = (name: string) => pubkeyOf(creators.find((c) => c.creator.name === name)!.creator.nostrSk);
const sitePk = new Map<SiteId, string>();
for (const s of SITES) sitePk.set(s.id, (await loadSiteIdentity(join(root, 'sites', s.id))).pubkey);
const censored = creators.filter((c) => c.demo.censored).map((c) => pubkeyOf(c.creator.nostrSk));

const say = (m: string) => console.log(m);

// Network privacy (GAPS V1, D9): an Oblivious HTTP relay run by an independent
// operator, in its own process, and a gateway in front of each mint, run by
// the mint's operator (Nutshell serves none itself), and of each Nostr relay.
// Key servers, mirrors and seeders serve their own gateways. Viewers' requests
// reach them through the relay, so none of them sees a viewer's address, and
// the relay sees no request.
const children: ChildProcess[] = [];
/** Each probe of a service's ready URL gives up after this: a process that takes the connection and never answers must not hang the demo. */
const PROBE_MS = 2000;
async function service(name: string, script: string, args: string[], ready: string) {
  // Something already answering here (a copy left by an earlier run) would pass the ready check
  // below while our child dies on EADDRINUSE: the demo would then run someone else's old service.
  // Something that takes the connection and never answers holds the port just the same.
  const there = await probe(ready, PROBE_MS);
  if (there === 'answers') throw new Error(`${name}: ${ready} already answers (a copy left running by an earlier demo?); stop it first`);
  if (there === 'silent') throw new Error(`${name}: something holds ${ready} and does not answer within ${PROBE_MS} ms; stop it first`);
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL(script, import.meta.url)), ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
  children.push(child);
  for (let i = 0; i < 100; i++) {
    if (await answersOk(ready, PROBE_MS)) return;
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${name} did not start`);
}
let ohttp: { relay: string; gateways: Record<string, string>; keys: Record<string, PinnedKey[]> } | undefined;
if (!a['no-ohttp']) {
  await mkdir(join(root, 'ohttp'), { recursive: true });
  const relayUrl = `http://127.0.0.1:${P(7501)}`;
  await service('OHTTP relay', './ohttp-relay.ts', ['--port', String(P(7501)), '--open-stats'], `${relayUrl}/stats`);
  const gateways: Record<string, string> = {};
  for (const [i, m] of allMints.entries()) {
    const port = P(7502 + i);
    await service(`OHTTP gateway for ${m}`, './ohttp-gateway.ts', ['--target', m, '--port', String(port), '--key-file', join(root, 'ohttp', `mint-gateway-${i + 1}.key`)], `http://127.0.0.1:${port}/.well-known/ohttp-gateway`);
    gateways[new URL(m).origin] = `http://127.0.0.1:${port}/.well-known/ohttp-gateway`;
  }
  // A gateway beside each Nostr relay (src/tube/nostr-gateway.ts), run by that relay's operator (the general
  // relays' operators, and each site for its own relay), never by the OHTTP relay's: viewers read and post
  // through the OHTTP relay, so no Nostr relay sees their address. The relays speak only WebSocket; the
  // gateway runs each request over one of its own. Sites pin these gateways' keys in config.json.
  const nostrRelays = [7001, 7002, ...SITES.flatMap((s) => s.relayPort ?? [])].map((x) => `ws://127.0.0.1:${P(x)}`);
  for (const [i, r] of nostrRelays.entries()) {
    const port = P(7511 + i);
    await service(`Nostr gateway for ${r}`, './nostr-gateway.ts', ['--relay', r, '--port', String(port), '--key-file', join(root, 'ohttp', `nostr-gateway-${i + 1}.key`)], `http://127.0.0.1:${port}/.well-known/ohttp-gateway`);
    gateways[new URL(relayHttpUrl(r)).origin] = `http://127.0.0.1:${port}/.well-known/ohttp-gateway`;
  }
  // The gateways' keys, pinned for the wallet page (sites pin theirs, and their mirrors', in config.json).
  const keys: Record<string, PinnedKey[]> = {};
  for (const g of Object.values(gateways)) keys[g] = await fetchGatewayPins(g);
  ohttp = { relay: relayUrl, gateways, keys };
}
process.on('exit', () => children.forEach((c) => c.kill()));
// Open relays ask NIP-13 proof of work for what anyone can post free: comments and wanted notes (GAPS D2, D8).
const relayA = await startRelay({ name: 'Relay A', port: P(7001), dataFile: join(root, 'relay-a.jsonl'), minPow: POW, log: say });
const relayB = await startRelay({ name: 'Relay B', port: P(7002), dataFile: join(root, 'relay-b.jsonl'), blockedAuthors: censored, minPow: POW, log: say });
const mirrorA = await startBlossom({ name: 'Mirror A', port: P(7101), dir: join(root, 'mirror-a'), takenDown: censored, log: say, ...capacity });
const mirrorB = await startBlossom({ name: 'Mirror B', port: P(7102), dir: join(root, 'mirror-b'), log: say, ...capacity });
const generalRelays = [
  { url: relayA.url, name: 'Relay A', note: 'carries everyone' },
  { url: relayB.url, name: 'Relay B', note: 'refuses to carry Rosa Quill' },
];
const mirrors = [
  { url: mirrorA.url, name: 'Mirror A', note: "took Rosa Quill's videos down (HTTP 451)" },
  { url: mirrorB.url, name: 'Mirror B', note: 'serves everything' },
];

// Three independent release agents: each holds one share of every entrusted
// key; any two release a key (lib/release.ts). Viewers fall back to them when a
// creator's key server is unreachable.
const releaseAgents: Awaited<ReturnType<typeof startReleaseAgent>>[] = [];
for (const [i, name] of ['Agent Ash', 'Agent Birch', 'Agent Cedar'].entries()) {
  const dir = join(root, 'release-agents', `agent-${i + 1}`);
  await mkdir(dir, { recursive: true });
  const id = (await keyFile(join(dir, 'identity.json'), () => ({ sk: newSecpKey().sk }))).keys;
  releaseAgents.push(await startReleaseAgent({ name, dir, mintUrl: mint, mints: extraMints, sk: id.sk, fee: [1, 1, 2][i]!, port: P(7401 + i), flushMs: 20_000, log: (m) => console.log(`[${name}] ${m}`) }));
}

// A watchtower: each key server hands it the latest signed close of every
// channel (fee 1 sat per channel), and it closes them before expiry if the
// key server is down then (docs/CHANNELS.md).
const tower = await startWatchtower({ name: 'Night Watch', dir: join(root, 'watchtower'), mintUrl: mint, mints: extraMints, fee: 1, port: P(7411), log: (m) => console.log(`[Night Watch] ${m}`) });
console.log(`watchtower: ${tower.url}`);

/** Each creator's account key at the watchtower (only identifies their uploads). */
async function towerAccountSk(dir: string): Promise<string> {
  const id = (await keyFile(join(dir, 'tower-account.json'), () => ({ sk: newSecpKey().sk }))).keys;
  return id.sk;
}

// One key server per creator: each creator runs (or rents) their own.
const running = new Map<string, Awaited<ReturnType<typeof startKeyServer>>>();
async function startKeyServers() {
  for (const c of await listCreators(root)) {
    if (running.has(c.slug)) continue;
    try {
      const ks = await startKeyServer({
        outDir: creatorDir(root, c.slug),
        mintUrl: mint,
        mints: extraMints,
        ...(a['max-per-mint'] ? { maxPerMint: Number(a['max-per-mint']), overflow: a['move-excess'] ? ('move' as const) : ('refuse' as const) } : {}),
        port: c.keyServerPort,
        earningsFile: join(creatorDir(root, c.slug), 'earnings.jsonl'),
        ...(a.retain && { ticketSk: c.lockSk }),
        locked: { privkey: c.lockSk, retired: c.retiredLockSks, flushMs: 15_000 },
        // closeAbove bounds what one channel can hold, and so what a payer who
        // blocks the close (a NUT-XX ordinary-mode flaw) can take.
        channels: { maxLifetime: 86_400, closeAbove: 500, watchtower: { url: tower.url, accountSk: await towerAccountSk(creatorDir(root, c.slug)) } },
        releaseAgents: { urls: () => releaseAgents.map((x) => x.url), everyMs: 20_000 },
        // Commission becomes visible to sites and curators in 20-second steps here (an hour by default), at demo speed.
        referralEpochSec: 20,
        log: (m) => console.log(`[${c.name}'s key server] ${m}`),
      });
      running.set(c.slug, ks);
      console.log(`${c.name}'s key server: ${ks.url}`);
    } catch (e) {
      console.error(`could not start ${c.name}'s key server: ${(e as Error).message}`);
    }
  }
}
await startKeyServers();
setInterval(() => void startKeyServers().catch((e: Error) => console.error(e.message)), 5000).unref();

// Two search nodes of independent operators, each on a loopback address of its
// own: viewers reach them through the OHTTP relay, and the app never pairs a
// relay and a node on one host (docs/DISTRIBUTED_SEARCH.md, "In the app").
const SEARCH_INDEX = 'videos';
const searchPool = new RelayPool([relayA.url, relayB.url]);
const searchNodes: Awaited<ReturnType<typeof startSearchNode>>[] = [];
for (const [i, name] of ['Finder North', 'Finder South'].entries()) {
  const dir = join(root, 'search-nodes', `node-${i + 1}`);
  await mkdir(dir, { recursive: true });
  const id = (await keyFile(join(dir, 'identity.json'), () => ({ nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk }))).keys;
  try {
    searchNodes.push(
      await startSearchNode({
        name, dir: join(dir, 'packs'), host: `127.0.0.${21 + i}`, port: P(7601 + i), nostrSk: id.nostrSk, channelSk: id.channelSk, mintUrl: mint,
        prices: { lookup: 1, pack: i + 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600, graceSec: 7200 }, relays: searchPool,
        log: (m) => console.log(`[${name}] ${m}`),
      }),
    );
  } catch (e) {
    // (macOS has no 127.0.0.21 unless it is added: sudo ifconfig lo0 alias 127.0.0.21)
    console.error(`could not start the search node ${name}: ${(e as Error).message}`);
  }
}

// The sites. The app is the same static files for each, branded by its policy.
const { tube, vault } = await buildWeb();
// The viewer's wallet on its own origin (V5): sites ask it for money; it never runs their code.
const writeVaultConfig = () => writeFile(join(vault, 'config.json'), JSON.stringify({ mint, ...(ohttp ? { ohttp } : {}) }));
await writeVaultConfig();
const vaultServer = createServer(async (req, res) => {
  const path = URL.canParse(req.url ?? '/', 'http://x') ? new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/$/, '/index.html') : '';
  const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json' };
  const file = /^\/[a-z.-]+$/.test(path) ? join(vault, path.slice(1)) : '';
  const body = file ? await readFile(file).catch(() => undefined) : undefined;
  res.writeHead(body ? 200 : 404, { 'Content-Type': types[extname(path)] ?? 'text/plain', 'Cache-Control': 'no-store' });
  res.end(body ?? 'not found');
});
await new Promise<void>((r) => vaultServer.listen(P(8099), '127.0.0.1', r));
const vaultUrl = `http://127.0.0.1:${P(8099)}`;
const sites: ({ spec: (typeof SITES)[number] } & Awaited<ReturnType<typeof startSite>>)[] = [];
for (const s of SITES) {
  const site = await startSite({
    dir: join(root, 'sites', s.id),
    initialPolicy: s.policy(creatorPk),
    appDir: tube,
    port: P(s.port),
    relayPort: s.relayPort && P(s.relayPort),
    readRelays: s.readsGeneralRelays ? generalRelays : [],
    mirrors,
    mint,
    viewerMints: allMints,
    vault: vaultUrl,
    ohttp,
    ...(s.id === 'commons' && searchNodes.length && { search: { publisher: sitePk.get('commons')!, index: SEARCH_INDEX, by: 'Commons', nodes: searchNodes.map((n) => n.pubkey) } }),
    claimEveryMs: 15_000,
    log: say,
  });
  sites.push({ spec: s, ...site });
}
const allRelays = [...generalRelays, ...sites.filter((s) => s.relayUrl).map((s) => ({ url: s.relayUrl!, name: `${s.spec.id} relay`, note: 'site relay' }))];
await writeFile(join(root, 'network.json'), JSON.stringify({ mint, mints: allMints, relays: allRelays, mirrors, sites: sites.map((s) => ({ id: s.spec.id, url: s.url, pubkey: s.pubkey })) }, null, 2));

// Publish the demo videos once, to every relay; each site's relay answers by its rules.
const marker = join(root, 'demo-published.json');
if (!(await readFile(marker).then(() => true, () => false))) {
  console.log('\nPublishing the demo videos (first run only)…');
  const pool = new RelayPool(allRelays.map((r) => r.url));
  const blossoms = mirrors.map((m) => m.url);
  const addresses = new Map<string, string>();
  for (const { creator, demo } of creators) {
    await publishProfile(creator, pool, blossoms, say, { mints: allMints });
    for (const v of demo.videos) {
      const r = await publishVideo(creator, {
        generate: { source: v.source, seconds: v.seconds, tone: v.tone },
        title: v.title,
        summary: v.summary,
        hashtags: v.hashtags,
        pricePerSegment: demo.price,
        renditions: [{ height: 240, videoKbps: 300 }, { height: 144, videoKbps: 120 }],
        commission: v.commission ? { max: v.commission.max, sites: v.commission.onlyFor?.map((id) => sitePk.get(id)!) } : undefined,
        mint,
        mints: allMints,
        blossoms,
        relays: pool,
        root,
        log: say,
      });
      addresses.set(v.title, r.address);
    }
  }
  pool.close();
  // Per-video decisions the sites make once the videos exist.
  for (const s of sites) {
    if (!s.spec.afterPublish) continue;
    const p = JSON.parse(await readFile(s.policyFile, 'utf8')) as SitePolicy;
    await writeFile(s.policyFile, JSON.stringify(s.spec.afterPublish(p, (t) => addresses.get(t)!), null, 2));
  }
  await writeFile(marker, JSON.stringify({ at: new Date().toISOString(), addresses: Object.fromEntries(addresses) }, null, 2));
}

// Curators publish their lists (NIP-51), once; viewers choose whose lists to follow (GAPS D3).
{
  const doneFile = join(root, 'curators-published.json');
  if (!(await readFile(doneFile).then(() => true, () => false))) {
    const { addresses } = JSON.parse(await readFile(marker, 'utf8')) as { addresses: Record<string, string> };
    const pool = new RelayPool(allRelays.map((r) => r.url));
    for (const c of CURATORS) {
      const curator = await loadOrCreateCurator(root, c.name);
      for (const l of c.lists) await publishList(curator, { ...l, about: c.about, videos: l.picks.map((t) => addresses[t]!).filter(Boolean) }, pool);
      say(`curator ${c.name}: published ${c.lists.length} list(s)`);
    }
    pool.close();
    await writeFile(doneFile, JSON.stringify({ at: new Date().toISOString() }));
  }
}

// Entrust every video's keys to the release agents (once per video).
{
  const doneFile = join(root, 'release-entrusted.json');
  const done = new Set<string>(await readRecord<string[]>(doneFile));
  const pool = new RelayPool(allRelays.map((r) => r.url));
  for (const c of await listCreators(root)) {
    const ids = await readdir(join(creatorDir(root, c.slug), 'private')).catch(() => [] as string[]);
    for (const contentId of ids.filter((x) => /^[0-9a-f]{32}$/.test(x) && !done.has(x))) {
      try {
        const m = JSON.parse(await readFile(join(creatorDir(root, c.slug), 'public', contentId, 'manifest.json'), 'utf8')) as SignedManifest;
        await entrustKeys(c, { root, contentId, agents: releaseAgents, threshold: 2, sharePrice: Math.max(1, Math.ceil(m.manifest.segments[0]!.price / 2)), mint, mints: extraMints, relays: pool, log: say });
        done.add(contentId);
      } catch (e) {
        console.error(`could not entrust ${contentId}: ${(e as Error).message}`);
      }
    }
  }
  pool.close();
  await writeFile(doneFile, JSON.stringify([...done]));
}

// A relay may have been away when a creator moved to a new key: told again at each start.
{
  const pool = new RelayPool(allRelays.map((r) => r.url));
  for (const c of await listCreators(root)) {
    await moveUnderWay(root, c).then((x) => x && console.error(x));
    if (c.moves) await announceKeys(c, pool, say);
  }
  pool.close();
}

// Pin every server's current OHTTP gateway keys in the creators' signed records
// (GAPS V1): records made before keys were pinned, or since a key server,
// mirror or release agent rotated its key, are re-signed. Viewers encrypt to
// these keys only, so the relay cannot swap in its own.
async function refreshPins() {
  const pool = new RelayPool(allRelays.map((r) => r.url));
  for (const c of await listCreators(root)) {
    const n = await refreshOhttpPins(root, c, pool).catch((e: Error) => (console.error(`could not refresh ${c.name}'s OHTTP pins: ${e.message}`), 0));
    if (n) say(`${c.name}: re-signed ${n} record(s) with the current OHTTP gateway keys of its servers`);
  }
  pool.close();
}
if (ohttp) {
  await refreshPins();
  // Gateways change their keys by themselves, and a pin is good for 90 days: once a day here, and the wallet page's every ten minutes.
  setInterval(() => void refreshPins().catch((e: Error) => console.error(`OHTTP pins: ${e.message}`)), 86_400_000).unref();
  setInterval(() => {
    const { gateways, keys } = ohttp!;
    void Promise.all(Object.values(gateways).map(async (g) => (keys[g] = await fetchGatewayPins(g).catch(() => keys[g]!)))).then(writeVaultConfig).catch(() => undefined);
  }, 600_000).unref();
}

// Commons publishes an index of everything it carries, and looks for changes twice a minute here, at demo speed.
let indexPublisher: Awaited<ReturnType<typeof startIndexPublisher>> | undefined;
if (searchNodes.length) {
  const dir = join(root, 'sites', 'commons', 'search-index');
  await mkdir(dir, { recursive: true });
  const site = sites.find((s) => s.spec.id === 'commons')!;
  const store = await fileWallet(join(dir, 'wallet.json'));
  const wallet = await onceMintAnswers(() => ViewerWallet.open(mint, { store }), console.log);
  if (wallet.balance < 100) await wallet.topUp(200);
  // (Its rules as they are now: the site's owner may edit the file.)
  let policy = JSON.parse(await readFile(site.policyFile, 'utf8')) as SitePolicy;
  setInterval(() => void readFile(site.policyFile, 'utf8').then((t) => void (policy = JSON.parse(t) as SitePolicy)).catch(() => undefined), 5000).unref();
  indexPublisher = await startIndexPublisher({
    dir, nostrSk: (await loadSiteIdentity(join(root, 'sites', 'commons'))).secrets.nostrSk, index: SEARCH_INDEX,
    relays: generalRelays.map((r) => new RelayPool([r.url])), judge: (v) => judgeVideo(policy, v).ok, nodes: searchNodes.map((n) => n.url),
    payer: await ChannelPayer.load(wallet, store.beside(join(dir, 'channels.json'))), everyMs: 30_000, payEveryMs: 3600_000, log: (m) => console.log(`[Commons' index] ${m}`),
  });
  await indexPublisher.round();
}

console.log(`
Network up:
  general relays ${generalRelays.map((r) => `${r.url} (${r.name}: ${r.note})`).join('\n                 ')}
  mirrors        ${mirrors.map((m) => `${m.url} (${m.name}: ${m.note})`).join('\n                 ')}
  mint           ${mint}
  OHTTP          ${ohttp ? `relay ${ohttp.relay} (an independent operator: sees addresses, not requests); gateways for the mint${allMints.length > 1 ? 's' : ''} and the Nostr relays ${Object.values(ohttp.gateways).join(', ')}` : 'off (--no-ohttp): servers and Nostr relays see viewers\' addresses'}
  search nodes   ${searchNodes.map((n) => n.url).join(', ') || 'none'} (Commons' index: Network & wallet, "Search the whole index")

Sites (same open network, different rules):
${sites.map((s) => `  ${s.url}/  ${s.spec.policy(creatorPk).name}${s.relayUrl ? ` (relay ${s.relayUrl})` : ''}  policy: ${s.policyFile}`).join('\n')}

Your wallet (on its own origin; sites ask it for money): ${vaultUrl}/

Publish your own video: npm run tube:publish -- --name "Your Name" --input video.mp4 --title "…" --tags gaming --commission 10
`);
// Two independent paid seeders. Nobody configures them per video: they watch
// the relays for "wanted" notes and copy whatever is in demand.
const seeders: Awaited<ReturnType<typeof startSeeder>>[] = [];
// The two seedboxes also sell storage, and six more hosts sell only storage
// (backups: npm run tube:backup). Periods are 30 s here so payments show up.
const hostNames = ['Sam’s seedbox', 'Kim’s seedbox', 'Attic NAS', 'Library server', 'Co-op rack', 'Dorm closet', 'Farm shed', 'Night owl VPS'];
for (const [i, name] of hostNames.entries()) {
  const dir = join(root, 'seeders', `seeder-${i + 1}`);
  await mkdir(dir, { recursive: true });
  const id = (await keyFile(join(dir, 'identity.json'), () => ({ nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk }))).keys;
  const store = await fileWallet(join(dir, 'wallet.json'));
  const wallet = await onceMintAnswers(() => ViewerWallet.open(mint, { store }), console.log);
  if (i < 2 && wallet.balance < 20) await wallet.topUp(50); // working capital, to buy copies from other seeders
  seeders.push(
    await startSeeder({
      name, dir: join(dir, 'blobs'), port: P(7301 + i), nostrSk: id.nostrSk, channelSk: id.channelSk, mintUrl: mint, price: 1, wallet,
      relays: new RelayPool([relayA.url, relayB.url]), wantThreshold: 2, idleSec: 600, earningsFile: join(dir, 'earnings.jsonl'),
      seedOnDemand: i < 2, perSecond: 8, priceCeiling: 3, openStats: true, // (a demonstration on one machine)
      // Prices rise with how full a host is (to 3× when full); small disks, so it shows.
      storage: { pricePerGBMonth: [12, 15, 8, 10, 9, 11, 7, 14][i]!, ceilingPerGBMonth: 3 * [12, 15, 8, 10, 9, 11, 7, 14][i]!, capacityBytes: [64, 64, 24, 48, 32, 64, 16, 96][i]! * 1_000_000, periodSec: 30, graceSec: 120 },
      log: (m) => console.log(`[seeder] ${m}`),
    }),
  );
}

console.log(`Paid seeders (watching the relays for videos in demand): ${seeders.slice(0, 2).map((x) => x.url).join(', ')}\nStorage hosts (backups, npm run tube:backup): ${seeders.map((x) => x.url).join(', ')}${a['mirror-capacity'] ? `\nMirrors serve at most ${a['mirror-capacity']} segments a second, then say "busy"` : ''}`);
console.log(`Release agents (any 2 of 3 release a key): ${releaseAgents.map((x) => x.url).join(', ')}`);
// Each creator's retainers (docs/RETAINERS.md), with --retain: capacity bought ahead from the seeders that pass its tests.
const retainerAgents: Awaited<ReturnType<typeof startRetainerAgent>>[] = [];
const testVia = ohttp && new OhttpClient({ relay: ohttp.relay, gateways: ohttp.gateways, keys: ohttp.keys });
if (a.retain)
  for (const c of await listCreators(root)) {
    const dir = creatorDir(root, c.slug);
    const store = await fileWallet(join(dir, 'private', 'retainer-wallet.json'));
    const wallet = await onceMintAnswers(() => ViewerWallet.open(mint, { store }), console.log);
    if (wallet.balance < 100) await wallet.topUp(300);
    // What the creator asks of a seeder. Quick here; edit it while this runs.
    const policyFile = join(dir, 'retainers.json');
    if ((await readIfThere(policyFile)) === null) await writeFile(policyFile, JSON.stringify({ ...DEFAULT_POLICY, budgetPerDay: 150, maxSeeders: 2, minTests: 2, testEverySec: 60, recordEverySec: 30, restSec: 300 }, null, 2));
    retainerAgents.push(
      await startRetainerAgent({
        nostrSk: c.nostrSk, ticketSk: c.lockSk, dbFile: join(dir, 'private', 'retainers.db'), relays: new RelayPool([relayA.url, relayB.url]), wallet, checkMs: 5_000,
        ...(testVia && { testVia }),
        policy: async () => JSON.parse(await readFile(policyFile, 'utf8')) as Partial<RetainerPolicy>,
        videos: async () => [...(await ownStreams(dir, mirrors.map((x) => x.url))), ...(await ownVideos(dir, mirrors.map((x) => x.url)))],
        log: (m) => console.log(`[${c.name}'s retainers] ${m}`),
      }),
    );
  }

const shutdown = async () => {
  for (const x of retainerAgents) await x.close();
  await indexPublisher?.close();
  for (const x of [...seeders, ...searchNodes]) await x.close();
  for (const x of releaseAgents) await x.close();
  for (const ks of running.values()) await ks.close();
  vaultServer.close();
  for (const c of children) c.kill();
  await Promise.all([relayA.close(), relayB.close(), mirrorA.close(), mirrorB.close(), ...sites.map((s) => s.close())]);
  process.exit(0);
};
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void shutdown());
