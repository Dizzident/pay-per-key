/**
 * Review C1 (docs/REVIEW-CHANNELS-2026-12-23.md), the key server's side
 * (decided 2026-12-24): a give-away (final = the whole capacity, signed)
 * that reaches the key server while that channel's own close at what was
 * used is under way, but not yet sent to the mint (its pre-check: NUT-09
 * restore of the close's outputs), is carried out instead. The creator gets
 * the change, rather than nobody (the tab that gave it away has forgotten
 * the channel). Once the close's swap has gone to the mint, the give-away
 * changes nothing: never both, never twice.
 *
 * The mint is reached through a proxy that can hold the key server's
 * pre-check (/v1/restore) or its close (/v1/swap) for 1.5 s; the give-away
 * is fired (web/give-away.ts, as at pagehide) once that request has reached
 * the proxy, so each side of the point is hit whatever the load.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import type { ChannelStatus } from '../src/lib/channel-wire.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { GiveAway, directPrepare } from '../src/web/give-away.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOLD_MS = 1500;

/** The mint behind a proxy: `hold` a path's POSTs for HOLD_MS; `arrived` counts each path's POSTs as they come in. */
async function mintProxy() {
  const st = { hold: new Set<string>(), arrived: new Map<string, number>(), swapBodies: [] as string[] };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const body = Buffer.concat(chunks);
      if (req.method === 'POST') {
        st.arrived.set(path, (st.arrived.get(path) ?? 0) + 1);
        if (path === '/v1/swap') st.swapBodies.push(body.toString('utf8'));
        if (st.hold.has(path)) await sleep(HOLD_MS);
      }
      try {
        const r = await fetch(MINT + (req.url ?? '/'), { method: req.method, headers: { 'Content-Type': 'application/json' }, body: req.method === 'POST' ? new Uint8Array(body) : undefined });
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch {
        res.writeHead(502).end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, st, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
}

describe('review C1, the key server carries out a give-away that comes during its close’s pre-check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let mint: Awaited<ReturnType<typeof mintProxy>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-c1-giveaway-'));
    mint = await mintProxy();
    ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [mint.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'c1-giveaway' });
  });
  after(async () => {
    await ks?.close();
    await mint?.close();
    await rm(root, { recursive: true, force: true });
  });

  const status = async (id: string) => (await (await fetch(`${ks.url}/channel/${id}`)).json()) as ChannelStatus;
  const until = async (cond: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await sleep(10);
    }
  };

  /**
   * A viewing that bought 2 keys on a 16-sat channel, armed for its give-away (as the app arms it), then settled at
   * its end (a close at the 2 used); `hold` holds that close's `path` at the mint, and once it has reached the mint
   * the tab goes: the give-away is fired. Returns the channel's status at the key server once both are done, what the
   * settle returned, the close swaps the mint received, and the viewer's own requests to the mint after the give-away.
   */
  async function race(hold: '/v1/restore' | '/v1/swap', forged?: (body: { sig: string; final: { channel_id: string; balance: number; signature: string } }, payer: ChannelPayer) => void) {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, memoryStore(), { sweepsBy: 'caller' });
    for (let i = 0; i < 2; i++) {
      const url = `${ks.url}/content/${video.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    const id = payer.openIn('v')[0]!;
    const give = new GiveAway({ viewingChannels: () => payer.openIn('v').map((channelId) => ({ channelId, payer, left: payer.valueLeft(channelId) })) } as never, directPrepare);
    await give.arm();
    // The viewer's own requests to the mint (its wallet's, not the key server's), from the give-away on.
    const viewerMint = wallet.wallet.mint as unknown as Record<string, (...a: unknown[]) => unknown>;
    let viewerAsked: string[] | undefined;
    for (const m of ['check', 'restore', 'swap']) {
      const real = viewerMint[m]!.bind(viewerMint);
      viewerMint[m] = (...a: unknown[]) => (viewerAsked?.push(m), real(...a));
    }
    const swapsBefore = mint.st.arrived.get('/v1/swap') ?? 0;
    const heldBefore = mint.st.arrived.get(hold) ?? 0;
    mint.st.hold.add(hold);
    try {
      const settling = payer.settle(undefined, { scope: 'v' });
      // The close's held request has reached the mint: the tab goes now.
      await until(() => (mint.st.arrived.get(hold) ?? 0) > heldBefore);
      viewerAsked = [];
      let answer: Promise<number> | undefined;
      if (forged) {
        // Someone else's give-away, made from the viewer's own request (whose close signature is good).
        const [url, init] = payer.giveAwayRequest(id);
        const body = JSON.parse(String(init.body)) as Parameters<typeof forged>[0];
        forged(body, payer);
        payer.giveUp(id);
        answer = fetch(url, { ...init, body: JSON.stringify(body) }).then((r) => r.status);
      } else assert.equal(give.fire(), 1, '(precondition) the give-away went');
      const settled = await settling;
      let st = await status(id);
      for (let i = 0; i < 100 && !st.closed; i++) (await sleep(50), (st = await status(id)));
      await sleep(HOLD_MS + 500); // the give-away's own request has had its answer
      st = await status(id);
      return { st, settled, swaps: (mint.st.arrived.get('/v1/swap') ?? 0) - swapsBefore, viewerAsked, kept: payer.list().length, answer: await answer, held: ks.pendingSweeps().find((c) => c.channelId === id)?.amount ?? 0 };
    } finally {
      mint.st.hold.delete(hold);
    }
  }

  it('a give-away that reaches the key server while its close’s pre-check runs is carried out instead: closed at the whole 16, the creator gets the 14 of change (not nobody), in one close at the mint, with no outputs of the viewer’s; the viewer asks nothing more', { timeout: 60_000 }, async () => {
    const { st, settled, swaps, viewerAsked, kept, held } = await race('/v1/restore');
    assert.deepEqual(
      { closedAt: st.closed?.balance, viewerOutputs: st.closed?.sender_signatures.length, used: st.consumed },
      { closedAt: st.capacity, viewerOutputs: 0, used: 2 },
      `the key server closed at ${st.closed?.balance} of ${st.capacity} (${st.consumed} used): ${st.capacity - (st.closed?.balance ?? 0)} sat of change at the mint for nobody, the tab having forgotten the channel`,
    );
    assert.equal(swaps, 1, 'one close at the mint, never two');
    assert.ok(held >= st.capacity, `the key server (the creator's) holds the whole ${st.capacity} from the close, to sweep: ${held}`);
    assert.deepEqual({ returned: settled.returned, later: settled.later, kept, viewerAsked }, { returned: 0, later: 0, kept: 0, viewerAsked: [] }, 'nothing of it expected back by the viewer, and the mint asked nothing more');
  });

  type Body = Parameters<NonNullable<Parameters<typeof race>[1]>>[0];
  /** The viewer's own signature on `balance` (as ChannelPayer signs one). */
  const signedAt = (payer: ChannelPayer, id: string, balance: number) => {
    const p = payer as unknown as { channels: { channel_id: string }[]; sender: (c: unknown) => { signBalance: (n: number) => Body['final'] } };
    return p.sender(p.channels.find((c) => c.channel_id === id)).signBalance(balance);
  };
  for (const [what, forge] of [
    ['a signature not the viewer’s', (b: Body) => void (b.final.signature = b.final.signature.slice(0, -2) + (b.final.signature.endsWith('00') ? '01' : '00'))],
    // (No signature on a balance above the capacity can exist: the commitment has no outputs for it. The capacity's is sent.)
    ['a balance above the capacity', (b: Body) => void (b.final.balance = 17)],
    ['a balance below the 2 already agreed (signed by the viewer)', (b: Body, p: ChannelPayer) => void (b.final = signedAt(p, b.final.channel_id, 1))],
  ] as const)
    it(`holds: a give-away during the pre-check with ${what} is not carried out: the close goes on at the 2 used, once`, { timeout: 60_000 }, async () => {
      const { st, swaps, answer } = await race('/v1/restore', forge);
      assert.deepEqual({ closedAt: st.closed?.balance, swaps }, { closedAt: st.consumed, swaps: 1 }, `answered ${answer}`);
    });

  it('holds: once the close’s swap has gone to the mint, a give-away changes nothing: closed at the 2 used, once', { timeout: 60_000 }, async () => {
    const { st, swaps, kept } = await race('/v1/swap');
    assert.deepEqual({ closedAt: st.closed?.balance, swaps, kept }, { closedAt: st.consumed, swaps: 1, kept: 0 });
  });
});
