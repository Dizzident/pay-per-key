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
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { pubkeyOf, sign } from '../src/tube/nostr.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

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
  /** A key server, commission visible at once (epochs off). */
  async function keyServer(channels: Record<string, unknown> = {}): Promise<Ks> {
    const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, ...channels } });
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
  const payerWith = async (sats: number) => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(sats);
    return ChannelPayer.load(wallet, memoryStore());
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
});
