/** A retainer agent's records follow one another: one that no relay takes for want of work must not hold up all that come after it. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getPow } from '../src/lib/pow.ts';
import { KIND, RelayPool } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, hostile, noMint, now, offer, setup, sleep } from './reviewret-lib.ts';

describe('a retainer agent whose relay begins to ask for work', { skip: noMint, timeout: 90_000 }, () => {
  it('signs a record that no relay has taken again, with the work', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    let bits = 0;
    const relay = await startRelay({ name: 'R', minPow: () => ({ [KIND.deliveryRecord]: bits }) });
    const pool = new RelayPool([relay.url]);
    clean.add(async () => (pool.close(), await relay.close()));
    const h = await hostile(c.video, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) });
    clean.add(h.close);
    await pool.publish(offer(h.sk, c.video, h.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ recordEverySec: 1 }, { relays: pool });
    const records = () => relay.events().filter((e) => e.kind === KIND.deliveryRecord).length;
    for (let i = 0; i < 20 && !records(); i++) await agent.tick(), await sleep(300);
    const before = records();
    assert.ok(before > 0, 'control: records come out');
    bits = 12;
    for (let i = 0; i < 25 && records() < before + 2; i++) await agent.tick(), await sleep(400);
    const all = relay.events().filter((e) => e.kind === KIND.deliveryRecord).map((e) => ({ id: e.id, pow: getPow(e.id), ...(JSON.parse(e.content) as { seq: number; prev?: string }) })).sort((a, b) => a.seq - b.seq);
    t.diagnostic(`${before} records before, ${all.length - before} after`);
    assert.ok(all.length >= before + 2, 'the first one refused is sent again and again as it is');
    assert.deepEqual(all.map((r) => r.seq), all.map((_, i) => i), 'none is missing, and none is there twice');
    for (const [i, r] of all.entries()) if (i) assert.equal(r.prev, all[i - 1]!.id);
  });
});
