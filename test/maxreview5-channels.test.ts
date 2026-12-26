/**
 * Review of 5944411 (MAXREVIEW3.md): the closings of channels as changed in dda19c5 (src/lib/channel-receiver.ts,
 * closeExpiring: the soonest first, some sooner where there are more than twenty, none while the mint limits us), and the
 * watchtower that keeps trying (src/tube/watchtower.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getEncodedToken } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { mayAskMint } from '../src/lib/mint-manners.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { Cleanup, MINT, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor, front, madeUp, nutshellLimit } from './maxreview3-lib.ts';

type Short = { minLifetime?: number; closeMarginSec?: number; checkMs?: number };
/** A key server on a folder of its own, that can be stopped as by a power cut and started again. */
async function server(clean: Cleanup, mintUrl: string, segments: number) {
  const out = await dirFor(clean);
  const v = makeVideo({ segments, bytes: 16 });
  await putVideo(out, v);
  const [key, log, stateFile] = [newSecpKey(), [] as string[], join(out, 'ks.db')];
  let ks: Awaited<ReturnType<typeof startKeyServer>> | undefined;
  return {
    log,
    stateFile,
    get ks() {
      return ks!;
    },
    start: async (o: Short) => void (ks = await startKeyServer({ outDir: out, mintUrl, stateFile, log: (m) => void log.push(m), locked: { privkey: key.sk }, channels: { privkey: key.sk, ...o } })),
    /** Nothing is closed, and nothing said to anyone. */
    cut: async () => {
      ks!.server.closeAllConnections();
      await new Promise((r) => ks!.server.close(r));
    },
    keyUrl: (i: number) => `${ks!.url}/content/${v.manifest.contentId}/key/${i}`,
  };
}
const viewer = async (mintUrl: string, sat: number) => {
  const w = await ViewerWallet.open(mintUrl);
  await w.topUp(sat);
  return { w, payer: await ChannelPayer.load(w) };
};
/** The test's clock goes on by 30 s at a time; after each, real time for what that set off. */
const pass = async (t: TestContext, mint: { open: number }, seconds: number, each: (s: number) => Promise<void> = async () => {}) => {
  for (let s = 0; s < seconds; s += 30) {
    await each(s);
    t.mock.timers.tick(30_000);
    for (let idle = 0; idle < 3; ) (await sleep(8), (idle = mint.open ? 0 : idle + 1));
  }
};

describe('a key server that was away while 21 channels ran out, whose viewers took their money back', { skip: noMint, timeout: 150_000 }, () => {
  for (const [title, many] of [['closes the channels that came after (control: only one was taken back)', 1], ['closes the channels that came after', 21]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const s = await server(clean, mint.url, 8);
      // (A few at a time: the test mint's SQLite answers "database is locked" to many at once.)
      const old: Awaited<ReturnType<typeof viewer>>[] = [];
      while (old.length < many) old.push(...(await Promise.all(Array.from({ length: Math.min(4, many - old.length) }, () => viewer(mint.url, 12)))));
      const late = await Promise.all([0, 1, 2].map(() => viewer(mint.url, 30)));
      await s.start({ minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000 }); // (channels of 12 s, not to wait for an hour)
      clean.add(() => s.ks.close());
      const paid = await Promise.all(old.map(async ({ payer }) => (await payer.buy(s.ks.url, s.keyUrl(0), 1, { capacity: 4, lifetime: 12, margin: 1 })).res.status));
      assert.ok(paid.every((x) => x === 200), 'control: each bought a key');
      await s.cut();
      while (Date.now() < Math.max(...old.map(({ payer }) => payer.list()[0]!.expiry)) * 1000 + 1500) await sleep(100);
      const back = await Promise.all(old.map(async ({ w, payer }) => [w.balance, (await payer.settle(), w.balance)] as const));
      assert.ok(back.every(([a, b]) => b > a), 'control: each has its money back');
      nutshellLimit(mint);
      t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
      await s.start({}); // the power is back; its usual settings
      for (const { payer } of late) for (let i = 1; i < 4; i++) assert.equal((await payer.buy(s.ks.url, s.keyUrl(i), 1, { capacity: 4, lifetime: 3600 })).res.status, 200);
      const [closed, end] = [s.ks.stats.channelsClosed, Math.min(...late.map(({ payer }) => payer.list()[0]!.expiry))];
      await pass(t, mint, end - Date.now() / 1000 - 20);
      const n = s.ks.stats.channelsClosed - closed;
      const got = mint.turnedAway;
      t.diagnostic(`${many} channels taken back; then three viewers bought three keys each through channels of an hour; closed 20 s before their end: ${n} of 3; swaps turned away by the mint: ${got} of ${mint.swaps}; the last in the log: ${s.log.filter((m) => /closing/.test(m)).at(-1)}`);
      assert.equal(n, 3, 'those that were taken back are never given up, and come first in each round: they use up the mint’s twenty, the round ends there, and no channel is ever closed again');
    });
});

describe('a key server with many viewers at once', { skip: noMint, timeout: 150_000 }, () => {
  /** A film of 20 keys, one every 30 s, through a channel of an hour. How many channels did it take, and what in all? */
  async function film(t: TestContext, others: number) {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean); // (without any limit)
    const s = await server(clean, mint.url, 21);
    await s.start({ checkMs: 3_600_000 });
    clean.add(() => s.ks.close());
    const { payer } = await viewer(mint.url, 12);
    assert.equal((await payer.buy(s.ks.url, s.keyUrl(20), 1, { capacity: 4, lifetime: 3600 })).res.status, 200);
    await s.cut();
    // The other viewers: copies of that channel, each with an end of its own in the hour to come (in place of as many
    // real ones, which would take the test mint minutes).
    const copy = join(await dirFor(clean), 'copy.db');
    const db = new StateDb(copy);
    clean.add(async () => db.close());
    const from = new StateDb(s.stateFile);
    const [[id, row]] = from.table<{ record: { channel_id: string; params: { expiry_timestamp: number } } }>('spilman-channels').all() as [[string, { record: { channel_id: string; params: { expiry_timestamp: number } } }]];
    from.table('spilman-channels').delete(id);
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < others; i++) {
      const cid = createHash('sha256').update(`${id}${i}`).digest('hex');
      const expiry = now + 330 + Math.floor((i * 3270) / others);
      from.table('spilman-channels').put(cid, { ...row, record: { ...row.record, channel_id: cid, params: { ...row.record.params, expiry_timestamp: expiry } } }, expiry + 86_400);
    }
    from.close();
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    await s.start({});
    const me = await viewer(mint.url, 200);
    const before = me.w.balance;
    let opened = 0;
    let refused = 0;
    await pass(t, mint, 600, async (at) => {
      const r = await me.payer.buy(s.ks.url, s.keyUrl(at / 30), 1, { capacity: 21, lifetime: 3600 });
      if (r.opened) opened++;
      if (r.res.status !== 200) refused++;
    });
    return { opened, refused, before, after: me.w.balance, closed: s.log.filter((m) => /clos/.test(m) && !/error/.test(m)).length };
  }
  for (const [title, others] of [['a film takes one channel (control: 100 others watch)', 100], ['a film takes one channel (650 others watch)', 650]] as [string, number][])
    it(title, async (t) => {
      const r = await film(t, others);
      t.diagnostic(`${others} other channels, their ends spread over the hour; a film of 20 keys, one every 30 s, each paid for through a channel of an hour: ${r.opened} channels opened; ${r.refused} answers other than 200`);
      assert.equal(r.opened, 1, 'with more than ten new channels a minute each is “due” as soon as it has been paid on once, an hour before its end, at a mint without any limit too: two swaps and their fees for every key');
    });
});

describe('a watchtower that a stranger gave a close which the mint never decides on', { skip: noMint, timeout: 60_000 }, () => {
  it('still takes channels to watch', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    const log: string[] = [];
    const tower = await startWatchtower({ name: 'T', dir: join(await dirFor(clean), 'tower'), mintUrl: MINT, fee: 2, checkMs: 200, log: (m) => void log.push(m) });
    clean.add(() => tower.close());
    const { w } = await viewer(MINT, 40);
    const upload = async (closeBy: number, swap: { inputs: unknown[]; outputs: unknown[] }) => {
      const [sk, id] = [newSecpKey().sk, createHash('sha256').update(String(Math.random())).digest('hex')];
      const token = (await w.pay(2)).token;
      const r = await fetch(`${tower.url}/tower/${towerAccount(sk)}/${id}`, { method: 'POST', headers: { 'X-Cashu': token, 'Content-Type': 'application/json' }, body: JSON.stringify(signTowerUpload(sk, id, { balance: 1, closeBy, swap })) });
      return `${r.status} ${(await r.text()).slice(0, 90)}`;
    };
    const now = () => Math.floor(Date.now() / 1000);
    const later = () => now() + 30 * 86_400; // (none of the honest ones comes due in this test)
    const some = { inputs: [{ id: '00', amount: 1, secret: 'x', C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] };
    assert.match(await upload(later(), some), /^200/, 'control: it takes a channel to watch');
    // The stranger pays the fee for a "close" with nothing in it, due now.
    assert.match(await upload(now(), { inputs: [], outputs: [] }), /^400/, 'one that is none is not taken');
    // Nor may one that looks like a close, and that this mint answers with a fault of its own, keep the others out.
    assert.match(await upload(now(), some), /^200/, 'control: and this one');
    await sleep(1000);
    const said = [await upload(later(), some)];
    for (const hours of [1, 24, 144]) {
      Date.now = () => real() + hours * 3_600_000;
      await sleep(1000);
      said.push(`after ${hours} h: ${await upload(later(), some)}`);
    }
    t.diagnostic(`after a stranger’s empty close: ${said.join('; ')}; the tower: ${log.filter((m) => /mint/.test(m)).at(-1)}`);
    assert.ok(said.every((x) => /^(after \d+ h: )?200/.test(x)), 'Nutshell answers it with code 0, which is taken for a fault of the mint’s: it is due for a week, and so long no one else’s channel is taken (fee 2 sat)');
  });
});

describe('a key server with channels, while a stranger goes on asking with made-up money', { skip: noMint, timeout: 150_000 }, () => {
  it('closes them before they expire', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // Ten of them at ten mints that limit, alike but for the second in which their timers go off.
    const mints = await Promise.all(Array.from({ length: 10 }, () => front(clean)));
    const servers = await Promise.all(mints.map((m) => server(clean, m.url, 8)));
    const viewers = await Promise.all(mints.map((m) => viewer(m.url, 30)));
    const later = globalThis.setTimeout; // the real one
    /** Real time for what is under way (some of it waits for a few milliseconds of the test’s clock). */
    const settle = async (busy: () => boolean) => {
      for (let idle = 0; idle < 3; ) (t.mock.timers.tick(2), await new Promise((r) => (busy() ? later(r, 1) : setImmediate(r))), (idle = busy() ? 0 : idle + 1));
    };
    const open = () => mints.some((m) => m.open);
    const during = async <T>(p: Promise<T>): Promise<T> => {
      let going = true;
      void p.finally(() => (going = false)).catch(() => undefined);
      await settle(() => going || open());
      return p;
    };
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });
    for (const s of servers) {
      await during(s.start({}));
      clean.add(() => during(s.ks.close()));
      t.mock.timers.tick(3_000);
    }
    for (const [k, s] of servers.entries()) for (let i = 0; i < 3; i++) assert.equal((await during(viewers[k]!.payer.buy(s.ks.url, s.keyUrl(i), 1, { capacity: 4, lifetime: 3600 }))).res.status, 200);
    const end = Math.min(...viewers.map(({ payer }) => payer.list()[0]!.expiry)) * 1000;
    mints.forEach(nutshellLimit);
    while (end - Date.now() > 420_000) (t.mock.timers.tick(30_000), await settle(open));
    const id = viewers[0]!.w.wallet.getKeyset().id;
    let junk = 0;
    // Whenever one may buy with a token again (the answer says when), the stranger sends 21.
    for (; end - Date.now() > 20_000; t.mock.timers.tick(1000), await settle(open)) {
      const free = servers.filter((_, k) => {
        try {
          return mayAskMint(mints[k]!.url, true), true;
        } catch {
          return false;
        }
      });
      junk += free.length * 21;
      const sent = free.flatMap((s) => Array.from({ length: 21 }, () => fetch(s.keyUrl(7), { headers: { 'X-Cashu': getEncodedToken({ mint: mints[servers.indexOf(s)]!.url, unit: 'sat', proofs: [madeUp(id)] }) } }).then((r) => r.arrayBuffer(), () => undefined)));
      if (sent.length) await during(Promise.all(sent));
    }
    const closed = servers.map((s) => s.ks.stats.channelsClosed);
    t.diagnostic(`about ${junk / 10} made-up tokens to each in the last seven minutes; closed 20 s before the end, of one channel each: ${closed.join(', ')}; swaps turned away: ${mints.map((m) => m.turnedAway).join(', ')}`);
    assert.ok(closed.every((n) => n === 1), 'the closings wait for their timer (30 s), and only the first 3 s after a rest are free of strangers: who asks again after each rest leaves them no moment');
  });
});
