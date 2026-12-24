/**
 * Adversarial review of the `chan` branch, viewer side (2026-12-23): S5 (a
 * finished viewing's close sent twice, as a give-away goes), the OHTTP
 * client's outer request, and S4 (when a viewing counts as busy for the
 * opt-in "Check later").
 *
 * Each test asserts what the change promises; a failure is a finding.
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, fetchGatewayPins, installOhttp } from '../src/lib/ohttp.ts';
import { memoryStore } from './linkability-model.ts';
import { ViewingActivity, sharedLastActivity, type LastActivity } from '../src/web/viewing-activity.ts';

const MIN = 60_000;
const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const memoryLast = (): LastActivity & { ms: number } => {
  const m = { ms: 0, read: () => m.ms, write: (ms: number) => void (m.ms = ms) };
  return m;
};

// ------------------------------------------------------------------ S4

describe('S4 (review): when a viewing counts as busy', () => {
  it('a tab closed mid-viewing (its give-away, which the key server closes at the mint at once) keeps other tabs from checking for 10 minutes', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const last = memoryLast();
      const tabA = new ViewingActivity(last); // runs the opt-in checks
      const tabB = new ViewingActivity(last); // plays a video
      tabB.active('v'); // its start and first key
      mock.timers.tick(30 * MIN); // paused for half an hour, credit left in its channel
      assert.equal(await tabA.busy(), true, 'precondition: in progress in tab B');
      // Tab B closes. Its pagehide handler (app.ts:1049) only fires the give-away: two close requests for the whole
      // capacity, which the key server executes at the mint as they arrive. The browser drops tab B's Web Locks.
      const live = (tabB as unknown as { live: Map<string, Promise<(() => void) | undefined>> }).live;
      (await live.get('v'))?.();
      await new Promise((r) => setImmediate(r));
      assert.equal(await tabA.busy(), true, 'tab A would check now, a moment after viewing v’s close at the mint (the give-away is not a payment or settle to ViewingActivity)');
    } finally {
      mock.timers.reset();
    }
  });

  describe('with an origin-wide localStorage', () => {
    const KEY = 'ppk-last-activity-review';
    let saved: PropertyDescriptor | undefined;
    const data = new Map<string, string>();
    let full = false;
    before(() => {
      saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
      const ls = {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => {
          // A full origin quota (audit Q2's "storage full"): a new key cannot be added.
          if (full && !data.has(k)) throw new DOMException(`Setting the value of '${k}' exceeded the quota.`, 'QuotaExceededError');
          data.set(k, String(v));
        },
        removeItem: (k: string) => void data.delete(k),
        clear: () => data.clear(),
        key: (i: number) => [...data.keys()][i] ?? null,
        get length() {
          return data.size;
        },
      };
      Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true, writable: true });
    });
    after(() => {
      if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    });

    it('storage full: a viewing still starts and ends (the app calls active() before the video plays, ended() after its settle)', async () => {
      data.clear();
      full = true;
      try {
        const activity = new ViewingActivity(sharedLastActivity(`${KEY}-full`));
        assert.doesNotThrow(() => activity.active('v'), 'active() throws QuotaExceededError: watch() (app.ts:1057) stops before the video plays');
        await assert.doesNotReject(activity.ended('v'));
        const { held = [] } = await navigator.locks.query();
        assert.ok(!held.some((l) => l.name === 'ppk-activity:v'), 'the viewing’s lock is let go once it ends');
      } finally {
        full = false;
      }
    });

    it('the time of the last payment is not kept on the device once it no longer decides anything', async () => {
      data.clear();
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      try {
        const activity = new ViewingActivity(sharedLastActivity(`${KEY}-trace`));
        activity.active('v');
        await activity.ended('v');
        mock.timers.tick(10 * MIN + 1);
        assert.equal(await activity.busy(), false, 'precondition: quiet');
        assert.equal(data.get(`${KEY}-trace`), undefined, `still stored: the moment this device last paid or settled a viewing (${data.get(`${KEY}-trace`)}), kept indefinitely, written whether or not Check later is on`);
      } finally {
        mock.timers.reset();
      }
    });
  });
});

// ------------------------------------------------------------------ S5

describe('S5 (review): the relay sees a finished viewing’s close as it sees a give-away (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec-close-'));
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: true, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0] } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-close' });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the same answer size through the relay, whether the viewing finished (settle) or its tab closed (give-away)', async () => {
    const relay = await startOhttpRelay({});
    const seen: { req: number; res: number }[] = [];
    const native = globalThis.fetch;
    // What the relay forwards: each POST's size and its answer's (it sees both, with the viewer's address).
    const spy: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const res = await native(input, init);
      if (url.startsWith(`${relay.url}/relay?`)) seen.push({ req: (init!.body as ArrayBuffer).byteLength, res: (await res.clone().arrayBuffer()).byteLength });
      return res;
    };
    const gateway = `${ks.url}${GATEWAY_PATH}`;
    const inst = installOhttp({ relay: relay.url, keys: { [gateway]: await fetchGatewayPins(gateway) }, check: 'off', mode: 'require', direct: [MINT], fetch: spy });
    try {
      /** One viewing: a 16-sat channel, 2 keys bought on it (through the relay). */
      const viewing = async () => {
        const wallet = await ViewerWallet.open(MINT);
        await wallet.topUp(40);
        const payer = await ChannelPayer.load(wallet, memoryStore());
        for (let i = 0; i < 2; i++) {
          const url = `${ks.url}/content/${v.contentId}/key/${i}`;
          const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
          assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
        }
        return { payer, id: payer.list()[0]!.channelId };
      };
      // Viewer 1 watches to the end: the settle closes its channel (two copies, S5).
      const one = await viewing();
      seen.length = 0;
      const r = await one.payer.settle(undefined, { scope: 'v' });
      assert.equal(r.closed, 1);
      await new Promise((res) => setTimeout(res, 300));
      const finished = seen.splice(0);
      // Viewer 2 closes the tab at the same point: the give-away (two prepared copies, sent at pagehide).
      const two = await viewing();
      const req = two.payer.giveAwayRequest(two.id);
      const copies = [await inst.prepare(...req), await inst.prepare(...req)];
      seen.length = 0;
      two.payer.giveUp(two.id, false);
      for (const c of copies) c!.send();
      for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise((res) => setTimeout(res, 50));
      const left = seen.splice(0);
      assert.equal(finished.length, 2, 'precondition: the close went twice through the relay');
      assert.equal(left.length, 2, 'precondition: the give-away went twice');
      assert.deepEqual(finished.map((x) => x.req), left.map((x) => x.req), 'requests: the same size (the S5 test)');
      assert.deepEqual(finished.map((x) => x.res), left.map((x) => x.res), `answers the relay forwards: finished ${finished.map((x) => x.res)} bytes (the viewer's change signatures) against tab closed ${left.map((x) => x.res)} bytes`);
    } finally {
      inst.uninstall();
      await relay.close();
    }
  });
});
