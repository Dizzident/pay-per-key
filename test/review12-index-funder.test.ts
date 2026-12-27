/**
 * What a site pays its search nodes for holding its index (src/tube/dsearch/funder.ts). Says what should hold: one node
 * that cannot be paid, or does not answer for a moment, takes nothing from the others, and has its next chance itself.
 * Needs no mint.
 */
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Send } from '../src/lib/channel-receiver.ts';
import { ChannelRefused, type ChannelPayer } from '../src/lib/channel-payer.ts';
import { endWith } from '../src/lib/from-disk.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startStorage } from '../src/tube/storage.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { buildIndex, indexEvent } from '../src/tube/dsearch/index.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

let root = '';
before(async () => void (root = await mkdtemp(join(tmpdir(), 'ppk-review12-'))));
after(() => rm(root, { recursive: true, force: true }));

/** A node as the funder sees it: it stores pieces, proves them, and says yes to an index. `away`: its line is down. */
async function node(t: TestContext, name: string) {
  const st = await startStorage({ dir: join(root, name), unit: 'sat', mintUrl: 'http://127.0.0.1:1', pricePerGBMonth: 10, periodSec: 3600, maxBytes: 64 << 20, pay: async () => ({ error: 'none here' }), log: () => undefined });
  const is = { url: '', away: false };
  const server = createServer((req, res) => {
    if (is.away) return void res.destroy();
    if (req.url === '/dsearch/serve') return void (req.resume(), res.end('{}'));
    const send: Send = (status, body, h = {}) => void endWith(res, status, h, body);
    void st.route(req, new URL(req.url ?? '/', 'http://x').pathname, send).then((done) => done || send(404, 'not found'), (e: Error) => send(500, e.message));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())));
  is.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return is;
}

async function funded(t: TestContext, names: string[]) {
  const nodes = await Promise.all(names.map((n) => node(t, n)));
  const refusing = new Set<string>();
  const cat = catalogue(12, 3);
  const index = buildIndex(cat.videos, new Map(), { createdAt: Math.floor(Date.now() / 1000) });
  const paid: string[] = [];
  const payer = {
    // (As ChannelPayer does it: a node without room for a channel, or whose mint does not answer, is an error.)
    buy: async (host: string) => {
      if (refusing.has(host)) throw new ChannelRefused('the key server has no channel for now: paying per key');
      paid.push(host);
      return { res: new Response('{}') };
    },
  } as unknown as ChannelPayer;
  const f = new IndexFunder({ payer, index, event: indexEvent('videos', index.manifest, newSecpKey().sk) });
  for (const n of nodes) await f.place(n.url);
  return { nodes, refusing, f, paid, packs: index.packs.length };
}

describe('paying the nodes that hold an index', { timeout: 60_000 }, () => {
  it('goes on with the others when one of them cannot be paid', async (t) => {
    const { nodes, refusing, f, paid, packs } = await funded(t, ['a', 'b']);
    refusing.add(nodes[0]!.url);
    for (let period = 0; period < 3; period++) await f.check().catch(() => undefined);
    assert.equal(paid.filter((u) => u === nodes[1]!.url).length, 3 * packs, 'the second node proved each time that it has the index, and was not paid for it');
  });

  it('pays one again that did not answer for a moment', async (t) => {
    const { nodes, f, paid, packs } = await funded(t, ['c']);
    await f.check();
    assert.equal(paid.length, packs, 'control');
    nodes[0]!.away = true;
    await f.check();
    nodes[0]!.away = false;
    await f.check();
    assert.equal(paid.length, 2 * packs, 'it has everything, and answers, and is never paid again');
  });
});
