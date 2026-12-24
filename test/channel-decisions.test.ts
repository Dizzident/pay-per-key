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
import { pubkeyOf } from '../src/tube/nostr.ts';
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
});
