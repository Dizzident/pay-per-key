/**
 * The owner's decisions on the channel items left open by the audit of
 * 2026-12-22 (docs/AUDIT-2026-12-22.md, S2, S4, S5, S6) and by
 * docs/CHANNELS.md ("Amounts and denominations" (a), open), as built:
 *
 * - S2: a channel's referral (the site's commission on what a close keeps
 *   beyond the keys sold) holds only while every paid key on the channel
 *   allows it, at the lowest percent seen;
 * - S6: `closeIdle` (raising cash for a site's payout) closes only full
 *   channels, and only a payer's own close (its give-away) earns the site
 *   commission on what is kept beyond the keys sold;
 * - S5: a finished viewing's close goes as a give-away does: two keepalive
 *   copies, two encapsulations, the same answer for both;
 * - S4: a viewing counts as busy for the opt-in check from its first key
 *   until 10 minutes after its last payment or settle, playing or paused,
 *   and the check asks again right before it runs, after anything queued;
 * - amounts (a): the key server sweeps its part of a closed channel later,
 *   at an independent random moment, never with another channel's.
 *
 * Each test failed on main (726c10f) before its change: see the commits.
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Wallet } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { pubkeyOf, sign } from '../src/tube/nostr.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, fetchGatewayPins, installOhttp } from '../src/lib/ohttp.ts';
import { memoryStore } from './linkability-model.ts';
import { checkLaterOff, scheduleChecks, sharedChecks } from '../src/web/give-away.ts';
import type { LastActivity, ViewingActivity as Activity } from '../src/web/viewing-activity.ts';

/** The S4 module, loaded when a test needs it (on main it did not exist: only those tests fail there). */
const activityModule = () => import('../src/web/viewing-activity.ts');
/** A store for the time of the last payment or settle, as one localStorage entry shared by tabs. */
const memoryLast = (): LastActivity & { ms: number } => {
  const m = { ms: 0, read: () => m.ms, write: (ms: number) => void (m.ms = ms) };
  return m;
};
const MIN = 60_000;

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

describe('S4: when a viewing counts as busy for the opt-in check', () => {
  it('from its start until 10 minutes after it settles, playing or paused; a viewing in another tab counts too', async () => {
    const { ViewingActivity, QUIET_MS } = await activityModule();
    assert.equal(QUIET_MS, 10 * MIN);
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const last = memoryLast();
      const tabA = new ViewingActivity(last);
      const tabB = new ViewingActivity(last); // another tab: the same localStorage entry, the same Web Locks
      assert.equal(await tabA.busy(), false, 'nothing yet');
      tabA.active('v1'); // its first key
      mock.timers.tick(3 * 3600_000); // paused for three hours: no payment
      assert.equal(await tabA.busy(), true, 'paused, still in progress');
      assert.equal(await tabB.busy(), true, 'seen from another tab (its Web Lock)');
      await tabA.ended('v1');
      mock.timers.tick(9 * MIN);
      assert.equal(await tabB.busy(), true, '9 minutes after the settle');
      mock.timers.tick(MIN + 1);
      assert.equal(await tabB.busy(), false, '10 minutes after');
      tabA.active('v1'); // a late event of a viewing that has ended
      assert.equal(await tabB.busy(), true, 'a payment is a payment: 10 minutes more');
      mock.timers.tick(QUIET_MS + 1);
      assert.equal(await tabB.busy(), false, 'but it does not take the ended viewing’s lock again');
      // A payment in tab B, then its page goes before it settles (the browser drops its lock): 10 minutes after the payment.
      tabB.active('v2');
      mock.timers.tick(QUIET_MS + 1);
      assert.equal(await tabA.busy(), true, 'in progress in tab B');
      await tabB.ended('v2');
      mock.timers.tick(QUIET_MS + 1);
      assert.equal(await tabA.busy(), false);
      tabA.settledOutside(); // "Close all", or the settle of channels left from an earlier visit
      assert.equal(await tabA.busy(), true);
    } finally {
      mock.timers.reset();
    }
  });

  it('with Check later off (the default), the time of a payment is not written to the device; this tab still knows it, should the check be turned on (review item 17)', async () => {
    const { ViewingActivity } = await activityModule();
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const last = memoryLast();
      let on = false;
      const tab = new ViewingActivity(last, { enabled: () => on });
      tab.active('v');
      await tab.ended('v');
      tab.settledOutside();
      assert.equal(last.ms, 0, 'nothing written while off');
      on = true;
      assert.equal(await tab.busy(), true, 'turned on a moment later: this tab still counts its viewing');
      tab.active('w');
      assert.ok(last.ms > 0, 'on: written, for the other tabs');
      on = false;
      await tab.ended('w');
      assert.equal(last.ms, 0, 'turned off: what was written is taken off');
    } finally {
      mock.timers.reset();
    }
  });

  it('the scheduler hands its busy to the check, which asks again in the payer’s queue: a viewing busy by then is not checked next to', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      let busy = false;
      const checks: string[] = [];
      let tries = 0;
      const given = new Set(['A']);
      const payer = {
        givenDue: () => [...given],
        // As ChannelPayer.checkGiven: it waits for what its queue holds first; here a viewing's settle, which makes
        // the viewing busy (it paid and settled a moment ago) by the time the check's turn comes.
        checkGiven: async (id: string, opts?: { busy?: () => boolean | Promise<boolean> }) => {
          tries++;
          busy = true;
          await Promise.resolve();
          if (opts?.busy && (await opts.busy())) return { returned: 0, done: false };
          checks.push(id);
          given.delete(id);
          return { returned: 0, done: true };
        },
      } as unknown as ChannelPayer;
      const stop = scheduleChecks(() => [payer], { busy: () => busy, shared: sharedChecks('ppk-check-later-s4') });
      for (let m = 0; m < 6 * 360 && !tries; m++) {
        mock.timers.tick(10_000);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      for (let i = 0; i < 20; i++) await Promise.resolve();
      stop();
      assert.ok(tries > 0, 'the scheduler came to a check');
      assert.deepEqual(checks, [], 'not checked: the viewing was busy when the check’s turn came');
    } finally {
      mock.timers.reset();
    }
  });
});

describe('channel decisions (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  const servers: Awaited<ReturnType<typeof startKeyServer>>[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-channel-decisions-'));
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
  });
  after(async () => {
    for (const s of servers) await s.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  type Ks = Awaited<ReturnType<typeof startKeyServer>>;
  /** A key server, commission visible at once (epochs off); `ohttp`: with its OHTTP gateway. */
  async function keyServer(channels: Record<string, unknown> = {}, o: { ohttp?: boolean } = {}): Promise<Ks> {
    const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: !!o.ohttp, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, ...channels } });
    servers.push(ks);
    return ks;
  }
  /** A 4-segment video at 1 sat on `ks`, with these commission terms (none: no commission). */
  async function video(ks: Ks, commission?: { max: number; sites?: string[] }): Promise<PackageResult> {
    const v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'decisions' });
    if (commission) await writeFile(join(root, 'private', v.contentId, 'terms.json'), JSON.stringify({ commission }));
    return v;
  }
  const owed = (ks: Ks, site: string) => fetch(`${ks.url}/referrals/${site}`).then(async (r) => ((await r.json()) as { owedMsat: number }).owedMsat);
  const payerWith = async (sats: number, opts: ChannelPayerOptions = {}) => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(sats);
    return ChannelPayer.load(wallet, memoryStore(), opts);
  };

  // ---------------------------------------------------------------- S2

  describe('S2: the channel referral holds only while every paid key allows it, at the lowest percent seen', () => {
    /**
     * One 4-sat channel (scope 'v'): one paid key per step, each of `step.v`
     * with these referral headers; then the payer gives the rest away
     * (closed at 4, 2 keys sold: 2 sat beyond them). Returns what the site
     * was credited for that surplus (msat).
     */
    async function surplusCredit(ks: Ks, site: string, steps: { v: PackageResult; index: number; headers: Record<string, string> }[]) {
      const payer = await payerWith(20);
      const want = { capacity: 4, lifetime: 3600, scope: 'v' };
      for (const s of steps) {
        const url = `${ks.url}/content/${s.v.contentId}/key/${s.index}`;
        const p = await payer.pay(ks.url, 1, want, new URL(url).pathname);
        const res = await fetch(url, { headers: { 'X-PPK-Channel': p.header, ...s.headers } });
        assert.equal(res.status, 200, `key ${s.index} of ${s.v.contentId.slice(0, 8)} sold`);
      }
      const id = payer.list()[0]!.channelId;
      const before = await owed(ks, site);
      const [url, init] = payer.giveAwayRequest(id);
      const reply = (await (await fetch(url, init)).json()) as { balance: number };
      assert.equal(reply.balance, 4, 'precondition: given away, closed at the whole capacity');
      return (await owed(ks, site)) - before;
    }
    const via = (site: string, percent: number) => ({ 'X-PPK-Referrer': site, 'X-PPK-Commission': String(percent) });

    let ks: Ks;
    let open: PackageResult; // any site, up to 10%
    let low: PackageResult; // any site, up to 5%
    let other: PackageResult; // only another site
    let none: PackageResult; // no commission at all
    let site: string;
    before(async () => {
      ks = await keyServer();
      site = pubkeyOf(newSk());
      open = await video(ks, { max: 10 });
      low = await video(ks, { max: 5 });
      other = await video(ks, { max: 10, sites: [pubkeyOf(newSk())] });
      none = await video(ks);
    });

    it('control: every key through the site at 10%: 10% of the 2 sat kept beyond the keys sold', async () => {
      assert.equal(await surplusCredit(ks, site, [{ v: open, index: 0, headers: via(site, 10) }, { v: open, index: 1, headers: via(site, 10) }]), 200);
    });

    it("a key of a video whose terms exclude the site: no commission on the rest (it was credited the first key's 10% of it)", async () => {
      assert.equal(await surplusCredit(ks, site, [{ v: open, index: 0, headers: via(site, 10) }, { v: other, index: 0, headers: via(site, 10) }]), 0);
    });

    it('a key of a video with no commission terms: none on the rest', async () => {
      assert.equal(await surplusCredit(ks, site, [{ v: open, index: 0, headers: via(site, 10) }, { v: none, index: 0, headers: via(site, 10) }]), 0);
    });

    it('a key naming another site: none on the rest, for either site', async () => {
      const second = pubkeyOf(newSk());
      const before = await owed(ks, second);
      assert.equal(await surplusCredit(ks, site, [{ v: open, index: 0, headers: via(site, 10) }, { v: open, index: 1, headers: via(second, 10) }]), 0);
      assert.equal((await owed(ks, second)) - before, 100, 'the second site: its key’s 10%, nothing of the rest');
    });

    it('a first key with no site, then one through the site: none on the rest (not every key allowed it)', async () => {
      assert.equal(await surplusCredit(ks, site, [{ v: open, index: 0, headers: {} }, { v: open, index: 1, headers: via(site, 10) }]), 0);
    });

    it('the lowest percent seen: 10%, then a key capped at 5%: 5% of the rest', async () => {
      assert.equal(await surplusCredit(ks, site, [{ v: open, index: 0, headers: via(site, 10) }, { v: low, index: 0, headers: via(site, 10) }]), 100);
    });
  });

  it("S2: the channel's referral record lives as long as the channel (not 7 days from its first key, which a channel set up with the payer's clock a little ahead outlives)", async () => {
    const file = join(root, 's2-ttl.db');
    const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: file, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    servers.push(ks);
    const v = await video(ks, { max: 10 });
    const payer = await payerWith(20);
    const url = `${ks.url}/content/${v.contentId}/key/0`;
    // The payer's clock 280 s ahead (the receiver takes up to 300 s of skew): a 7-day channel, set up "now".
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 280_000 });
    let p: Awaited<ReturnType<ChannelPayer['pay']>>;
    try {
      p = await payer.pay(ks.url, 1, { capacity: 4, lifetime: 7 * 86_400, scope: 'v' }, new URL(url).pathname);
    } finally {
      mock.timers.reset();
    }
    const site = pubkeyOf(newSk());
    assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } })).status, 200);
    await ks.flush();
    const { expiry } = (await (await fetch(`${ks.url}/channel/${p.channelId}`)).json()) as { expiry: number };
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT expires FROM state WHERE ns = 'channel-referral' AND k = ?").get(p.channelId) as { expires: number } | undefined;
      assert.ok(row, 'precondition: the referral was recorded');
      assert.ok(row.expires >= expiry, `the record is pruned ${expiry - row.expires} s before the channel expires: a close then (the key server's own, or one the payer asked for whose first try failed) credits the site nothing`);
    } finally {
      db.close();
    }
  });

  // ---------------------------------------------------------------- S6

  describe("S6: closeIdle closes only full channels; only the payer's own close earns commission on what it keeps", () => {
    /** A signed claim of `siteSk`'s commission (NIP-98 style), paid to a fresh key. */
    const claim = async (ks: Ks, siteSk: string) => {
      const url = `${ks.url}/referrals/claim`;
      const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk]] }, siteSk);
      return (await (await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } })).json()) as { paid: number; owedMsat: number };
    };
    const status = (ks: Ks, id: string) => fetch(`${ks.url}/channel/${id}`).then((r) => r.json() as Promise<{ balance: number; consumed: number; closed: unknown }>);
    /** Buy `keys` keys of `v` (10 sat each) on one 40-sat channel through `site` at 10%, signing `ahead` sat at a time. */
    async function buy(ks: Ks, v: PackageResult, site: string, keys: number, ahead: number) {
      const payer = await payerWith(120);
      const want = { capacity: 40, lifetime: 3600, ahead, scope: 'v' };
      for (let i = 0; i < keys; i++) {
        const url = `${ks.url}/content/${v.contentId}/key/${i}`;
        const p = await payer.pay(ks.url, 10, want, new URL(url).pathname);
        assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } })).status, 200);
      }
      return { payer, id: payer.list()[0]!.channelId };
    }
    const video10 = async (ks: Ks) => {
      const v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 10, title: 'decisions-s6' });
      await writeFile(join(root, 'private', v.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
      return v;
    };

    it('a claim does not close an idle channel holding credit signed ahead: the viewer settles it later at what it used, and gets the rest back', async () => {
      // Channels idle for 0 s may be closed to raise cash (closeIdle); the purse is empty.
      const ks = await keyServer({ idleSec: 0 });
      const v = await video10(ks);
      const siteSk = newSk();
      const site = pubkeyOf(siteSk);
      // The viewer prepays the whole channel (opt-in "signing ahead"): 40 sat signed, 1 key (10 sat) bought.
      const { payer, id } = await buy(ks, v, site, 1, 40);
      assert.equal(await owed(ks, site), 1000, '10% of the key sold');
      const r = await claim(ks, siteSk);
      const st = await status(ks, id);
      assert.deepEqual({ paid: r.paid ?? 0, closed: st.closed !== null, owedMsat: await owed(ks, site) }, { paid: 0, closed: false, owedMsat: 1000 }, 'not closed to raise cash: the commission waits (on main: closed at the 40 signed, 3000 msat more for the site)');
      const back = payer.wallet.balance;
      const settled = await payer.settle();
      assert.equal(settled.closed, 1);
      assert.ok(payer.wallet.balance - back >= 25, `the 30 sat signed ahead and not used came back, less fees (+${payer.wallet.balance - back})`);
      assert.equal(await owed(ks, site), 1000, 'nothing kept beyond the key, nothing more for the site');
    });

    it('control: a claim closes an idle full channel (every key of it sold) to raise cash, and pays out', async () => {
      const ks = await keyServer({ idleSec: 0 });
      const v = await video10(ks);
      const siteSk = newSk();
      const site = pubkeyOf(siteSk);
      const { id } = await buy(ks, v, site, 4, 10);
      assert.equal(await owed(ks, site), 4000);
      const r = await claim(ks, siteSk);
      assert.equal(r.paid, 4, 'paid from the 40 sat the full channel closed at');
      assert.notEqual((await status(ks, id)).closed, null, 'closed');
    });

    it("a close the key server chose (here at the expiry margin) keeps credit signed ahead, but earns the site nothing on it; the payer's give-away still does", async () => {
      // Every channel is within the close margin: closeExpiringChannels closes it, as it would before expiry.
      const ks = await keyServer({ closeMarginSec: 7200 });
      const v = await video10(ks);
      const site = pubkeyOf(newSk());
      const { id } = await buy(ks, v, site, 1, 40);
      assert.equal(await owed(ks, site), 1000);
      await ks.closeExpiringChannels();
      const st = await status(ks, id);
      assert.ok(st.closed !== null && st.balance === 40, 'precondition: closed by the key server at the 40 signed');
      assert.equal(await owed(ks, site), 1000, 'no commission on the 30 sat kept beyond the key sold (on main: 3000 msat more)');
      // The payer's give-away of the same kind of channel: the site's share of what it gives.
      const g = await buy(ks, v, site, 1, 10);
      const before = await owed(ks, site);
      const [url, init] = g.payer.giveAwayRequest(g.id);
      assert.equal(((await (await fetch(url, init)).json()) as { balance: number }).balance, 40);
      assert.equal((await owed(ks, site)) - before, 3000, '10% of the 30 sat given beyond the key sold');
    });
  });

  // ---------------------------------------------------------------- S5

  describe("S5: a finished viewing's close goes as a give-away does", () => {
    /** A payer with one 16-sat channel (scope 'v') on `ks`, 2 keys of `v` bought on it (through the page's fetch). */
    async function twoKeys(ks: Ks, v: PackageResult) {
      const payer = await payerWith(40, { changeDelaySec: [0, 0] }); // (its change back at once: this is about the close)
      for (let i = 0; i < 2; i++) {
        const url = `${ks.url}/content/${v.contentId}/key/${i}`;
        const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
        assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      }
      return { payer, id: payer.list()[0]!.channelId };
    }

    it('through the OHTTP relay: two POSTs, each its own encapsulation, with keepalive, no credentials and no referrer, the size of a give-away’s', async () => {
      const ks = await keyServer({}, { ohttp: true });
      const v = await video(ks);
      const relay = await startOhttpRelay({});
      const sent: { url: string; init?: RequestInit }[] = [];
      const native = globalThis.fetch;
      const spy: typeof fetch = (input, init) => (sent.push({ url: input instanceof Request ? input.url : String(input), init }), native(input, init));
      const gateway = `${ks.url}${GATEWAY_PATH}`;
      const inst = installOhttp({ relay: relay.url, keys: { [gateway]: await fetchGatewayPins(gateway) }, check: 'off', mode: 'require', direct: [MINT], fetch: spy });
      try {
        const { payer, id } = await twoKeys(ks, v);
        // What a give-away of this channel would send, for comparison (prepared, never sent).
        const giveAway = await inst.prepare(...payer.giveAwayRequest(id));
        const closes = ks.stats.channelsClosed;
        const before = payer.wallet.balance;
        sent.length = 0;
        const r = await payer.settle(undefined, { scope: 'v' });
        const posts = sent.filter((s) => s.url.startsWith(`${relay.url}/relay?`));
        assert.equal(posts.length, 2, `the close went ${posts.length} time(s) through the relay (a give-away goes twice)`);
        for (const p of posts) {
          assert.equal(p.init?.keepalive, true, 'keepalive: it reaches the key server if the page goes now');
          assert.equal(p.init?.credentials, 'omit');
          assert.equal(p.init?.referrerPolicy, 'no-referrer');
        }
        const bodies = posts.map((p) => Buffer.from(p.init!.body as ArrayBuffer));
        assert.ok(!bodies[0]!.equals(bodies[1]!), 'two encapsulations (no gateway takes the second for a replay)');
        assert.deepEqual(bodies.map((b) => b.length), [giveAway!.size, giveAway!.size], 'the same size as a give-away’s copies');
        // The settle still uses the answer: the change is swept back, and the key server closed once.
        assert.equal(r.closed, 1);
        assert.ok(payer.wallet.balance - before >= 12, `the change (14 sat, less fees) came back: +${payer.wallet.balance - before}`);
        await new Promise((res) => setTimeout(res, 300)); // the second copy, too
        assert.equal(ks.stats.channelsClosed - closes, 1, 'one close');
        assert.equal(payer.list().length, 0, 'the channel is forgotten');
      } finally {
        inst.uninstall();
        await relay.close();
      }
    });

    it('both copies get the same answer (the second finds the channel closing or closed), with an offer to settle below the signed balance too', async () => {
      const ks = await keyServer();
      const v = await video(ks);
      for (const ahead of [1, 8]) {
        const payer = await payerWith(40, { changeDelaySec: [0, 0] });
        const url = `${ks.url}/content/${v.contentId}/key/0`;
        const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v', ahead }, new URL(url).pathname);
        assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
        const answers: string[] = [];
        const bodies: string[] = [];
        const native = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const u = input instanceof Request ? input.url : String(input);
          const res = await native(input, init);
          if (u.startsWith(ks.url) && u.endsWith('/close')) {
            bodies.push(String(init?.body));
            answers.push(await res.clone().text());
          }
          return res;
        }) as typeof fetch;
        let r;
        const before = payer.wallet.balance;
        try {
          r = await payer.settle(undefined, { scope: 'v' });
          await new Promise((res) => setTimeout(res, 300));
        } finally {
          globalThis.fetch = native;
        }
        assert.equal(answers.length, 2, `ahead ${ahead}: two copies`);
        assert.equal(bodies[0], bodies[1], `ahead ${ahead}: the same request`);
        assert.equal(answers[0], answers[1], `ahead ${ahead}: the same answer`);
        assert.equal((JSON.parse(answers[0]!) as { balance: number }).balance, 1, `ahead ${ahead}: closed at the 1 sat used`);
        assert.equal(r.closed, 1);
        assert.ok(payer.wallet.balance - before >= 12, `ahead ${ahead}: the change came back (+${payer.wallet.balance - before})`);
      }
    });
  });

  // ---------------------------------------------------------------- S4, with a real payer

  it("S4: a check queued behind a viewing's settle (the payer's queue) does not run right after it; once quiet, it does", async () => {
    const { ViewingActivity } = await activityModule();
    const ks = await keyServer();
    const v = await video(ks);
    const payer = await payerWith(80);
    const buy = async (scope: string) => {
      const url = `${ks.url}/content/${v.contentId}/key/0`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      return p.channelId;
    };
    // Viewing A was cut short and given away, kept for the opt-in check.
    const a = await buy('A');
    const [url, init] = payer.giveAwayRequest(a);
    payer.giveUp(a, true);
    await fetch(url, init);
    assert.equal(payer.list().find((c) => c.channelId === a)?.state, 'given');
    // Viewing B is watched now, and ends: its settle goes on the payer's queue, and the check right after it.
    const last = memoryLast();
    const activity: Activity = new ViewingActivity(last);
    activity.active('B');
    await buy('B');
    // What the check of A sends the mint goes through settleNow({ only: A }) (NUT-07 on its funding, NUT-09 on its
    // outputs); B's settle sends its own (its close, sweep and restore), so count the former at its source.
    const checksOfA: number[] = [];
    const mintCalls: string[] = [];
    const inner = payer as unknown as { settleNow: (w: unknown, o?: { only?: string }) => Promise<unknown> };
    const settleNow = inner.settleNow.bind(payer);
    inner.settleNow = (w, o) => (o?.only === a && checksOfA.push(mintCalls.length), settleNow(w, o));
    const native = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = input instanceof Request ? input.url : String(input);
      if (u.startsWith(MINT)) mintCalls.push(u.slice(MINT.length));
      return native(input, init);
    }) as typeof fetch;
    try {
      const settled = payer.settle(undefined, { scope: 'B' }).finally(() => activity.ended('B'));
      const r = await payer.checkGiven(a, { busy: () => activity.busy() });
      const s = await settled;
      assert.equal(s.closed, 1, "viewing B's channel closed first (it was ahead in the queue)");
      assert.deepEqual({ done: r.done, checksOfA: checksOfA.length }, { done: false, checksOfA: 0 }, 'not checked next to viewing B: the mint was asked nothing about A');
      assert.equal(payer.list().find((c) => c.channelId === a)?.state, 'given', 'still kept for its check');
      // Ten minutes after B settled, the check runs: it asks the mint, the give-away arrived, nothing to bring back.
      // (Asked as at that moment: the tab also remembers the time itself, not only in `last`.)
      const before = mintCalls.length;
      const later = await payer.checkGiven(a, { busy: () => activity.busy(Date.now() + 10 * MIN + 1) });
      assert.deepEqual(later, { returned: 0, done: true });
      assert.equal(checksOfA.length, 1, 'checked once');
      assert.ok(mintCalls.length > before, 'the check asked the mint');
    } finally {
      globalThis.fetch = native;
      inner.settleNow = settleNow;
    }
    assert.equal(payer.list().find((c) => c.channelId === a), undefined, 'checked and forgotten');
  });

  // ---------------------------------------------------------------- amounts (a): sweeping later

  describe('amounts (a): the key server sweeps its part of each close later, alone', () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const until = async (cond: () => boolean, ms: number, what: string) => {
      for (const end = Date.now() + ms; !cond(); await sleep(50)) assert.ok(Date.now() < end, what);
    };

    it('a key server (by default): a close is not followed by its sweep; its part waits, kept, 10 minutes to 12 hours', async () => {
      const ks = await keyServer();
      const v = await video(ks);
      const payer = await payerWith(40);
      for (let i = 0; i < 3; i++) {
        const url = `${ks.url}/content/${v.contentId}/key/${i}`;
        const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
        assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      }
      const purse = ks.purse();
      const swaps = ks.stats.mintRedemptions;
      const t0 = Date.now();
      assert.equal((await payer.settle(undefined, { scope: 'v' })).closed, 1, 'the viewer settled (its change swept back)');
      await sleep(1000);
      assert.deepEqual({ purse: ks.purse() - purse, swaps: ks.stats.mintRedemptions - swaps }, { purse: 0, swaps: 1 }, 'only the close went to the mint: no sweep of the key server’s 3 sat after it');
      const pending = ks.pendingSweeps();
      assert.equal(pending.length, 1);
      assert.ok(pending[0]!.amount >= 3, `its part waits: ${pending[0]!.amount} sat`);
      assert.ok(pending[0]!.due >= t0 + 600_000 && pending[0]!.due <= Date.now() + 43_200_000, `due ${Math.round((pending[0]!.due - t0) / 60_000)} min after the close`);
    });

    it("a channel the watchtower would watch for a fee the key server has no float for is watched once float comes in (income from channels now comes later)", async () => {
      const tower = await startWatchtower({ name: 'tower', dir: join(root, 'tower-float'), mintUrl: MINT, fee: 1, checkMs: 3_600_000 });
      try {
        const ks = await keyServer({ watchtower: { url: tower.url, accountSk: newSecpKey().sk, everyMs: 3_600_000, idleSec: 0 } });
        const v = await video(ks);
        const watching = async () => ((await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number }).watching;
        const payer = await payerWith(40);
        for (let i = 0; i < 2; i++) {
          const url = `${ks.url}/content/${v.contentId}/key/${i}`;
          const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
          assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
        }
        assert.equal(ks.purse(), 0, '(precondition) no float: the purse is empty');
        await ks.uploadToTower();
        assert.equal(await watching(), 0, 'not watched: no float for the fee');
        // Float comes in (here a key bought with a plain token; for a key server paid by channels, a later sweep).
        const { token } = await payer.wallet.pay(4);
        assert.equal((await fetch(`${ks.url}/content/${v.contentId}/key/2`, { headers: { 'X-Cashu': token } })).status, 200);
        assert.ok(ks.purse() >= 1);
        await ks.uploadToTower();
        assert.equal(await watching(), 1, 'watched now: the fee is paid from the float');
        await payer.settle(undefined, { scope: 'v' });
      } finally {
        await tower.close();
      }
    });

    it('a crash in a later sweep (the mint swapped, nothing saved) loses nothing: the restarted key server has the money', async () => {
      const stateFile = join(root, 'sweep-crash.db');
      const sk = newSecpKey().sk;
      const start = (crash: boolean) =>
        startKeyServer({ outDir: root, mintUrl: MINT, stateFile, ohttp: false, crashAfterMintOnce: crash, channels: { privkey: sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [1, 1] } });
      let ks = await start(true);
      try {
        const v = await video(ks);
        const payer = await payerWith(40);
        for (let i = 0; i < 3; i++) {
          const url = `${ks.url}/content/${v.contentId}/key/${i}`;
          const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
          assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
        }
        const purse = ks.purse();
        assert.equal((await payer.settle(undefined, { scope: 'v' })).closed, 1);
        const amount = ks.pendingSweeps()[0]!.amount;
        // The sweep runs a second later and "crashes" once the mint has answered: its outputs are spent, nothing saved.
        await until(() => ks.pendingSweeps().length === 0, 10_000, 'the sweep ran');
        assert.equal(ks.purse(), purse, 'the crash: nothing in the purse yet');
        await ks.close();
        ks = await start(false);
        assert.ok(ks.purse() - purse >= amount - 1, `restored at start-up (deterministic outputs): +${ks.purse() - purse} of ${amount} sat`);
        assert.deepEqual(ks.pendingSweeps(), [], 'and not swept again');
      } finally {
        await ks.close();
      }
    });

    /** A bare receiver selling items at 1 sat each (as a key server sells keys), with a db, its sweeps recorded. */
    async function seller(sk: string, dbFile: string, delay: [number, number]) {
      const w = new Wallet(MINT, { unit: 'sat' });
      await w.loadMint();
      const db = new StateDb(dbFile);
      const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
      const swept: { start: number; end: number; amount: number; net: number }[] = [];
      const closedAt = new Map<string, number>();
      const rcv = startChannelReceiver({
        wallet: w, mintUrl: MINT, unit: 'sat', privkey: sk, stats, db, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: delay,
        collect: async (proofs, privkey) => {
          const start = Date.now();
          const got = await w.receive(proofs as never, { privkey });
          const net = got.reduce((t, p) => t + p.amount.toNumber(), 0);
          swept.push({ start, end: Date.now(), amount: proofs.reduce((t, p) => t + p.amount.toNumber(), 0), net });
          return net;
        },
        onClosed: (id) => closedAt.set(id, Date.now()),
        log: () => undefined,
      });
      const server = createServer(async (req, res) => {
        const path = new URL(req.url ?? '/', 'http://x').pathname;
        const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
        if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
        const m = /^\/item\/(\d+)$/.exec(path);
        const header = req.headers['x-ppk-channel'];
        if (!m || typeof header !== 'string') return send(402, 'payment required');
        const paid = await rcv.pay(header, path, m[1]!, 1);
        send(paid.error === undefined ? 200 : 400, paid.error ?? 'ok');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const close = async () => {
        await rcv.stop();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        db.close();
      };
      return { url, rcv, swept, closedAt, close };
    }
    /** A viewer buys `n` items over one 16-sat channel (scope 'v'); returns its payer and the channel's id. */
    async function buyItems(url: string, n: number) {
      const payer = await payerWith(40);
      for (let i = 0; i < n; i++) {
        const p = await payer.pay(url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, `/item/${i}`);
        assert.equal((await fetch(`${url}/item/${i}`, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      }
      return { payer, id: payer.list()[0]!.channelId };
    }

    it("two viewings settled together: each channel's part swept alone (its own swap), at its own moment after its close, one at a time", async () => {
      const s = await seller(newSecpKey().sk, join(root, 'sweep-alone.db'), [1, 4]);
      try {
        const a = await buyItems(s.url, 3);
        const b = await buyItems(s.url, 5);
        await Promise.all([a.payer.settle(undefined, { scope: 'v' }), b.payer.settle(undefined, { scope: 'v' })]);
        assert.equal(s.swept.length, 0, 'nothing swept at the closes');
        const pending = s.rcv.pendingSweeps();
        assert.deepEqual(pending.map((p) => p.channelId).sort(), [a.id, b.id].sort(), 'both parts wait');
        await until(() => s.swept.length === 2, 15_000, 'both swept within the delay');
        await sleep(300);
        assert.equal(s.swept.length, 2, 'two sweeps: one per channel, never together');
        assert.deepEqual(s.swept.map((x) => x.amount).sort((x, y) => x - y), pending.map((p) => p.amount).sort((x, y) => x - y), 'each sweep took exactly one channel’s part');
        const [first, second] = [...s.swept].sort((x, y) => x.start - y.start);
        assert.ok(second!.start >= first!.end, 'one at a time');
        const closed = Math.min(s.closedAt.get(a.id)!, s.closedAt.get(b.id)!);
        assert.ok(first!.start - closed >= 900, `the first came ${first!.start - closed} ms after the closes`);
        assert.deepEqual(s.rcv.pendingSweeps(), [], 'nothing left to sweep');
        assert.ok(s.swept.every((x) => x.net > 0), 'the money is in the wallet');
      } finally {
        await s.close();
      }
    });

    it('a pending sweep survives a restart (kept in the db); one found overdue gets a fresh delay', async () => {
      const sk = newSecpKey().sk;
      const file = join(root, 'sweep-restart.db');
      const first = await seller(sk, file, [2, 2]);
      let amount: number;
      try {
        await (await buyItems(first.url, 3)).payer.settle(undefined, { scope: 'v' });
        assert.equal(first.swept.length, 0, 'not swept at the close');
        const pending = first.rcv.pendingSweeps();
        assert.equal(pending.length, 1);
        amount = pending[0]!.amount;
      } finally {
        await first.close(); // stopped before it was due
      }
      assert.equal(first.swept.length, 0, 'not swept before the stop');
      await sleep(2500); // now overdue
      const t0 = Date.now();
      const again = await seller(sk, file, [1, 1]);
      try {
        assert.deepEqual(again.rcv.pendingSweeps().map((p) => p.amount), [amount], 'restored from the db');
        const due = again.rcv.pendingSweeps()[0]!.due;
        assert.ok(due >= t0 + 1000 && due <= Date.now() + 2000, `overdue: a fresh delay of 1 to 2 s (${due - t0} ms)`);
        await until(() => again.swept.length === 1, 10_000, 'swept after the restart');
        assert.equal(again.swept[0]!.amount, amount);
        assert.deepEqual(again.rcv.pendingSweeps(), []);
      } finally {
        await again.close();
      }
    });

    it('overdue sweeps found at a restart get the whole random spread, not bunched together just after it (review, plausible)', async () => {
      const sk = newSecpKey().sk;
      const file = join(root, 'sweep-spread.db');
      const first = await seller(sk, file, [2, 2]);
      try {
        await (await buyItems(first.url, 3)).payer.settle(undefined, { scope: 'v' });
        assert.equal(first.rcv.pendingSweeps().length, 1, 'precondition: pending');
      } finally {
        await first.close();
      }
      await sleep(2500); // now overdue
      const t0 = Date.now();
      const again = await seller(sk, file, [1, 100_000]);
      try {
        const due = again.rcv.pendingSweeps()[0]!.due;
        assert.ok(due > t0 + 2000, `due ${due - t0} ms after the restart: every overdue sweep within [min, 2 min] of it, together`);
      } finally {
        await again.close();
      }
    });
  });
});

// ------------------------------------------------------------------ amounts (a), the viewer's change (review item 6)

describe("amounts (a), completed: the viewer sweeps its change later too, alone (needs the test mint)", { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-change-later-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'change-later' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });
  /** A viewing of 3 keys on a 16-sat channel, settled at its end: 13 sat of change (less fees) for the viewer. */
  async function viewed(store = memoryStore(), opts: ChannelPayerOptions = {}) {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, store, opts);
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    const before = wallet.balance;
    const settled = await payer.settle(undefined, { scope: 'v' });
    return { wallet, payer, store, before, settled };
  }

  it('by default, the change is not swept at the close: it waits, kept, 10 minutes to 12 hours, and the wallet has none of it yet', async () => {
    const t0 = Math.floor(Date.now() / 1000);
    const { wallet, payer, before, settled } = await viewed();
    assert.equal(settled.closed, 1);
    assert.deepEqual({ returned: settled.returned, inWallet: wallet.balance - before }, { returned: 0, inWallet: 0 }, 'nothing swept at the close');
    assert.equal(settled.later, 13, 'the 13 sat of change wait');
    const [c] = payer.list();
    assert.equal(c?.state, 'change');
    assert.equal(c?.change, 13);
    assert.ok(c!.sweepAfter! >= t0 + 600 && c!.sweepAfter! <= Math.floor(Date.now() / 1000) + 43_200, `due in 10 minutes to 12 hours (${c!.sweepAfter! - t0} s)`);
    assert.equal(payer.changePending, 13);
    assert.deepEqual(payer.changeDue(), [], 'not due yet');
  });

  it('kept across a reload; swept when due, alone, and the record forgotten', async () => {
    const { wallet, store, before } = await viewed(memoryStore(), { sweepsBy: 'caller' });
    const again = await ChannelPayer.load(wallet, store, { sweepsBy: 'caller' });
    const [c] = again.list();
    assert.equal(c?.state, 'change', 'still there after a reload');
    assert.deepEqual(again.changeDue(), []);
    assert.deepEqual(again.changeDue(c!.sweepAfter!), [c!.channelId], 'due at its moment');
    const r = await again.sweepChange(c!.channelId, { busy: () => true });
    assert.deepEqual(r, { returned: 0, done: false }, 'not while busy');
    const swept = await again.sweepChange(c!.channelId);
    assert.equal(swept.done, true);
    assert.ok(swept.returned > 0 && swept.returned <= 13, `swept: ${swept.returned} sat (13 less the fee)`);
    assert.equal(wallet.balance - before, swept.returned);
    assert.deepEqual(again.list(), [], 'forgotten once swept');
    assert.deepEqual(await again.sweepChange(c!.channelId), { returned: 0, done: true }, 'nothing more to do');
  });

  it("on its own timer (sweepsBy 'timer', the default): swept at its moment; one found overdue at a reload gets a fresh delay over the whole window", async () => {
    const { wallet, payer, before } = await viewed(memoryStore(), { changeDelaySec: [1, 1] });
    assert.equal(wallet.balance, before, 'not at the close');
    for (let i = 0; i < 100 && payer.list().length; i++) await sleep(100);
    assert.deepEqual(payer.list(), [], 'swept about a second later');
    assert.ok(wallet.balance > before, 'the change is in the wallet');
    // Overdue at a reload: the process was down at its moment.
    const store = memoryStore();
    const first = await viewed(store, { sweepsBy: 'caller', changeDelaySec: [1, 1] });
    await sleep(1500);
    const t0 = Math.floor(Date.now() / 1000);
    const later = await ChannelPayer.load(first.wallet, store, { changeDelaySec: [1, 100_000] });
    const due = later.list()[0]!.sweepAfter!;
    assert.ok(due > t0 + 2, `a fresh delay over the window, not at once (${due - t0} s)`);
  });

  it("a day before its keyset expires (NUT-02 final_expiry) at the latest, whatever its delay", async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const inner = wallet.wallet as unknown as { getKeyset: (id?: string) => { expiry?: number } };
    const real = inner.getKeyset.bind(wallet.wallet);
    const soon = Math.floor(Date.now() / 1000) + 86_400 + 120;
    const payer = await ChannelPayer.load(wallet, memoryStore(), { sweepsBy: 'caller' });
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    // The keyset now says it expires in a day and two minutes (set after the channel opened, which refuses such a keyset).
    inner.getKeyset = (id?: string) => {
      const k = real(id) as object;
      return new Proxy(k, { get: (t, prop) => (prop === 'expiry' ? soon : ((v) => (typeof v === 'function' ? v.bind(t) : v))(Reflect.get(t, prop, t))) }) as { expiry?: number };
    };
    try {
      await payer.settle(undefined, { scope: 'v' });
    } finally {
      inner.getKeyset = real;
    }
    const due = payer.list()[0]!.sweepAfter!;
    assert.ok(due <= soon - 86_400, `due ${due - (soon - 86_400)} s after a day before the keyset expires`);
  });

  it('"Close all" sweeps the change of what it closes at once (the viewer asked for its money back), but leaves change waiting since earlier closes to its own moment', async () => {
    const { wallet, payer } = await viewed(memoryStore(), { sweepsBy: 'caller' });
    assert.equal(payer.list()[0]?.state, 'change', 'an earlier viewing’s change, waiting');
    // A second viewing, left open (a crash), then "Close all".
    for (let i = 0; i < 2; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'w' }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    const before = wallet.balance;
    const r = await payer.settle();
    assert.equal(r.closed, 1, 'the open channel closed');
    assert.ok(r.returned > 0 && wallet.balance - before === r.returned, `its change swept at once (${r.returned} sat)`);
    assert.deepEqual(payer.list().map((c) => c.state), ['change'], 'the earlier change still waits');
  });

  it('turning "Check later" off keeps the time of the last check or sweep while it still decides the gap (a sweep runs whatever the setting)', async () => {
    const shared = sharedChecks('ppk-check-later-off-gap');
    const now = Date.now();
    shared.write({ last: now - 60_000, inFlight: [{ id: 'x', at: now }] });
    await checkLaterOff([], shared);
    assert.deepEqual(shared.read(), { last: now - 60_000, inFlight: [] }, 'a minute ago: kept, so no sweep comes within 10 minutes of it');
    shared.write({ last: now - 11 * MIN, inFlight: [] });
    await checkLaterOff([], shared);
    assert.deepEqual(shared.read(), { last: 0, inFlight: [] }, 'over 10 minutes ago: forgotten');
  });

  it('whether change waits is read from the store, whichever tab kept it (the app keeps the time of the last payment for the other tabs while it does)', async () => {
    const store = memoryStore();
    const other = await ChannelPayer.load(await ViewerWallet.open(MINT), store, { sweepsBy: 'caller' }); // another tab, loaded first
    assert.equal(other.changeStored(), false);
    await viewed(store, { sweepsBy: 'caller' });
    assert.equal(other.changeStored(), true, 'change another tab keeps counts');
    assert.equal(other.changePending, 0, '(a channel this tab does not know)');
  });

  it('the page scheduler sweeps due change whatever "Check later" says, never while a viewing is busy, and keeps sweeps apart like checks', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      let busy = true;
      const swept: string[] = [];
      const due = new Set(['X', 'Y']);
      const payer = {
        givenDue: () => [],
        changeDue: () => [...due],
        sweepChange: async (id: string, opts?: { busy?: () => boolean | Promise<boolean> }) => {
          if (opts?.busy && (await opts.busy())) return { returned: 0, done: false };
          swept.push(`${id}@${Date.now()}`);
          due.delete(id);
          return { returned: 5, done: true };
        },
        checkGiven: async () => assert.fail('no check: the setting is off'),
      } as unknown as ChannelPayer;
      const stop = scheduleChecks(() => [payer], { busy: () => busy, enabled: () => false, shared: sharedChecks('ppk-check-later-sweeps') });
      const run = async (ms: number) => {
        for (let t = 0; t < ms; t += 10_000) {
          mock.timers.tick(10_000);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        }
      };
      await run(3 * 3600_000);
      assert.equal(swept.length, 0, 'not while busy');
      busy = false;
      await run(6 * 3600_000);
      stop();
      assert.equal(swept.length, 2, `both swept, with the setting off: ${swept.join(', ')}`);
      const [a, b] = swept.map((x) => Number(x.split('@')[1]));
      assert.ok(Math.abs(b! - a!) >= 10 * MIN, `each alone: ${Math.abs(b! - a!) / MIN} minutes apart`);
    } finally {
      mock.timers.reset();
    }
  });
});
