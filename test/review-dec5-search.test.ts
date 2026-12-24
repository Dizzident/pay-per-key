/**
 * Adversarial review, round 5: the search client's rule "only what the relay
 * cannot bring about alone changes later searches" (707d1c1, 75c4f16). The
 * relay forwards one lookup twice: the OHTTP gateway answers both (it keeps no
 * record of what it has decrypted), the second with the node's refusal of a
 * token already spent, which the client decrypts as the answer to its one
 * request. A real node, its real gateway, the real OhttpClient; only the
 * relay is played here. Fails while the finding stands.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { GATEWAY_PATH, OhttpClient, pinScope, pinsFromTags } from '../src/lib/ohttp.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { buildIndex, indexEvent, parseIndexEvent, type BuildOptions } from '../src/tube/dsearch/index.ts';
import { DSearchClient, parseNodeOffer } from '../src/tube/dsearch/client.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

describe('review-dec5 search: a relay that forwards a request twice (needs a local test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('one lookup, forwarded twice by the relay and answered with the second answer, does not get an honest node caught, nor change which node this session asks first', { timeout: 90_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-rd5-search-'));
    const cat = catalogue(60, 4);
    const built = buildIndex(cat.videos, cat.names, { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 } as BuildOptions);
    const ev = indexEvent('videos', built.manifest, newSk());
    const nodes: Awaited<ReturnType<typeof startSearchNode>>[] = [];
    // The relay sees only gateways, sizes and times: a lookup is the one large request (LOOKUP_BYTES).
    const seen: number[] = [];
    let replay = 0;
    const relay = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = new Uint8Array(Buffer.concat(chunks));
      const gateway = new URL(req.url!, 'http://x').searchParams.get('gateway')!;
      const send = async () => {
        const r = await fetch(gateway, { method: 'POST', headers: { 'Content-Type': 'message/ohttp-req' }, body });
        return { status: r.status, type: r.headers.get('content-type') ?? '', body: Buffer.from(await r.arrayBuffer()) };
      };
      let out = await send();
      if (body.length > 16_000) {
        seen.push(nodes.findIndex((n) => gateway.startsWith(n.url)));
        if (replay > 0) (replay--, (out = await send()));
      }
      res.writeHead(out.status, { 'Content-Type': out.type }).end(out.body);
    });
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
    try {
      for (let i = 0; i < 2; i++) {
        const n = await startSearchNode({ name: `n${i}`, dir: join(root, `n${i}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 } });
        await new IndexFunder({ payer: {} as ChannelPayer, index: built, event: ev }).place(n.url);
        nodes.push(n);
      }
      const offers = await Promise.all(nodes.map(async (n) => parseNodeOffer(await n.offer())!));
      const keys = Object.fromEntries(offers.map((o) => [`${o.url}${GATEWAY_PATH}`, pinsFromTags(o.event.tags, pinScope(o.event)).get(o.url)!]));
      const session = async () => {
        const wallet = await ViewerWallet.open(MINT);
        await wallet.topUp(30);
        const ohttp = new OhttpClient({ relay: `http://127.0.0.1:${(relay.address() as AddressInfo).port}`, keys, check: 'off' });
        return new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: offers, wallet, mode: 'query', fetch: ohttp.fetch.bind(ohttp) });
      };
      // Another session: node 0 first, each time.
      const other = await session();
      for (const q of ['fractal', 'piano lesson', 'retro']) await other.search(q);
      assert.deepEqual(seen.splice(0), [0, 0, 0], '(precondition) every session asks node 0 first');
      // This one: the relay replays its first lookup.
      const c = await session();
      replay = 1;
      await c.search('fractal');
      seen.splice(0);
      for (const q of ['piano lesson', 'retro']) await c.search(q);
      assert.deepEqual(
        { caught: [...c.flagged.keys()].map((u) => offers.findIndex((o) => o.url === u)), later: seen },
        { caught: [], later: [0, 0] },
        `node 0 redeemed the token once and answered; the relay kept that answer and passed on the replay's: ${[...c.flagged.values()].join('; ')}`,
      );
    } finally {
      for (const n of nodes) await n.close();
      relay.closeAllConnections();
      await new Promise<void>((r) => relay.close(() => r()));
      await rm(root, { recursive: true, force: true });
    }
  });
});
