/**
 * What a cheap order for capacity must not cost a seeder: its own money
 * (docs/RETAINERS.md). Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { RelayPool } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, bodyOf, buyCapacity, host, listen, makeVideo, newSk, noMint, offer, seeder, setup, until, wallet } from './reviewret-lib.ts';

describe('an order for one segment', { skip: noMint, timeout: 240_000 }, () => {
  it('does not make the seeder spend more on buying the video from others than it was paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    // The attacker's own video, sold by the attacker's own seeder at 2 a segment.
    const v = makeVideo({ segments: 20 });
    const free = await host([v]);
    clean.add(free.close);
    const attackers = await seeder(root, pool, { price: 2 });
    clean.add(() => attackers.close());
    await attackers.seed(v.manifestSha256, [free.url]);
    // The victim has 200 sat of its own to work with.
    const purse = await wallet(200);
    const victim = await seeder(root, pool, { wallet: purse, fetchTimeoutSec: 5 });
    clean.add(() => victim.close());

    const got = await buyCapacity(victim.url, newSk(), v, await wallet(10), { segments: 1, sources: [attackers.url] });
    assert.equal(got.status, 200, 'control: the order was taken');
    assert.ok(await until(() => victim.stats.fetched + victim.stats.dropped >= 1, 60_000), 'control: it tried to copy the video');
    t.diagnostic(`paid 1 sat, the victim paid the attacker's seeder ${victim.stats.spentUpstream} sat for ${victim.stats.segmentsBought} segments; its purse went from 201 to ${victim.balance} (some of it in channels)`);
    assert.ok(victim.stats.spentUpstream <= 1, `it was paid 1 sat and spent ${victim.stats.spentUpstream}`);
    assert.ok(victim.balance >= 200, `nor did it pay fees for channels: ${victim.balance} of 200 left`);
  });

  it('nor does it do so again at every housekeeping pass when the copy never completes', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const v = makeVideo({ segments: 6 });
    const last = v.manifest.segments.at(-1)!.cipherSha256;
    const free = await host([v]);
    clean.add(free.close);
    // The attacker's seeder, announced on a relay the victim does not read, behind a proxy that never has the last segment.
    const other = await startRelay({ name: 'other' });
    clean.add(() => other.close());
    const otherPool = new RelayPool([other.url]);
    clean.add(() => otherPool.close());
    const back = await seeder(root, otherPool, { price: 2 });
    clean.add(() => back.close());
    await back.seed(v.manifestSha256, [free.url]);
    const front = await listen(async (req, res) => {
      if (req.url!.startsWith(`/${last}`)) return res.writeHead(404).end();
      const to = new URL(req.url!, back.url);
      const body = req.method === 'GET' ? undefined : await bodyOf(req);
      const r = request(to, { method: req.method, headers: { ...req.headers, host: to.host } }, (x) => (res.writeHead(x.statusCode!, x.headers), x.pipe(res)));
      r.on('error', () => res.destroy());
      r.end(body);
    });
    clean.add(front.close);
    await pool.publish(offer(newSk(), v, front.url, { price: 2 }));
    const victim = await seeder(root, pool, { wallet: await wallet(400), fetchTimeoutSec: 3 });
    clean.add(() => victim.close());

    assert.equal((await buyCapacity(victim.url, newSk(), v, await wallet(10), { segments: 1, sources: [front.url] })).status, 200);
    const spent: number[] = [];
    // (A pass runs by itself every 5 seconds. One that comes while the last copy is still being let go does nothing, so: again and again.)
    for (let i = 0; i < 3; i++) {
      assert.ok(await until(async () => (await victim.tick(), victim.stats.dropped > i), 30_000), 'control: the copy failed and was dropped');
      spent.push(victim.stats.spentUpstream);
    }
    t.diagnostic(`spent upstream after each round: ${spent.join(', ')} sat, for one order of 1 sat`);
    assert.equal(spent[2], spent[0], 'it buys the same video again from scratch, at every pass, for as long as the order runs (up to 90 days)');
  });
});

