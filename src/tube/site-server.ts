/**
 * One curated site: its own relay (which accepts or rejects announcements by
 * the site's policy), the static app branded for it, and a small API that
 *   - pays for viewers' keys when the site sponsors a video (e.g. with an ad),
 *   - shows its submissions log and money in and out,
 *   - collects the referral commission creators' key servers owe it.
 * The policy lives in <dir>/policy.json and is re-read on use, so editing it
 * changes the site immediately.
 */
import { jsonAtMost } from '../lib/read-limit.ts';
import { readAtMost } from './backup.ts';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { normalizeMint } from '../lib/multi-mint.ts';
import { decodePaymentRequest, getTokenMetadata } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex, sha256Hex } from '../lib/iso.ts';
import { fileWallet, readIfThere, readRecord } from '../lib/file-store.ts';
import { jsonLines, lineFile } from '../lib/json-lines.ts';
import { newSecpKey, secpPublicKey } from '../lib/locked.ts';
import { verifyManifest, type Manifest, type SignedManifest } from '../lib/manifest.ts';
import { defaultGateway, fetchGatewayPins, type PinnedKey } from '../lib/ohttp.ts';
import { relayHttpUrl } from './nostr-ohttp.ts';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { ChannelRefused, ChannelPayer } from '../lib/channel-payer.ts';
import { KIND, parseVideo, pubkeyOf, sign, tagValue, type VideoInfo } from './nostr.ts';
import { startRelay } from './relay.ts';
import { commissionTerms, judgeVideo, namedKeys, powExempt, relayWritePolicy, sitePow, sponsors, type SitePolicy } from './site.ts';
import { onceMintAnswers } from '../lib/keysets.ts';
import { restMs } from '../lib/mint-manners.ts';
import { keyFile } from '../lib/key-file.ts';
import { writeWhole } from '../lib/write-whole.ts';

export interface ServerInfo {
  url: string;
  name: string;
  note: string;
}

export interface SiteOptions {
  dir: string;
  /** URL of the viewer wallet on its own origin (V5), offered to the app. */
  vault?: string;
  /**
   * The OHTTP relay viewers are told to use, and gateways for targets that run
   * none (the mint, a Nostr relay whose gateway is not at its own origin):
   * GAPS V1. The site pins the keys of its mirrors' and relays' gateways and
   * of these in config.json (it reads them itself, directly, and again every
   * 10 minutes), and viewers use no others for them. `operator`: the relay
   * operator's Nostr keys, if known; no search node of theirs is asked
   * through it.
   */
  ohttp?: { relay: string; gateways?: Record<string, string>; operator?: string[] };
  /**
   * The search index viewers may choose to download (src/web/tube/full-search.ts):
   * whose, and which search nodes to ask. Viewers are shown the publisher's
   * name; turning it on is their choice to trust it.
   */
  search?: { publisher: string; index: string; by: string; nodes?: string[] };
  /** Policy to start from if <dir>/policy.json does not exist yet (pubkey is filled in). */
  initialPolicy: Omit<SitePolicy, 'pubkey'>;
  appDir: string;
  port: number;
  /** Run a relay for this site on this port (creators announce to it). */
  relayPort?: number;
  /** Bits of work its relay asks for anything new while it is nearly full (relay.ts; default 18). */
  crowdedPow?: number;
  /** Other relays the site's app reads from (curation is then applied in the browser). */
  readRelays?: ServerInfo[];
  mirrors: ServerInfo[];
  mint: string;
  /** Mints the app's viewers keep money at (GAPS P6), `mint` first; default: just `mint`. The site's own wallet stays at `mint`. */
  viewerMints?: string[];
  /** Claim referral commission this often. */
  claimEveryMs?: number;
  log?: (msg: string) => void;
}

interface SiteSecrets {
  nostrSk: string;
  /** secp256k1 key that commission payouts are locked to. */
  payoutSk: string;
}

export interface Submission {
  at: number;
  title: string;
  author: string;
  address: string;
  accepted: boolean;
  reason: string;
}

/** Announcements kept in a site's log. */
const SUBMISSIONS_KEPT = 1000;

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json' };

export async function loadSiteIdentity(dir: string): Promise<{ secrets: SiteSecrets; pubkey: string }> {
  await mkdir(dir, { recursive: true });
  const { keys: secrets } = await keyFile(join(dir, 'site.json'), (): SiteSecrets => ({ nostrSk: bytesToHex(generateSecretKey()), payoutSk: newSecpKey().sk }));
  return { secrets, pubkey: pubkeyOf(secrets.nostrSk) };
}

export async function startSite(o: SiteOptions): Promise<{ server: Server; url: string; relayUrl?: string; pubkey: string; policyFile: string; close: () => Promise<void> }> {
  const log = o.log ?? (() => {});
  const { secrets, pubkey } = await loadSiteIdentity(o.dir);
  const policyFile = join(o.dir, 'policy.json');
  // (Only if there is none: the owner's rules are in it.)
  if ((await readIfThere(policyFile)) === null) await writeWhole(policyFile, JSON.stringify({ ...o.initialPolicy, pubkey }, null, 2), 0o644);
  const rules = async () => {
    const p = await readRecord<SitePolicy>(policyFile);
    if (!p) throw new Error(`there is no ${policyFile}`); // (an editor may be putting a new one in its place)
    return p;
  };
  let policy = await rules();
  // The gateway keys this site vouches for: its mirrors', its Nostr relays' (src/tube/nostr-gateway.ts), and the
  // configured gateways' (the mint's). Read once its relays are known, below.
  const ohttpKeys: Record<string, PinnedKey[]> = {};
  const readOhttpKeys = async () => {
    if (!o.ohttp) return;
    const relayGateways = relays.map((r) => new URL(relayHttpUrl(r.url)).origin).map((origin) => o.ohttp?.gateways?.[origin] ?? defaultGateway(origin));
    for (const g of new Set([...o.mirrors.map((m) => defaultGateway(new URL(m.url).origin)), ...relayGateways, ...Object.values(o.ohttp.gateways ?? {})])) {
      const pins = await fetchGatewayPins(g).catch(() => undefined);
      if (pins?.length) ohttpKeys[g] = pins;
    }
  };
  let wrong = '';
  const policyNow = async () => {
    try {
      policy = { ...(await rules()), pubkey };
      wrong = '';
    } catch (e) {
      if ((e as Error).message !== wrong) log(`the rules of this site stay as they were: ${(wrong = (e as Error).message)}`);
    }
    return policy;
  };
  setInterval(() => void policyNow(), 2000).unref();

  // The site's relay: creators announce here and get an answer.
  const submissionsFile = join(o.dir, 'submissions.jsonl');
  // Anyone may announce, and what is refused is logged too: only the last are kept, each cut to some hundred bytes.
  const submissions: Submission[] = [];
  const cut = (x: string) => (x.length > 200 ? `${x.slice(0, 200)}…` : x);
  const remember = (s: Submission) => {
    // (Written and read again: a cut string would keep the whole one in memory.)
    submissions.push(JSON.parse(JSON.stringify({ ...s, title: cut(s.title), address: cut(s.address), reason: cut(s.reason) })) as Submission);
    if (submissions.length > SUBMISSIONS_KEPT) submissions.shift();
    return submissions.at(-1)!;
  };
  let logged = 0;
  try {
    for await (const s of jsonLines<Submission>(submissionsFile)) (remember(s), logged++);
  } catch (e) {
    log(`the submissions log could not be read: ${(e as Error).message}`);
  }
  const submissionsLog = lineFile(submissionsFile);
  const logSubmission = (s: Submission) => {
    const kept = remember(s);
    const anew = ++logged > 2 * SUBMISSIONS_KEPT;
    if (anew) logged = submissions.length;
    (anew ? submissionsLog.rewrite([...submissions]) : submissionsLog.add(kept)).catch((e: Error) => log(`the submissions log could not be written: ${e.message}`));
  };
  const relay = o.relayPort
    ? await startRelay({
        name: `${policy.name} relay`,
        port: o.relayPort,
        dataFile: join(o.dir, 'relay.jsonl'),
        accept: (ev, ctx) => relayWritePolicy(policy, ctx.hasAddress, ctx.chainOf)(ev),
        minPow: () => sitePow(policy),
        powExempt: (ev) => powExempt(policy, ev),
        crowdedPow: o.crowdedPow,
        lasting: ({ chainOf }) => {
          const named = namedKeys(policy, chainOf);
          return (ev) => named.has(ev.pubkey);
        },
        onSubmission: (ev, accepted, reason) => {
          if (ev.kind !== KIND.video) return;
          logSubmission({ at: ev.created_at, title: tagValue(ev, 'title') ?? '', author: ev.pubkey, address: `${KIND.video}:${ev.pubkey}:${tagValue(ev, 'd') ?? ''}`, accepted, reason });
        },
        log,
      })
    : undefined;
  const relays: ServerInfo[] = [...(relay ? [{ url: relay.url, name: `${policy.name} relay`, note: `curated by ${policy.name}` }] : []), ...(o.readRelays ?? [])];
  await readOhttpKeys();
  const keysTimer = setInterval(() => void readOhttpKeys(), 600_000);
  keysTimer.unref();

  // The site's wallet pays for sponsored viewing and receives commission.
  const walletStore = await fileWallet(join(o.dir, 'wallet.json'));
  const wallet = await onceMintAnswers(() => ViewerWallet.open(o.mint, { store: walletStore }), log);
  const money = { sponsoredSpent: 0, sponsoredKeys: 0, sponsoredByChannel: 0, sponsoredByDay: new Map<string, number>(), commissionReceived: 0, commissionOwedMsat: new Map<string, number>() };
  // Sponsored keys go through a payment channel to each creator where the key
  // server offers one: one swap to open, a signature per key, no fee per key.
  const channels = await ChannelPayer.load(wallet, walletStore.beside(join(o.dir, 'channels.json')));
  const SPONSOR_CHANNEL = { capacity: 200, lifetime: 6 * 3600 };
  const channelTimer = setInterval(() => void channels.refresh().then(() => channels.settle(undefined, { dueWithin: 600 })).catch(() => undefined), 30_000);
  channelTimer.unref();
  let filling: Promise<void> | undefined;
  const ensureFloat = () => (filling ??= fill().finally(() => (filling = undefined)));
  const fill = async () => {
    if ((await policyNow()).sponsor?.enabled && wallet.balance < SPONSOR_CHANNEL.capacity + 50) {
      await wallet.topUp(500); // test mint: the invoice settles itself
      log(`${policy.name}: topped up its sponsorship wallet to ${wallet.balance} sat`);
    }
  };
  await ensureFloat();

  // ---- what the site carries (from its own relay's store)
  const carriedVideo = (address: string): VideoInfo | undefined => {
    const [, pk, d] = address.split(':');
    const ev = relay
      ?.events()
      .filter((e) => e.kind === KIND.video && e.pubkey === pk && tagValue(e, 'd') === d)
      .sort((a, b) => b.created_at - a.created_at)[0];
    const v = ev && parseVideo(ev);
    return v && judgeVideo(policy, v).ok ? v : undefined;
  };
  const manifests = new Map<string, Manifest>();
  async function manifestFor(v: VideoInfo): Promise<Manifest> {
    const cached = manifests.get(v.manifestSha256);
    if (cached) return cached;
    for (const url of v.manifestUrls) {
      try {
        // (An address of the creator's choosing.)
        const bytes = await readAtMost(await fetch(url, { signal: AbortSignal.timeout(15_000) }), 8 << 20);
        if (!bytes || sha256Hex(bytes) !== v.manifestSha256) continue;
        const check = verifyManifest(JSON.parse(new TextDecoder().decode(bytes)) as SignedManifest);
        if (check.ok) {
          manifests.set(v.manifestSha256, check.manifest);
          return check.manifest;
        }
      } catch {}
    }
    throw new Error('manifest unavailable');
  }

  // ---- sponsorship: the site buys the key and hands it to the viewer
  const perViewer = new Map<string, { spent: number; since: number }>();
  async function sponsor(body: { address?: string; index?: number }, ip: string) {
    const p = await policyNow();
    const v = body.address ? carriedVideo(body.address) : undefined;
    if (!v) return { status: 404, body: { error: `${p.name} does not carry this video` } };
    if (!sponsors(p, v)) return { status: 403, body: { error: `${p.name} does not pay for this video` } };
    const m = await manifestFor(v);
    const seg = m.segments[Number(body.index)];
    if (!seg) return { status: 400, body: { error: 'no such segment' } };
    const day = new Date().toISOString().slice(0, 10);
    const today = money.sponsoredByDay.get(day) ?? 0;
    if (today + seg.price > p.sponsor!.dailyBudget) return { status: 402, body: { error: `${p.name}'s sponsorship budget for today is used up` } };
    const viewerKey = `${ip}|${v.address}`;
    const pv = perViewer.get(viewerKey);
    const window = pv && Date.now() - pv.since < 3_600_000 ? pv : { spent: 0, since: Date.now() };
    if (window.spent + seg.price > p.sponsor!.maxPerView) return { status: 402, body: { error: `${p.name} pays at most ${p.sponsor!.maxPerView} sat per viewing` } };

    // Counted before it is paid: the key server is the creator's, who may take the money and answer anything, or nothing.
    // Only what really came back is taken off again.
    const count = (n: number) => {
      window.spent += n;
      perViewer.set(viewerKey, window);
      money.sponsoredByDay.set(day, (money.sponsoredByDay.get(day) ?? 0) + n);
      money.sponsoredSpent += n;
    };
    count(seg.price);
    const keyUrl = `${m.keyServer}/content/${m.contentId}/key/${seg.index}`;
    const challenge = await fetch(keyUrl, { signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    if (!challenge) {
      count(-seg.price);
      return { status: 502, body: { error: 'the key server does not answer' } };
    }
    const pr = decodePaymentRequest(challenge.headers.get('X-Cashu') ?? '');
    const price = pr.amount?.toNumber() ?? NaN;
    if (challenge.status !== 402 || !(price <= seg.price)) {
      count(-seg.price);
      return { status: 502, body: { error: 'unexpected answer from the key server' } };
    }
    count(price - seg.price);
    await ensureFloat().catch((e: Error) => (count(-price), Promise.reject(e)));
    const terms = commissionTerms(p, v);
    const refHeaders: Record<string, string> = terms.percent > 0 ? { 'X-PPK-Referrer': pubkey, 'X-PPK-Commission': String(terms.percent) } : {};
    let res: Response;
    const bought = challenge.headers.get('X-PPK-Channels')
      ? await channels.buy(m.keyServer, keyUrl, price, SPONSOR_CHANNEL, refHeaders).catch((e) => {
          if (!(e instanceof ChannelRefused)) throw e; // (else nothing was paid: key by key, then)
        })
      : undefined;
    if (bought) {
      res = bought.res;
      if (bought.opened) log(`${p.name}: opened a ${bought.opened.capacity} sat payment channel to ${m.keyServer} for sponsored keys`);
      if (res.status !== 200) return { status: 502, body: { error: `key server refused the site's channel payment (${res.status})` } };
      money.sponsoredByChannel++;
    } else {
      const paid = await wallet.pay(price).catch((e: Error) => (count(-price), Promise.reject(e)));
      const answer = await fetch(keyUrl, { headers: { 'X-Cashu': paid.token, ...refHeaders }, signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
      if (answer?.status !== 200) {
        // (Not told by the mint yet whether it is spent: asked again later, else it is lost with nobody to notice.)
        const back = async (waits: number[]): Promise<void> => {
          const r = await wallet.takeBack(paid.token).catch(() => undefined);
          if (r && 'back' in r) return count(-Math.min(r.back, price));
          if (r && 'spent' in r) return;
          if (waits.length) setTimeout(() => void back(waits.slice(1)), waits[0]).unref();
        };
        await back([10_000, 60_000, 600_000, 3_600_000]);
        return { status: 502, body: { error: `key server refused the site's payment (${answer?.status ?? 'no answer'})` } };
      }
      res = answer;
    }
    money.sponsoredKeys++;
    const bytes = await readAtMost(res, 1024);
    if (!bytes) return { status: 502, body: { error: 'the key server sent something else than a key' } };
    const key = Buffer.from(bytes).toString('base64');
    return { status: 200, body: { key, paid: price, credited: Number(res.headers.get('X-PPK-Commission-Credited') ?? 0) } };
  }

  // ---- commission: collect what creators' key servers owe the site
  /** Payouts handed to the site and not in its wallet yet, on disk: a key server pays once, and counts it as paid. */
  const payoutsFile = join(o.dir, 'payouts.json');
  type Payout = { from: string; token: string; at: number; tries: number; next: number };
  /** `had`: the hashes of the last payouts that each key server handed over. */
  const onDisk = (await readRecord<{ waiting: Payout[]; had: Record<string, string | string[]> }>(payoutsFile)) ?? { waiting: [], had: {} };
  let payouts = onDisk.waiting;
  const savePayouts = async (next: Payout[]) => {
    payouts = next;
    await writeWhole(payoutsFile, JSON.stringify({ waiting: next, had: onDisk.had }));
  };
  const tokenHash = (token: string) => sha256Hex(new TextEncoder().encode(token));
  const keepPayout = async (from: string, token: string) => {
    const had = tokenHash(token);
    const before = [onDisk.had[from] ?? []].flat();
    if (before.includes(had)) return;
    onDisk.had[from] = [...before, had].slice(-20);
    await savePayouts([...payouts, { from, token, at: Date.now(), tries: 0, next: 0 }]);
  };
  /** Said when a payout is of another mint than this site's wallet. */
  const mintOf = (token: string) => {
    try {
      const { mint } = getTokenMetadata(token);
      return normalizeMint(mint) === normalizeMint(o.mint) ? '' : ` (it is ecash of ${mint}, and this site's wallet is at ${o.mint})`;
    } catch {
      return '';
    }
  };
  /** Has a payout of this key server's waited for less than a week? (Then no other is asked for.) */
  const stillWaiting = (from: string) => payouts.some((x) => x.from === from && Date.now() - x.at < 7 * 86_400_000);
  /** What each key server last said against a claim, told once. */
  const refusals = new Map<string, string>();
  async function takePayouts(name: string) {
    for (const p of payouts.filter((x) => x.next <= Date.now())) {
      if (restMs(o.mint)) return;
      const r = await wallet.takeBack(p.token, undefined, secrets.payoutSk);
      if ('back' in r) {
        money.commissionReceived += r.back;
        log(`${name}: received ${r.back} sat commission from ${p.from}`);
      } else if (!('spent' in r)) {
        // (Kept, however long: it may be at a mint that is away, or at one where this site has no wallet, from a key server of before 2026-12-27.)
        if (p.tries < 10 || p.tries % 24 === 0) log(`${name}: the commission from ${p.from} could not be received yet: ${r.unsure}${mintOf(p.token)}`);
        Object.assign(p, { tries: p.tries + 1, next: Date.now() + (restMs(o.mint) || Math.min(3_600_000, 10_000 * 2 ** p.tries)) });
        await savePayouts(payouts);
        continue;
      } else log(`error: ${name}: the commission from ${p.from} is lost: its token was spent before`);
      await savePayouts(payouts.filter((x) => x !== p));
    }
  }
  let claimingNow: Promise<void> | undefined;
  const claimCommission = () => (claimingNow ??= claimAll().catch((e: Error) => log(`error: commission: ${e.message}`)).finally(() => (claimingNow = undefined)));
  async function claimAll() {
    const p = await policyNow();
    await takePayouts(p.name);
    if (!p.commission?.percent || !relay) return;
    const keyServers = new Set(
      relay
        .events()
        .map(parseVideo)
        .filter((v): v is VideoInfo => !!v && commissionTerms(p, v).percent > 0)
        .map((v) => v.keyServer),
    );
    for (const ks of keyServers) {
      if (stillWaiting(ks)) continue; // (one at a time)
      try {
        // Any payout whose answer never came, before the next one: an answered claim says nothing of one before it that was cut off.
        const { lastPayout, payouts: last } = await jsonAtMost<{ lastPayout?: string; payouts?: string[] }>(await fetch(`${ks}/referrals/${pubkey}`, { signal: AbortSignal.timeout(20_000) }));
        for (const token of Array.isArray(last) ? last.slice(-5) : [lastPayout]) if (typeof token === 'string') await keepPayout(ks, token);
        await takePayouts(p.name);
        if (stillWaiting(ks)) continue;
        const url = `${ks}/referrals/claim`;
        const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', secpPublicKey(secrets.payoutSk)], ['mint', o.mint]] }, secrets.nostrSk);
        const res = await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` }, signal: AbortSignal.timeout(60_000) });
        const r = await jsonAtMost<{ paid?: number; token?: string; owedMsat?: number; error?: string }>(res);
        money.commissionOwedMsat.set(ks, r.owedMsat ?? 0);
        const no = r.token ? '' : String(r.error ?? '').slice(0, 300);
        if (no && refusals.get(ks) !== no) log(`${p.name}: ${ks} owes ${Math.floor((r.owedMsat ?? 0) / 1000)} sat of commission and does not pay it now: ${no}`);
        refusals.set(ks, no);
        if (r.token) {
          await keepPayout(ks, r.token);
          await takePayouts(p.name);
        }
      } catch (e) {
        log(`${p.name}: commission claim from ${ks} failed: ${(e as Error).message}`);
      }
    }
  }
  const claimTimer = setInterval(() => void claimCommission(), o.claimEveryMs ?? 20_000);
  claimTimer.unref();

  // ---- HTTP: the app, its config, and the API
  const appRoot = resolve(o.appDir);
  const readJson = (req: IncomingMessage) =>
    new Promise<Record<string, unknown>>((r) => {
      let s = '';
      req.on('data', (c) => (s.length < 10_000 ? (s += c) : undefined));
      req.on('end', () => {
        try {
          r(JSON.parse(s) as Record<string, unknown>);
        } catch {
          r({});
        }
      });
    });
  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
      if (path === '/config.json') {
        return json(200, { mint: o.mint, ...(o.viewerMints?.length ? { mints: o.viewerMints } : {}), relays, mirrors: o.mirrors, site: await policyNow(), ...(o.vault ? { vault: o.vault } : {}), ...(o.search ? { search: o.search } : {}), ...(o.ohttp ? { ohttp: { ...o.ohttp, keys: ohttpKeys } } : {}) });
      }
      if (path === '/api/sponsor' && req.method === 'POST') {
        const body = (await readJson(req)) as { address?: string; index?: number };
        // (Not in a queue: a key server that does not answer would hold up all the others. The wallet and the channels keep their own order.)
        const r = await sponsor(body, req.socket.remoteAddress ?? '');
        return json(r.status, r.body);
      }
      if (path === '/api/submissions') return json(200, submissions.slice(-100).reverse());
      if (path === '/api/stats') {
        const owed = [...money.commissionOwedMsat.values()].reduce((a, b) => a + b, 0);
        return json(200, { wallet: wallet.balance, inChannels: channels.lockedRemaining, sponsoredSpent: money.sponsoredSpent, sponsoredKeys: money.sponsoredKeys, sponsoredByChannel: money.sponsoredByChannel, commissionReceived: money.commissionReceived, commissionOwedMsat: owed });
      }
      if (path === '/api/claim' && req.method === 'POST') {
        await claimCommission();
        return json(200, { ok: true });
      }
      if (path === '/favicon.ico') return res.writeHead(204).end();
      let file = normalize(join(appRoot, path));
      if (file !== appRoot && !file.startsWith(appRoot + sep)) return json(403, { error: 'forbidden' });
      if (path.endsWith('/')) file = join(file, 'index.html');
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
      return res.end(body);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return json(404, { error: 'not found' });
      log(`${policy.name}: ${(e as Error).message}`);
      return json(500, { error: (e as Error).message });
    }
  });
  await new Promise<void>((r) => server.listen(o.port, '127.0.0.1', r));
  return {
    server,
    url: `http://127.0.0.1:${o.port}`,
    relayUrl: relay?.url,
    pubkey,
    policyFile,
    close: async () => {
      clearInterval(claimTimer);
      clearInterval(channelTimer);
      clearInterval(keysTimer);
      await relay?.close();
      await new Promise<void>((r) => server.close(() => r()));
      // (A payment under way ends first, unless the mint takes too long: it is written down, and the next start settles it.)
      await Promise.race([Promise.resolve(claimingNow).then(() => wallet.idle()), new Promise((r) => setTimeout(r, 10_000).unref())]);
      walletStore.close();
    },
  };
}
