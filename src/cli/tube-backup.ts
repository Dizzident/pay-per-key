/**
 * Back up a published video with paid storage hosts, keep it checked and
 * repaired, or restore it. Works against the network of `npm run tube:demo`.
 *
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" [--k 4 --n 6] [--watch] [--trust <pubkey>,…]
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" --status
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" --restore [--to http://mirror] [--out dir]
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" --leave 30 --checkers http://…,http://…    going away: checkers check, and hand the hosts 30 periods' pay
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" --back                                     back again: what they saw, and what is left of the pay
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" --release keys.json                        write the record with the piece keys: whoever has the file can restore the encrypted video
 *   npm run tube:backup -- --restore --from keys.json [--out dir]
 * A copy of the encrypted files is kept with the creator's keys (--no-own-copy: not). --max-month N: the most the backup may cost a month, in sat.
 * --attest publishes what this creator saw of each host, which also shows which hosts they use: off unless asked for.
 *   npm run tube:backup -- --name "Ada Lattice" --title "Conway" --endow 12 --auditors http://127.0.0.1:7401,http://127.0.0.1:7402,http://127.0.0.1:7403 [--threshold 2] [--endow-period 30] [--grace 15] [--auditor-fee 1]
 *     pay for 12 future periods now (locked ecash the hosts claim each period; auditors check and can move a failed host's pay); see docs/BACKUPS.md
 */
import { writeWhole } from '../lib/write-whole.ts';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { ChannelPayer } from '../lib/channel-payer.ts';
import type { SignedManifest } from '../lib/manifest.ts';
import { KIND, RelayPool, hostAttestationEvent, parseHostAttestation, parseStorageOffer, parseVideo, pubkeyOf, uploadBlob, publishWorked } from '../tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, moveUnderWay } from '../tube/publish.ts';
import { BackupAgent, backupEvent, keysFrom, openBackup, pieceBytesFor, releasable, requestBids, restore, type BackupDescriptor, type Candidate } from '../tube/backup.ts';
import { backupSecret, recordName } from '../lib/piece-keys.ts';
import { HostLedger, type HostRecord } from '../lib/market.ts';
import { Wallet } from '@cashu/cashu-ts';
import { fileStore, fileWalletAt, readRecord } from '../lib/file-store.ts';
import { LeaseHeld, StateDb } from '../lib/state-db.ts';
import { continueEndowment, endowBackup, planEndowment, type Endowed, type EndowmentDraft } from '../tube/endowment.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string' },
    title: { type: 'string' },
    k: { type: 'string', default: '4' },
    n: { type: 'string', default: '6' },
    watch: { type: 'boolean', default: false },
    status: { type: 'boolean', default: false },
    restore: { type: 'boolean', default: false },
    to: { type: 'string' },
    out: { type: 'string' },
    from: { type: 'string' },
    release: { type: 'string' },
    leave: { type: 'string' },
    checkers: { type: 'string', default: '' },
    back: { type: 'boolean', default: false },
    'no-own-copy': { type: 'boolean', default: false },
    'max-month': { type: 'string' },
    attest: { type: 'boolean', default: false },
    /** Attesters (pubkeys, comma-separated) whose records of hosts count alongside ours. Strangers' never do. */
    trust: { type: 'string', default: '' },
    /** Endowment: pay for this many future periods now, with these auditors. */
    endow: { type: 'string' },
    auditors: { type: 'string', default: '' },
    threshold: { type: 'string' },
    'endow-period': { type: 'string' },
    grace: { type: 'string' },
    'auditor-fee': { type: 'string', default: '1' },
  },
});
const written = async (blobs: Map<string, Uint8Array>, title: string) => {
  console.log(`restored "${title}": ${blobs.size} blobs, every one matching its hash`);
  if (!a.out) return;
  await mkdir(a.out, { recursive: true });
  for (const [h, b] of blobs) await writeFile(join(a.out, h), b);
  console.log(`written to ${a.out}`);
};
if (a.restore && a.from) {
  // Anyone, with the file a creator released.
  const d = JSON.parse(await readFile(a.from, 'utf8')) as BackupDescriptor;
  await written(await restore(d, console.log), d.title);
  process.exit(0);
}
if (!a.name || !a.title) {
  console.error('usage: npm run tube:backup -- --name "Creator" --title "part of a title" [--k 4 --n 6] [--watch | --status | --restore [--to mirror-url] [--out dir]]');
  process.exit(1);
}
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8')) as { mint: string; relays: { url: string }[] };
const { creator } = await loadOrCreateCreator(a.root!, a.name);
await moveUnderWay(a.root!, creator).then((x) => x && console.error(x));
const pk = pubkeyOf(creator.nostrSk);
const pool = new RelayPool(network.relays.map((r) => r.url));
const dir = creatorDir(a.root!, creator.slug);
const secret = backupSecret(creator.nostrSk);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const video = (await pool.query([{ kinds: [KIND.video], authors: [pk] }])).events
  .map((e) => parseVideo(e))
  .find((v) => v && v.title.toLowerCase().includes(a.title!.toLowerCase()));
type OwnRecord = { descriptor: BackupDescriptor; secret?: string };
/** This computer's own record of a backup, by the video's title: when the relays have lost everything, a backup is wanted most. */
async function ownRecord(title: string): Promise<OwnRecord | undefined> {
  for (const f of (await readdir(join(dir, 'backups')).catch(() => [] as string[])).filter((x) => /^[0-9a-f]{64}\.json$/.test(x))) {
    const own = await readRecord<OwnRecord>(join(dir, 'backups', f)).catch(() => undefined);
    if (own?.descriptor?.title.toLowerCase().includes(title.toLowerCase())) return own;
  }
  return undefined;
}
const wanted = video?.manifestSha256 ?? (a.restore ? (await ownRecord(a.title))?.descriptor.manifestSha256 : undefined);
if (!video && !wanted) {
  console.error(`no video by ${creator.name} matching "${a.title}" on the relays`);
  process.exit(1);
}

if (a.restore) {
  // The creator's key and the relays are enough. (Backups made for endowments, and older ones, have a public record.)
  const events = (await pool.query([{ kinds: [KIND.backup], authors: [pk], '#d': [recordName(secret, wanted!), wanted!] }])).events;
  // (Or this computer's own record: a backup of before the creator moved to another key, by a version that did not announce it again.)
  const own = await readRecord<{ descriptor: BackupDescriptor; secret?: string }>(join(dir, 'backups', `${wanted!}.json`));
  const found = events.sort((x, y) => y.created_at - x.created_at).map((ev) => openBackup(ev, secret)).find((x) => !!x) ?? (own && { d: own.descriptor, secret: own.secret });
  if (!found) {
    console.error('no backup record for this video on the relays');
    process.exit(1);
  }
  const { d } = found;
  const blobs = await restore(d, console.log, d.unique && keysFrom(d, found.secret ?? secret));
  await written(blobs, d.title);
  if (a.to) {
    for (const [i, [h, b]] of [...blobs].entries()) await uploadBlob(a.to, b, i === 0 ? 'application/json' : 'video/mp2t', h, creator.nostrSk, i === 0 ? 'manifest' : 'segment');
    console.log(`uploaded to ${a.to}: the video plays from there again`);
  }
  pool.close();
  process.exit(0);
}

if (!video) process.exit(1); // (said above)
await mkdir(join(dir, 'backups'), { recursive: true });
// One run at a time looks after a video: each keeps the whole record of its backup (<video>.json, the refund keys of what
// is locked included) and writes all of it, so two would overwrite each other's.
const taken = () => {
  console.error(`another run has taken over the backup of "${video.title}" while this one was paused: this one ends`);
  process.exit(1);
};
const run = a.status ? undefined : await new StateDb(join(dir, 'backups', `${video.manifestSha256}.run.db`)).takeLease('run', { onLost: taken }).catch((e: Error) => {
  if (!(e instanceof LeaseHeld)) throw e;
  console.error(`another run (--watch?) looks after the backup of "${video.title}": end it first (Ctrl-C). Nothing was done or paid.`);
  process.exit(1);
});
/** Before anything is written or paid: a run that was paused for half a minute may have lost its place to another. */
const stillOurs = () => void (run && !run.held() && taken());
// One program at a time has a wallet: while another run (--watch) has the creator's, this video gets one of its own, and keeps it.
const purseFor = async () => {
  const [all, own] = [join(dir, 'backup'), join(dir, 'backups', video.manifestSha256)];
  if (existsSync(`${own}.wallet.json.db`)) return { path: `${own}.`, store: await fileWalletAt(`${own}.wallet.json`, network.mint) };
  try {
    return { path: `${all}-`, store: await fileWalletAt(`${all}-wallet.json`, network.mint) };
  } catch (e) {
    if (!(e instanceof LeaseHeld)) throw e;
    console.log('another run has this creator’s backup wallet open: this video is paid from a wallet of its own');
    return { path: `${own}.`, store: await fileWalletAt(`${own}.wallet.json`, network.mint) };
  }
};
// (--status only looks: it opens neither. Loading the channels would sweep their change into a wallet that ends with it.)
const purse = a.status ? undefined : await purseFor();
const wallet = await ViewerWallet.open(network.mint, purse ? { store: purse.store } : {});
if (!a.status && wallet.balance < 100) await wallet.topUp(200); // test mint: the invoice pays itself
// A run ends long before a change sweep's later moment (10 min to 12 h), and its timers do not keep it alive: swept at the close.
const payer = await ChannelPayer.load(wallet, purse ? purse.store.beside(`${purse.path}channels.json`) : { load: async () => null, save: async () => undefined }, { changeDelaySec: [0, 0] });
const recordStore = fileStore(join(dir, 'backups', `${video.manifestSha256}.json`));
const store = { load: recordStore.load, save: async (d: string) => (stillOurs(), recordStore.save(d)) };
// The market: hosts' standing offers, plus quotes made for this request (a host's quote wins over its list price).
const market = async (pieceBytes: number, pieces: number): Promise<Candidate[]> => {
  const [list, bids] = await Promise.all([
    pool.query([{ kinds: [KIND.storageOffer] }]).then((r) => r.events.map(parseStorageOffer).filter((x) => !!x)),
    requestBids(pool, { pieces, pieceBytes, mint: network.mint, unit: 'sat' }, 2000),
  ]);
  console.log(`market: ${list.length} standing offers, ${bids.length} bids`);
  return [...bids, ...list];
};
// What we know of hosts, kept across all our backups; plus records from attesters we trust.
const ledgerFile = join(dir, 'hosts.json');
const ledger = HostLedger.from(await fileStore(ledgerFile).load());
const trusted = a.trust!.split(',').map((x) => x.trim()).filter(Boolean);
const attested = new Map<string, HostRecord[]>();
if (trusted.length)
  for (const ev of (await pool.query([{ kinds: [KIND.hostAttestation], authors: trusted }])).events) {
    const x = parseHostAttestation(ev);
    if (x) attested.set(x.host, [...(attested.get(x.host) ?? []), x]);
  }
const attest = async () => {
  if (!a.attest) return; // it shows which hosts this creator uses
  for (const [host, r] of ledger.entries()) await publishWorked(pool, hostAttestationEvent({ host, ...r }, creator.nostrSk), creator.nostrSk).catch(() => undefined);
};
// The encrypted files, on this disk: repairs are made from them, and they survive every host.
const copyFile = join(dir, 'backups', `${video.manifestSha256}.copy`);
const ownCopy = {
  load: () => readFile(copyFile).then((b) => new Uint8Array(b), () => null),
  save: async (b: Uint8Array) => {
    await writeFile(`${copyFile}.new`, b, { mode: 0o600 });
    await rename(`${copyFile}.new`, copyFile);
  },
};
const opts = {
  payer, store, samples: 16, log: console.log, attested,
  ...(a['max-month'] && { maxMonthly: Number(a['max-month']) }),
  ...(!a['no-own-copy'] && { own: ownCopy }),
  ledger: { hosts: ledger, save: () => ledger.saveTo(fileStore(ledgerFile)) },
  publish: async (d: BackupDescriptor, from?: string) => void (await publishWorked(pool, backupEvent(d, creator.nostrSk, d.unique && secret, from), creator.nostrSk)),
};

let agent = await BackupAgent.load(opts);
if (!agent) {
  // The encrypted blobs, fetched from the mirrors and checked: the creator needs no local copy.
  const blobs: Uint8Array[] = [];
  let manifest: SignedManifest | undefined;
  let base = '';
  for (const url of video.manifestUrls) {
    const b = await fetch(url).then(async (r) => (r.ok ? new Uint8Array(await r.arrayBuffer()) : undefined), () => undefined);
    if (b && sha(b) === video.manifestSha256) {
      blobs.push(b);
      manifest = JSON.parse(new TextDecoder().decode(b)) as SignedManifest;
      base = new URL(url).origin;
      break;
    }
  }
  if (!manifest) throw new Error('no mirror served the manifest');
  for (const s of manifest.manifest.segments) {
    const b = new Uint8Array(await (await fetch(`${base}/${s.cipherSha256}`)).arrayBuffer());
    if (sha(b) !== s.cipherSha256) throw new Error(`segment ${s.index} does not match its hash`);
    blobs.push(b);
  }
  const size = blobs.reduce((t, b) => t + b.length, 0);
  const offers = await market(pieceBytesFor(size, Number(a.k)), Number(a.n));
  if (a.endow) console.log('for an endowment the pieces are plain and the record public, as auditors must rebuild them: hosts can then share or fetch pieces, and pass checks without storing them (experimental)');
  agent = await BackupAgent.create({ ...opts, blobs, manifestSha256: video.manifestSha256, title: video.title, k: Number(a.k), n: Number(a.n), secret, plain: !!a.endow, offers, mint: network.mint, unit: 'sat' });
}

const endowFile = join(dir, 'backups', `${video.manifestSha256}.endowment.json`);
let endowed = await readRecord<{ terms: { periods: number; periodSec: number; start: number; graceSec: number } }>(endowFile);
// An endowment under way: the only way to money that is locked already. It goes once every host and auditor has its payments.
const draftFile = join(dir, 'backups', `${video.manifestSha256}.endowing.json`);
// (Never begin another beside one that cannot be read.)
let draft = await readRecord<EndowmentDraft>(draftFile);
const keeper = {
  log: console.log,
  save: async (d: EndowmentDraft | undefined) => {
    draft = d;
    await (d ? writeWhole(draftFile, JSON.stringify(d)) : rm(draftFile, { force: true }));
  },
};
/** Funds it as far as that is not done, and tells whoever has not taken its payments, again and again for a while (with --watch: until all have). */
const endow = async (o: { funder: typeof wallet; wallet: Wallet }, first?: () => Promise<Endowed>) => {
  for (let i = 0; ; i++) {
    const e = i || !first ? await continueEndowment({ ...o, ...keeper }, draft!) : await first();
    if (!endowed) {
      endowed = { terms: e.terms };
      await writeFile(endowFile, JSON.stringify({ terms: e.terms, record: e.record, budget: e.budget }, null, 2));
      console.log(`endowed for ${e.terms.periods} periods of ${e.terms.periodSec} s: ${e.budget.locked} sat locked in ${e.budget.slots} payments (${e.budget.net} to payees, ${e.budget.claimFees} in claim fees); any ${e.terms.threshold} of ${e.terms.auditors.length} auditors can move a failed host's pay`);
    }
    if (!e.refused.length) return await keeper.save(undefined), true;
    for (const r of e.refused) console.log(`  has not taken its payments: ${r}`);
    if (i >= 4 && !a.watch) return console.log(`they are kept in ${draftFile}, and offered again whenever this program runs`), false;
    await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * 2 ** i)));
  }
};
if (draft && !a.status) {
  console.log('going on with the endowment begun earlier, on its own terms');
  const mintWallet = new Wallet(network.mint, { unit: 'sat' });
  await mintWallet.loadMint();
  const left = draft.specs.reduce((t, s, i) => t + (draft!.funding?.proofs[i] ? 0 : s.amount), 0);
  if (left && wallet.balance < left + 10) await wallet.topUp(left + 10 - wallet.balance); // test mint: the invoice pays itself
  const all = await endow({ funder: wallet, wallet: mintWallet });
  if (a.endow) {
    pool.close();
    process.exit(all ? 0 : 1);
  }
}
if (a.endow) {
  if (endowed) throw new Error(`already endowed (${endowFile})`);
  // Pay for N periods now. The hosts claim each one as it ends; the auditors check them and, any
  // `threshold` together, can move a failed host's remaining pay to the host that replaces it.
  const urls = a.auditors!.split(',').map((x) => x.trim()).filter(Boolean);
  if (!urls.length) throw new Error('--endow needs --auditors url,url,… (run them with npm run tube:auditor)');
  const auditors = await Promise.all(urls.map(async (url) => ({ url, pubkey: ((await (await fetch(`${url}/auditor/info`)).json()) as { pubkey: string }).pubkey })));
  const mintWallet = new Wallet(network.mint, { unit: 'sat' });
  await mintWallet.loadMint();
  const pieces = agent.report.pieces.filter((p) => p.state === 'ok');
  if (pieces.length !== agent.descriptor.n) throw new Error('repair the backup before endowing it (some pieces are lost)');
  const periodSec = Number(a['endow-period'] ?? Math.max(...pieces.map((p) => p.periodSec)));
  const o = {
    funder: wallet, wallet: mintWallet, descriptor: agent.descriptor, pieces, auditors, threshold: Number(a.threshold ?? Math.floor(auditors.length / 2) + 1),
    periods: Number(a.endow), periodSec, graceSec: Number(a.grace ?? Math.ceil(periodSec / 2)), auditorFee: Number(a['auditor-fee']),
  };
  const plan = await planEndowment(o);
  if (wallet.balance < plan.budget.locked + 10) await wallet.topUp(plan.budget.locked + 10 - wallet.balance); // test mint: the invoice pays itself
  const all = await endow(o, () => endowBackup({ ...o, ...keeper }, plan));
  pool.close();
  process.exit(all ? 0 : 1);
}

if (a.release) {
  await writeFile(a.release, JSON.stringify(releasable(agent.descriptor, agent.secret ?? secret)), { mode: 0o600 });
  console.log(`written to ${a.release}: whoever has it can restore the encrypted video (watching it still takes the video's keys). A host that gets it can fake its checks from then on.`);
  pool.close();
  process.exit(0);
}
if (a.leave) {
  const { until } = await (async () => {
    const need = agent!.report.pieces.reduce((t, p) => t + (p.price + 4) * Number(a.leave), 20);
    if (wallet.balance < need) await wallet.topUp(need - wallet.balance); // test mint: the invoice pays itself
    return agent!.leave({ checkers: a.checkers!.split(',').map((x) => x.trim()).filter(Boolean), periods: Number(a.leave) });
  })();
  console.log(`the hosts are checked and paid until ${new Date(until * 1000).toISOString()}; nobody repairs a lost piece meanwhile (--back when you return)`);
  pool.close();
  process.exit(0);
}
if (a.back) {
  for (const { checker, report } of await agent.back()) {
    console.log(report ? `${checker}:` : `${checker}: no answer`);
    for (const p of report?.pieces ?? []) console.log(`  ${p.url}: ${p.checks} checks, ${p.paid} paid, ${p.failed} failed`);
  }
}

/** Pieces without a host: lost just now, or earlier, when no other host could be had. */
const lostPieces = () => agent!.report.pieces.filter((p) => p.state === 'lost').length;
const show = () => {
  const r = agent!.report;
  console.log(`"${agent!.descriptor.title}": ${agent!.descriptor.n} pieces (any ${agent!.descriptor.k}); ${r.checks} checks, ${r.failedChecks} failed, ${r.repairs} repairs, ${r.moves} moves, ${r.spent} sat paid`);
  for (const p of r.pieces) console.log(`  piece ${p.index}: ${p.host} ${p.state}${p.why ? ` (${p.why})` : ''}, ${p.periodsPaid} periods paid`);
};
if (a.status) {
  show();
  if (endowed) {
    const t = endowed.terms;
    console.log(`endowed: ${t.periods} periods of ${t.periodSec} s from ${new Date(t.start * 1000).toISOString()}; the hosts claim each period themselves`);
    for (const p of agent.report.pieces) {
      const st = (await fetch(`${p.host}/storage/${agent.descriptor.pieces[p.index]!.sha256}/status`).then((r) => (r.ok ? r.json() : undefined), () => undefined)) as { periodsPaid?: number; paidUntil?: number } | undefined;
      console.log(`  piece ${p.index} at ${p.host}: ${st ? `${st.periodsPaid} periods paid, paid until ${st.paidUntil ? new Date(st.paidUntil * 1000).toISOString() : '-'}` : 'not there (the auditors may have moved it)'}`);
    }
  }
} else if (endowed) {
  console.log('this backup is endowed: the hosts are paid from it and the auditors check them, so this agent no longer pays or repairs (--status to look)');
} else if (a.watch) {
  console.log('checking each host once per period, repairing, and looking for cheaper hosts every few minutes; Ctrl-C to stop');
  const pieceBytes = agent.descriptor.shardSize;
  let lastLook = Date.now();
  let [nextOwn, misses, tryAgain] = [0, 0, 0];
  /** What goes wrong in one part of a round (the mint away, a full disk) ends neither the others nor the program. */
  const goesWell = (part: () => Promise<unknown>) => part().then(() => true, (e: Error) => (console.error(`failed, and is tried again: ${e.message}`), false));
  for (;;) {
    stillOurs();
    if (Date.now() >= nextOwn) {
      const well = await goesWell(async () => (await agent!.checkOwn(), await agent!.settleVouchers()));
      nextOwn = Date.now() + (well ? 86_400_000 : 3_600_000);
    }
    let lost = 0;
    await goesWell(async () => (lost = await agent!.check()));
    // A piece that found no new host when it was lost is tried again, ever less often: no other host then, or no line to the relays.
    const missing = lostPieces();
    if (lost || (missing && Date.now() >= tryAgain)) {
      tryAgain = Date.now() + Math.min(3_600_000, 10_000 * 2 ** misses++);
      await goesWell(async () => (await agent!.repair(await market(pieceBytes, missing), network.mint, 'sat')) >= missing && (misses = 0));
    }
    if (Date.now() - lastLook > 300_000) {
      lastLook = Date.now();
      await goesWell(async () => (await agent!.rebalance(await market(pieceBytes, 2), network.mint, 'sat'), await attest()));
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
} else {
  await agent.checkOwn();
  await agent.check(!a.back);
  if (lostPieces()) await agent.repair(await market(agent.descriptor.shardSize, lostPieces()), network.mint, 'sat');
  await attest();
  show();
}
pool.close();
process.exit(0);
