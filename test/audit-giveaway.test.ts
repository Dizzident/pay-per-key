/**
 * Audit 2026-12-22 (docs/AUDIT-2026-12-22.md): the give-away at pagehide
 * (src/web/give-away.ts) and the channel records it rewrites
 * (ChannelPayer.forget).
 *
 * THESE TESTS FAIL ON PURPOSE on b9aa5a3: each one states what should hold
 * and shows, in its failure message, what happens instead. They change
 * nothing in src/.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { GiveAway, directPrepare } from '../src/web/give-away.ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH } from '../src/lib/ohttp.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const BROWSER = process.env.PPK_BROWSER ?? '/usr/bin/brave';
const browserThere = await access(BROWSER).then(() => true, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));

describe('audit: give-away (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-audit-giveaway-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    // 40 one-second segments at 1 sat: three channels of 16 keys (since 24e92ce every channel holds 16 keys; it was 16, 16, 8).
    video = await packageContent({ generateSeconds: 40, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'audit long' });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  const session = (wallet: ViewerWallet, payer: ChannelPayer) =>
    new KeySession({ ...video.signed.manifest, keyServer: ks.url }, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 1000, mode: 'channel', channels: payer, onEvent: () => undefined });

  it('G1: in a long viewing cut short, the give-away of the channel with money left in it reaches the key server', { skip: !browserThere && `no browser at ${BROWSER}` }, async () => {
    // (a) A long viewing cut short (the app's own KeySession and ChannelPayer): several channels, all of
    // them full but the newest, which still has keys left, the only one whose give-away matters. The
    // property, not the channel sizes (16, 16, 8 on b9aa5a3; 16, 16, 16 since 24e92ce). Since ef5017c (F5)
    // the full ones are forgotten at pagehide with nothing sent; on b9aa5a3 every one was sent.
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, memoryStore());
    const s = session(wallet, payer);
    for (let i = 0; i < 37; i++) await s.buyKey(i);
    const listed = s.viewingChannels().map((c) => payer.list().find((x) => x.channelId === c.channelId)!);
    const last = listed.at(-1)!;
    assert.deepEqual(
      {
        channels: listed.length > 1,
        allButLastFull: listed.slice(0, -1).every((c) => c.used === c.capacity),
        lastHasKeysLeft: last.used < last.capacity,
        keysUsed: listed.reduce((t, c) => t + c.used, 0),
      },
      { channels: true, allButLastFull: true, lastHasKeysLeft: true, keysUsed: 37 },
      `the viewing's channels (capacity, used): ${JSON.stringify(listed.map((c) => [c.capacity, c.used]))}`,
    );
    const real = s.viewingChannels().at(-1)!;
    const [, init] = real.payer.giveAwayRequest(real.channelId);
    const realBody = String(init.body);

    // (b) At pagehide, in a real browser, the app's GiveAway and OHTTP client fire the give-aways of a
    // viewing with 31 channels (31 x 16 keys: about 33 minutes of 4-second segments, fewer with seeder
    // channels). Each request body is the size of a real one. Keepalive requests share a 64 KiB budget.
    // Every modelled channel counts as having something left (no `left`), as b9aa5a3 treated them all:
    // since F5 the app sends only channels with something left, so this is the budget's worst case.
    const N = 31;
    const closes: string[] = [];
    const target = createServer((req, res) => {
      const c: Buffer[] = [];
      req.on('data', (x: Buffer) => c.push(x));
      req.on('end', () => {
        if (req.method === 'POST') closes.push(req.url ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    const targetUrl = await listen(target);
    const gw = await attachOhttpGateway(target);
    const relay = await startOhttpRelay({});
    const dir = await mkdtemp(join(tmpdir(), 'ppk-audit-ka-'));
    await writeFile(
      join(dir, 'entry.ts'),
      `import { installOhttp } from ${JSON.stringify(`${repo}src/lib/ohttp.ts`)};
import { GiveAway } from ${JSON.stringify(`${repo}src/web/give-away.ts`)};
const cfg = (window as any).CFG;
const inst = installOhttp({ relay: cfg.relay, keys: cfg.keys, check: 'off', mode: 'require' });
const ids: string[] = Array.from({ length: cfg.n }, (_, i) => i.toString(16).padStart(64, '0'));
const gone = new Set<string>();
const payer = {
  // The real body's shape and size, for each channel id.
  giveAwayRequest: (id: string) => [cfg.target + '/channel/' + id + '/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: cfg.body.replace(cfg.realId, id) }],
  giveUp: (id: string) => void gone.add(id),
};
const ga = new GiveAway({ viewingChannels: () => ids.filter((id) => !gone.has(id)).map((channelId) => ({ channelId, payer })) } as never, inst.prepare);
await ga.arm();
addEventListener('pagehide', () => void ga.fire());
(window as any).armed = true;
`,
    );
    await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), logLevel: 'warning' });
    const bundle = await readFile(join(dir, 'app.js'));
    const keys = { [`${targetUrl}${GATEWAY_PATH}`]: await gw.pins() };
    const cfg = { relay: relay.url, keys, target: targetUrl, n: N, body: realBody, realId: real.channelId };
    const page = createServer((req, res) => {
      if (req.url === '/app.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>window.CFG=${JSON.stringify(cfg)}</script><script type="module" src="/app.js"></script>`);
    });
    const pageUrl = await listen(page);
    const browser = await chromium.launch({ executablePath: BROWSER, headless: true });
    try {
      const p = await (await browser.newContext()).newPage();
      await p.goto(pageUrl);
      await p.waitForFunction(() => (window as unknown as { armed?: boolean }).armed, null, { timeout: 30_000 });
      await p.close({ runBeforeUnload: false }); // the tab is closed mid-video
      const last = `/channel/${(N - 1).toString(16).padStart(64, '0')}/close`;
      // Wait for every send to arrive, not the first: since F5 the newest channel's give-away goes first, so
      // stopping at its arrival counted the others mid-flight (seen once under load: 8 of 31). On failure
      // (the newest never sent, as on b9aa5a3) this waits the whole 15 s.
      for (let i = 0; i < 150 && new Set(closes).size < N; i++) await new Promise((r) => setTimeout(r, 100));
      const got = { channelsReached: new Set(closes).size, lastChannelReached: closes.includes(last) };
      assert.deepEqual(got, { channelsReached: N, lastChannelReached: true }, `the newest channel (the one with money left) must be given away; the device has already forgotten it`);
    } finally {
      await browser.close();
      await relay.close();
      await new Promise((r) => page.close(r));
      await new Promise((r) => target.close(r));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('G2: a tab closed (give-away) does not erase from storage the open channel of another tab', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    // Two tabs of the app on one origin: one localStorage entry for the channels, a ChannelPayer per tab, both loaded first.
    const store = memoryStore();
    const tabA = await ChannelPayer.load(wallet, store);
    const tabB = await ChannelPayer.load(wallet, store);
    const viewingB = session(wallet, tabB);
    await viewingB.buyKey(0); // tab B watches: channel Y, 15 sat of change in it
    const y = tabB.list()[0]!.channelId;
    const viewingA = session(wallet, tabA);
    await viewingA.buyKey(0); // tab A watches: channel X
    await viewingB.buyKey(1); // tab B's last write
    const ga = new GiveAway(viewingA, directPrepare);
    await ga.arm();
    ga.fire(); // tab A is closed: X is given away and forgotten (written before anything is sent)
    // Tab B's page then crashes (no pagehide, nothing more written). The next page load:
    const after = await ChannelPayer.load(wallet, store);
    const got = { yStored: after.list().some((c) => c.channelId === y), leftOver: after.leftOver };
    assert.deepEqual(got, { yStored: true, leftOver: 14 }, 'tab B’s channel (its keys and its 14 sat of change) must still be in storage for "Close all"');
  });
});
