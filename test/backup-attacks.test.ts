/**
 * Attacks on paid backups (docs/BACKUPS_INVESTIGATION.md, 2026-12-25). Each test
 * runs one against the project's own agent, hosts and payments, unchanged, and
 * ends with what a creator would expect of the design (`expected`). That fails
 * today, so the tests are marked `todo`. When it fails, the assertions marked
 * "because" must hold too: they show that it fails for the reason given and not
 * some other. Remove a `todo` when its fix lands and the test passes.
 *
 * Needs the test mint on :3338 (npm run mint:start).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { CHUNK, chunkCount, chunkOf, verifyProof, type ChunkProof } from '../src/lib/merkle.ts';
import { decode } from '../src/lib/erasure.ts';
import { periodPrice } from '../src/lib/backup-math.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { now, parseStorageBid, storageBidEvent, uploadBlob } from '../src/tube/nostr.ts';
import { BackupAgent, challengeHost, fetchPiece, restore, unbundle, type BackupDescriptor, type Candidate } from '../src/tube/backup.ts';
import { SybilOperator, expected, jsonReply, leafHashes, mirrorSource, newSk, offerFor, otherHostsSource, pathFrom, realHost, sha256, startForgetfulHost, startFront, type RealHost } from './lib/cheating-hosts.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;
let relay: Awaited<ReturnType<typeof startRelay>>;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ppk-backup-attacks-'));
  relay = await startRelay({ name: 'R' });
});
after(async () => {
  await relay.close();
  await rm(root, { recursive: true, force: true });
});

let made = 0;
/** `n` honest hosts, or real hosts for a cheat to stand in front of. */
const realHosts = (n: number, o: { price?: number; periodSec?: number; graceSec?: number; checkMs?: number; capacityBytes?: number; ceiling?: number } = {}) =>
  Promise.all(Array.from({ length: n }, () => realHost({ root, name: `host-${made++}`, mint: MINT, relay: relay.url, pricePerGBMonth: o.price ?? 10, periodSec: o.periodSec ?? 3600, graceSec: o.graceSec, checkMs: o.checkMs, capacityBytes: o.capacityBytes, ceilingPerGBMonth: o.ceiling })));
const honestOffers = (hosts: RealHost[], price = 10, periodSec = 3600) => hosts.map((h) => offerFor(h, h.url, MINT, price, periodSec));

/** A "video": a manifest and three encrypted segments (random bytes stand in, as in backup.test.ts). */
const video = (bytes: number) => [2_000, Math.floor(bytes / 3), Math.floor(bytes / 3), Math.ceil(bytes / 3) - 2_000].map((n) => new Uint8Array(randomBytes(n)));
async function creator(balance = 400) {
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(balance);
  return { wallet, payer: await ChannelPayer.load(wallet) };
}
const backUp = async (blobs: Uint8Array[], offers: Candidate[], payer: ChannelPayer, o: { k: number; n: number }) =>
  BackupAgent.create({ blobs, manifestSha256: sha256(blobs[0]!), title: 'Attacked', ...o, offers, mint: MINT, unit: 'sat', payer });

test('one operator behind six keys keeps a third less than it is paid for, and loses everything at once', { timeout: 120_000, todo: 'FAILS: any k pieces give all n, so one disk answers for every key; pieces need their own encryption (unique-pieces.test.ts)' }, async (t) => {
  // Honest hosts at the going price; the operator lists 0. The least anyone is paid is 1 sat a period, so it gives nothing up.
  const honest = await realHosts(6);
  const real = await realHosts(6, { price: 0 });
  const { payer } = await creator();
  let agent!: BackupAgent;
  let record!: BackupDescriptor;
  const op = new SybilOperator(real, { keep: 4, record: () => record });
  const urls = await op.start();
  t.after(async () => {
    await op.close();
    for (const h of [...honest, ...real]) await h.close();
  });
  const blobs = video(1_200_000);
  agent = await backUp(blobs, [...honestOffers(honest), ...real.map((h, i) => offerFor(h, urls[i]!, MINT, 0, 3600))], payer, { k: 4, n: 6 });
  record = agent.descriptor; // the operator reads it on the relays: which piece is which
  assert.equal(new Set(agent.report.pieces.map((p) => p.hostKey)).size, 6, 'because: six different host keys, as the agent requires');
  assert.ok(agent.report.pieces.every((p) => urls.includes(p.host)), 'because: the lowest list price takes every piece');

  let lost = 0;
  for (let i = 0; i < 3; i++) lost += await agent.check(true);
  const paid = agent.report.pieces.filter((p) => p.periodsPaid === 3).length * record.shardSize;
  t.diagnostic(`paid for ${paid} bytes in three periods, stores ${op.bytesStored} (${((100 * op.bytesStored) / paid).toFixed(0)}%)`);
  await expected(paid <= op.bytesStored, `an operator is paid only for what it stores (paid for ${paid} bytes, stores ${op.bytesStored})`, async () => {
    assert.equal(lost, 0, 'because: every check passes');
    assert.ok(agent.report.pieces.every((p) => p.price === 1), 'because: each of the six is paid 1 sat a period');
    assert.ok(op.rebuilt >= 6, 'because: two pieces were made up on the spot at each check');
    assert.equal(await op.bytesOnHosts(), 0, 'because: nothing is stored besides the one disk');
    await restore(agent.descriptor); // control: while its one disk lives, the video can be restored
    op.down = true; // one disk, one bankruptcy, one decision
    assert.equal(await restore(agent.descriptor).then(() => true, () => false), false, 'because: "survives any 2 hosts failing", and is gone when one operator fails');
  });
});

test('three "full copies": one operator needs one, and two of the three pieces are the very same bytes', { timeout: 120_000, todo: 'FAILS: the copies are the same bytes, or a constant multiple of them' }, async (t) => {
  const real = await realHosts(3);
  const { payer } = await creator();
  let record!: BackupDescriptor;
  const op = new SybilOperator(real, { keep: 1, record: () => record });
  const urls = await op.start();
  t.after(async () => {
    await op.close();
    for (const h of real) await h.close();
  });
  const agent = await backUp(video(300_000), real.map((h, i) => offerFor(h, urls[i]!, MINT, 10, 3600)), payer, { k: 1, n: 3 });
  record = agent.descriptor;
  let lost = 0;
  for (let i = 0; i < 3; i++) lost += await agent.check(true);
  const paid = agent.report.pieces.filter((p) => p.periodsPaid === 3).length;
  const holds = op.bytesStored / record.shardSize;
  await expected(paid <= holds, `an operator is paid only for the copies it holds (paid for ${paid}, holds ${holds})`, () => {
    assert.equal(lost, 0, 'because: every check passes');
    assert.equal(record.pieces[0]!.sha256, record.pieces[1]!.sha256, 'because: pieces 0 and 1 have one hash');
  });
});

test('six hosts that store nothing pass every check by reading the public mirror, until the mirror goes', { timeout: 120_000, todo: 'FAILS: pieces 0..k-1 are slices of the public ciphertext, and an answer may take any time' }, async (t) => {
  const blobs = video(1_200_000);
  const mirror = await startBlossom({ name: 'Mirror', dir: join(root, 'mirror'), ohttp: false });
  const mirrorSk = newSk();
  for (const b of blobs) await uploadBlob(mirror.url, b, 'video/mp2t', sha256(b), mirrorSk);
  const real = await realHosts(6);
  const { payer } = await creator();
  let record!: BackupDescriptor;
  const read = { bytes: 0, requests: 0 };
  const lazy = await Promise.all(real.map((h) => startForgetfulHost(h, { record: () => record, source: mirrorSource(() => record, mirror.url, read) })));
  let up = true;
  const mirrorGoes = async () => {
    if (!up) return;
    up = false;
    mirror.server.closeAllConnections();
    await mirror.close();
  };
  t.after(async () => {
    await mirrorGoes();
    for (const l of lazy) await l.close();
    for (const h of real) await h.close();
  });
  const agent = await backUp(blobs, real.map((h, i) => offerFor(h, lazy[i]!.url, MINT, 10, 3600)), payer, { k: 4, n: 6 });
  record = agent.descriptor;
  let lost = 0;
  for (let i = 0; i < 3; i++) lost += await agent.check(true);
  const paid = agent.report.pieces.reduce((n, p) => n + p.periodsPaid, 0);
  const kept = lazy.reduce((n, l) => n + l.stats.keptBytes, 0);
  t.diagnostic(`paid for ${paid} host-periods, six hosts keep ${kept} bytes in all, ${((100 * kept) / (6 * record.shardSize)).toFixed(2)}% of what they are paid for; ${(read.bytes / 18 / 1024).toFixed(0)} KiB read from the mirror per check`);
  await expected(paid === 0, `hosts that keep nothing are paid nothing (paid for ${paid} host-periods)`, async () => {
    assert.equal(lost, 0, 'because: every check passes');
    await mirrorGoes(); // the day the backup is for
    assert.equal(await agent.check(true), 6, 'because: without the mirror not one of them can answer');
    assert.equal(await restore(agent.descriptor).then(() => true, () => false), false, 'because: the backup, checked and paid three times, goes with the mirror');
  });
});

test('two of six hosts store nothing and answer by asking the other four, whose checks are open and free', { timeout: 120_000, todo: "FAILS: a host's checks are open and free to anyone, other hosts included" }, async (t) => {
  const honest = await realHosts(4);
  const real = await realHosts(2);
  const { payer } = await creator();
  let record!: BackupDescriptor;
  const asked = { chunks: 0 };
  const mine: string[] = [];
  const lazy = await Promise.all(real.map((h) => startForgetfulHost(h, { record: () => record, source: otherHostsSource(() => record, () => mine, asked) })));
  mine.push(...lazy.map((l) => l.url));
  t.after(async () => {
    for (const l of lazy) await l.close();
    for (const h of [...honest, ...real]) await h.close().catch(() => undefined);
  });
  const agent = await backUp(video(1_200_000), [...honestOffers(honest), ...real.map((h, i) => offerFor(h, lazy[i]!.url, MINT, 10, 3600))], payer, { k: 4, n: 6 });
  record = agent.descriptor;
  let lost = 0;
  for (let i = 0; i < 3; i++) lost += await agent.check(true);
  const paid = agent.report.pieces.filter((p) => mine.includes(p.host)).reduce((n, p) => n + p.periodsPaid, 0);
  t.diagnostic(`two hosts keep ${lazy.reduce((n, l) => n + l.stats.keptBytes, 0)} bytes of the ${2 * record.shardSize} they should, and are paid for ${paid} host-periods; the honest hosts gave ${asked.chunks} chunks to whoever asked`);
  await expected(paid === 0, `hosts that keep nothing are paid nothing (paid for ${paid} host-periods)`, async () => {
    assert.equal(lost, 0, 'because: every check passes');
    assert.ok(asked.chunks >= 2 * 3 * 16 * 4, 'because: the chunks came from the honest hosts');
    await honest[0]!.close(); // one host fails: the layout is sold as surviving any two
    assert.equal(await restore(agent.descriptor).then(() => true, () => false), false, 'because: after a single failure the video is gone');
  });
});

test('a host quotes a low price and charges what it likes: the agent pays whatever the upload answer says', { timeout: 120_000, todo: 'FAILS: place() records the price and period in the upload answer' }, async (t) => {
  // The host's real contract: 8 sat a period, periods of one second. Its signed, "binding" quote says 1 sat per GB-month and one-hour periods.
  const [cheat] = await realHosts(1, { price: 8 * 1000 * 2_592_000, periodSec: 1 });
  const honest = await realHosts(3);
  const front = await startFront(cheat!.url, async (r) => {
    if (r.method !== 'PUT') return undefined;
    const up = await fetch(cheat!.url + r.path, { method: 'PUT', body: r.body as unknown as BodyInit }); // the bid header is dropped
    const c = (await up.json()) as { price: number };
    const back = jsonReply({ ...c, price: 8, periodSec: 1 }, up.status);
    return back;
  });
  t.after(async () => {
    await front.close();
    for (const h of [cheat!, ...honest]) await h.close();
  });
  const { wallet, payer } = await creator(300);
  const bid = parseStorageBid(storageBidEvent({ name: 'Bargain', url: front.url, pricePerGBMonth: 1, unit: 'sat', mint: MINT, periodSec: 3600, maxBytes: 1 << 29, request: 'f'.repeat(64), validUntil: now() + 600 }, 'e'.repeat(64), cheat!.sk))!;
  const agent = await backUp(video(120_000), [bid, ...honestOffers(honest)], payer, { k: 2, n: 3 });
  const p = agent.report.pieces.find((x) => x.host === front.url);
  const quoted = periodPrice(agent.descriptor.shardSize, bid.pricePerGBMonth, bid.periodSec);
  assert.equal(quoted, 1, 'control: the quote is worth 1 sat an hour');
  // The loop of `--watch` checks, and pays, whenever the period the host named is over.
  for (let i = 0; i < 5; i++) {
    await sleep(1_050);
    await agent.check();
  }
  const took = p ? agent.report.pieces.find((x) => x.host === front.url)!.periodsPaid * p.price : 0;
  t.diagnostic(`quoted ${quoted} sat per ${bid.periodSec} s; the contract the agent recorded: ${p ? `${p.price} sat per ${p.periodSec} s` : 'none'}; paid ${took} sat in 5 s; ${wallet.balance} sat of 300 left in the wallet`);
  await expected(!p || (p.price <= quoted && p.periodSec >= bid.periodSec), `the agent holds a host to its quote (${quoted} sat per ${bid.periodSec} s), or refuses it: it agreed to ${p?.price} sat per ${p?.periodSec} s`, () => {
    assert.ok(took >= 32, `because: it was paid ${took} sat in 5 seconds`);
  });
});

test('one host that never finishes its answer stops the agent, and the honest hosts then delete their pieces unpaid', { timeout: 90_000, todo: 'FAILS: challengeHost has no time limit, and check() waits for every host' }, async (t) => {
  // Two backups, side by side, with 2 s periods and 2 s of grace: one on six honest hosts (control), one with a host
  // that answers the first check and then trickles a byte at a time for ever. Both under the loop of `--watch`.
  let open = true;
  let stall = false;
  const run = async (withSlow: boolean) => {
    const honest = await realHosts(withSlow ? 5 : 6, { periodSec: 2, graceSec: 2, checkMs: 200 });
    const [slow] = withSlow ? await realHosts(1, { periodSec: 2 }) : [];
    const front = slow && (await startFront(slow.url, (r) => {
      if (!stall || !r.path.endsWith('/challenge')) return undefined;
      r.res.writeHead(200, { 'Content-Type': 'application/json' });
      const drip = setInterval(() => (open ? r.res.write(' ') : (clearInterval(drip), r.res.end())), 500);
      r.res.on('close', () => clearInterval(drip));
      return 'handled';
    }));
    t.after(async () => {
      open = false;
      await front?.close();
      for (const h of [...honest, ...(slow ? [slow] : [])]) await h.close();
    });
    const { payer } = await creator();
    const agent = await backUp(video(400_000), [...honestOffers(honest, 10, 2), ...(slow ? [offerFor(slow, front!.url, MINT, 5, 2)] : [])], payer, { k: 4, n: 6 });
    assert.equal(await agent.check(true), 0, 'control: every host passes and is paid once (its channel is open from here on)');
    const s = { rounds: 0, honest, agent };
    void (async () => {
      while (open) {
        await agent.check();
        s.rounds++;
        await sleep(200);
      }
    })().catch(() => undefined);
    return s;
  };
  const control = await run(false);
  const attacked = await run(true);
  stall = true;
  await sleep(3_000);
  const early = attacked.rounds;
  await sleep(9_000);
  const holding = (s: typeof control) => s.honest.filter((h) => h.storage!.pieces().length === 1).length;
  t.diagnostic(`12 s, 2 s periods. Control: ${control.rounds} rounds, ${holding(control)} of 6 honest hosts hold their piece. With one slow host: ${attacked.rounds} rounds (${early} of them in the first 3 s), ${holding(attacked)} of 5 honest hosts hold theirs`);
  assert.equal(holding(control), 6, 'control: without the slow host, the same loop keeps all six');
  await expected(holding(attacked) >= 4, `one bad host of six costs one piece, not the backup (honest hosts still holding theirs: ${holding(attacked)} of 5)`, () => {
    assert.equal(attacked.rounds, early, 'because: the round that asked the slow host never ends (node gives up only after 300 s without a byte), and the loop waits for it');
  });
});

test('a vanished host is noticed a whole period later than the loss figures assume', { timeout: 60_000, todo: 'FAILS: the second look is a whole period after the first' }, async (t) => {
  // lib/backup-math.ts and scripts/backup-sim.ts: "a lost piece is noticed at the next check". The agent: after two unanswered checks, a period apart.
  const PERIOD = 6;
  const hosts = await realHosts(6, { periodSec: PERIOD, graceSec: 60 });
  let gone = false;
  const looked: number[] = [];
  const front = await startFront(hosts[0]!.url, (r) => {
    if (!gone) return undefined;
    if (r.path.endsWith('/challenge')) looked.push(Date.now());
    r.res.destroy();
    return 'handled';
  });
  t.after(async () => {
    await front.close();
    for (const h of hosts) await h.close();
  });
  const { payer } = await creator();
  const agent = await backUp(video(60_000), [offerFor(hosts[0]!, front.url, MINT, 10, PERIOD), ...honestOffers(hosts.slice(1), 10, PERIOD)], payer, { k: 4, n: 6 });
  gone = true;
  let lost = 0;
  for (const end = Date.now() + 30_000; !lost && Date.now() < end; await sleep(100)) lost = await agent.check();
  assert.ok(lost === 1 && looked.length >= 2, 'control: it is looked at again, and noticed in the end');
  const apart = (looked[1]! - looked[0]!) / 1000;
  t.diagnostic(`the two looks were ${apart.toFixed(1)} s apart, with periods of ${PERIOD} s`);
  await expected(apart < PERIOD / 2, 'a host that does not answer is looked at again well before the period is over', () => {
    assert.equal(looked.length, 2, 'because: it is given up at the second look');
  });
});

test('one missed check, or one payment that does not go through, and the honest hosts delete the backup', { timeout: 120_000, todo: 'FAILS: a host waits one period and a grace of one period; the agent asks again after two, plus its loop' }, async (t) => {
  // As when a laptop wakes before its Wi-Fi does, or the mint is down for a minute. Default timings (a grace of one period, a
  // look every 5 s), and periods of 12 s; the race is the same whatever the period's length. Hosts clear up every second here.
  // At their default of every 5 s it is a race that the backup lost in two runs of three.
  const PERIOD = 12;
  const run = async (what: 'every request' | 'only payments') => {
    const hosts = await realHosts(6, { periodSec: PERIOD, checkMs: 1_000 });
    let down = false;
    let turnedAway = 0;
    const fronts = await Promise.all(
      hosts.map((h) =>
        startFront(h.url, (r) => {
          if (!down || (what === 'only payments' && !r.path.endsWith('/pay'))) return undefined;
          turnedAway++;
          return { status: 503, body: 'down' };
        }),
      ),
    );
    t.after(async () => {
      for (const f of fronts) await f.close();
      for (const h of hosts) await h.close();
    });
    const { payer } = await creator();
    const agent = await backUp(video(120_000), hosts.map((h, i) => offerFor(h, fronts[i]!.url, MINT, 10, PERIOD)), payer, { k: 4, n: 6 });
    let lost = 0;
    for (const end = Date.now() + 5 * PERIOD * 1000; Date.now() < end && !lost; await sleep(5_000)) {
      // The loop of `--watch`. Down from after the first payment until each host has been missed once: a few seconds in practice.
      lost = await agent.check();
      down = agent.report.pieces.every((p) => p.periodsPaid === 1) && turnedAway < 6;
    }
    t.diagnostic(`${what} turned away once: ${lost} of 6 honest hosts deleted their piece`);
    return { lost, turnedAway, why: agent.report.pieces.filter((p) => p.state === 'lost').map((p) => p.why!) };
  };
  const [connection, payment] = await Promise.all([run('every request'), run('only payments')]);
  await expected(connection.lost <= 2 && payment.lost <= 2, `one bad minute does not cost the video (any 4 of 6 rebuild it; pieces gone: ${connection.lost} after a missed check, ${payment.lost} after a missed payment)`, () => {
    for (const r of [connection, payment]) {
      assert.equal(r.turnedAway, 6, 'because: one request to each host was turned away, and no more');
      assert.ok(r.why.every((w) => /no longer has the piece/.test(w)), 'because: the hosts are back, and say they deleted it');
    }
  });
});

test('hosts that pass every check but refuse downloads: paid in full, and nothing can be restored or repaired', { timeout: 120_000, todo: 'FAILS: a check and a download are different requests, and only the check is paid for' }, async (t) => {
  const honest = await realHosts(3);
  const real = await realHosts(3);
  const fronts = await Promise.all(real.map((h) => startFront(h.url, (r) => (r.method === 'GET' && /^\/storage\/[0-9a-f]{64}$/.test(r.path) ? { status: 403, body: 'pay 10,000 sat to this address' } : undefined))));
  t.after(async () => {
    for (const f of fronts) await f.close();
    for (const h of [...honest, ...real]) await h.close();
  });
  const { payer } = await creator();
  const blobs = video(600_000);
  const agent = await backUp(blobs, [...honestOffers(honest), ...real.map((h, i) => offerFor(h, fronts[i]!.url, MINT, 10, 3600))], payer, { k: 4, n: 6 });
  let lost = 0;
  for (let i = 0; i < 3; i++) lost += await agent.check(true);
  const d = agent.descriptor;
  await expected(lost > 0 || (await restore(d).then(() => true, () => false)), 'a backup whose every check passes can be restored', async () => {
    assert.ok(agent.report.pieces.every((p) => p.periodsPaid === 3), 'because: the three hostage-takers are paid too');
    // The same hosts' answers to checks are enough to rebuild their pieces: a check is a download, 64 chunks at a time.
    const viaChecks: (Uint8Array | undefined)[] = [];
    for (const p of d.pieces.slice(0, d.k)) {
      const out = new Uint8Array(p.size);
      for (let at = 0; at < chunkCount(p.size); at += 64) {
        const indices = Array.from({ length: Math.min(64, chunkCount(p.size) - at) }, (_, i) => at + i);
        const { proofs } = (await (await fetch(`${p.hosts[0]}/storage/${p.sha256}/challenge`, { method: 'POST', body: JSON.stringify({ indices }) })).json()) as { proofs: ChunkProof[] };
        for (const pr of proofs) {
          assert.ok(verifyProof(p.root, p.size, pr));
          out.set(Buffer.from(pr.chunk, 'base64'), pr.index * CHUNK);
        }
      }
      viaChecks[p.index] = out;
    }
    assert.equal(unbundle(decode(viaChecks, d.k, d.n, d.size), d.blobs).size, blobs.length, 'control: the data is there; read through the check endpoint, the video comes back whole');
  });
});

test('three hosts each drop one 4 KiB chunk and keep their hashes: checks pass for years, and the video cannot be restored', { timeout: 240_000, todo: 'FAILS: restore() throws a piece away whole when its hash does not match' }, async (t) => {
  const honest = await realHosts(3);
  const real = await realHosts(3);
  const { payer } = await creator();
  const blobs = video(40_000_000);
  // Each answers from its real piece, but for one chunk (another one on each host) that it has "lost".
  const kept = new Map<string, { bytes: Uint8Array; leaves: Uint8Array[]; bad: number }>();
  const fronts = await Promise.all(
    real.map((h, i) =>
      startFront(h.url, async (r) => {
        const sha = /^\/storage\/([0-9a-f]{64})/.exec(r.path)?.[1];
        if (r.method === 'PUT' && sha) {
          const bytes = new Uint8Array(r.body);
          kept.set(sha, { bytes, leaves: leafHashes(bytes), bad: 700 * (i + 1) });
          kept.get(sha)!.bytes.fill(0, 700 * (i + 1) * CHUNK, (700 * (i + 1) + 1) * CHUNK);
          return undefined;
        }
        const x = sha && kept.get(sha);
        if (!x) return undefined;
        if (r.path.endsWith('/challenge')) return jsonReply({ proofs: (JSON.parse(r.body.toString()) as { indices: number[] }).indices.map((c) => ({ index: c, chunk: Buffer.from(chunkOf(x.bytes, c)).toString('base64'), path: pathFrom(x.leaves, c) })) });
        return r.method === 'GET' && r.path === `/storage/${sha}` ? { status: 200, body: x.bytes } : undefined;
      }),
    ),
  );
  t.after(async () => {
    for (const f of fronts) await f.close();
    for (const h of [...honest, ...real]) await h.close();
  });
  const agent = await backUp(blobs, [...honestOffers(honest), ...real.map((h, i) => offerFor(h, fronts[i]!.url, MINT, 10, 3600))], payer, { k: 4, n: 6 });
  const d = agent.descriptor;
  const chunks = chunkCount(d.shardSize);
  const lost = await agent.check(true);
  t.diagnostic(`16 samples miss one bad chunk of ${chunks} with probability ${((1 - 16 / chunks) * 100).toFixed(2)}% per check; this check found ${lost} of 3`);
  await expected(await restore(d).then(() => true, () => false), 'a backup that lost 12 KiB of 60 MB can be restored', async () => {
    assert.ok(lost < 3, 'because: a sample almost never meets the bad chunk');
    // 12 KiB of 60 MB is gone, no two chunks at the same position: decoded position by position, everything is there.
    const pieces = await Promise.all(d.pieces.map((p) => fetch(`${p.hosts[0]}/storage/${p.sha256}`).then(async (r) => new Uint8Array(await r.arrayBuffer()))));
    const goodChunk = (i: number, c: number) => {
      const p = d.pieces[i]!;
      const x = kept.get(p.sha256);
      return !(x && x.bad === c); // (a real restore checks each chunk's Merkle path instead; same outcome)
    };
    const data = new Uint8Array(d.shardSize * d.k);
    for (let c = 0; c < chunks; c++) {
      const at = pieces.map((b, i) => (goodChunk(i, c) ? new Uint8Array(chunkOf(b, c)) : undefined));
      const len = Math.min(CHUNK, d.shardSize - c * CHUNK);
      const part = decode(at, d.k, d.n, d.k * len);
      for (let j = 0; j < d.k; j++) data.set(part.subarray(j * len, (j + 1) * len), j * d.shardSize + c * CHUNK);
    }
    assert.equal(unbundle(data.subarray(0, d.size), d.blobs).size, blobs.length, 'control: decoded chunk by chunk, the video comes back whole');
    const bad = d.pieces.find((p) => kept.has(p.sha256))!;
    assert.equal(await fetchPiece(bad.hosts[0]!, bad.sha256), undefined, 'because: a piece with one bad chunk is thrown away whole');
  });
});

test('control: an honest host with one bad chunk on disk fails its next check, whichever chunks are asked for', { timeout: 60_000 }, async (t) => {
  // The host rebuilds its whole Merkle tree from the piece for every check, so one bad byte spoils every path it gives.
  const [h] = await realHosts(1);
  t.after(() => h!.close());
  const piece = new Uint8Array(randomBytes(4_000_000));
  const sha = sha256(piece);
  const put = (await (await fetch(`${h!.url}/storage/${sha}`, { method: 'PUT', body: piece })).json()) as { root: string; size: number };
  assert.equal(await challengeHost(h!.url, { sha256: sha, root: put.root, size: put.size }), 'ok');
  const f = await open(join(h!.piecesDir, sha), 'r+');
  await f.write(new Uint8Array(CHUNK), 0, CHUNK, 500 * CHUNK);
  await f.close();
  const { proofs } = (await (await fetch(`${h!.url}/storage/${sha}/challenge`, { method: 'POST', body: JSON.stringify({ indices: [3, 900] }) })).json()) as { proofs: ChunkProof[] };
  assert.deepEqual(proofs.map((p) => verifyProof(put.root, put.size, p)), [false, false], 'chunks 3 and 900 are intact, but their paths are not');
  assert.equal(await challengeHost(h!.url, { sha256: sha, root: put.root, size: put.size }), 'failed');
});

test('uploads are free for a period and more: junk fills a competitor and triples its price', { timeout: 60_000, todo: 'FAILS: unpaid bytes count as sold' }, async (t) => {
  const [h] = await realHosts(1, { price: 10, ceiling: 30, capacityBytes: 4_000_000 });
  t.after(() => h!.close());
  const price = async () => ((await (await fetch(`${h!.url}/storage/info`)).json()) as { pricePerGBMonth: number }).pricePerGBMonth;
  assert.equal(await price(), 10, 'control: an empty host asks its floor');
  const taken: number[] = [];
  for (let i = 0; i < 4; i++) {
    const junk = new Uint8Array(randomBytes(990_000));
    taken.push((await fetch(`${h!.url}/storage/${sha256(junk)}`, { method: 'PUT', body: junk })).status);
  }
  const full = await price();
  const piece = new Uint8Array(randomBytes(100_000));
  const answer = await fetch(`${h!.url}/storage/${sha256(piece)}`, { method: 'PUT', body: piece });
  t.diagnostic(`price after 4 MB of junk nobody paid for: ${full} sat per GB-month; a creator's piece is answered ${answer.status} ${await answer.text()}`);
  await expected(full < 20 && answer.status !== 507, 'space nobody has paid for neither moves the price nor turns a paying creator away', () => {
    assert.deepEqual(taken, [200, 200, 200, 200], 'because: all of it was taken');
    assert.equal(h!.storage!.stats.earned, 0, 'because: and nothing was paid');
  });
});
