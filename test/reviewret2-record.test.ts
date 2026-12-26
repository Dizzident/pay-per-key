/**
 * REVIEWRET2.md, what readers are told: sums that leave a seeder out, and a
 * live stream's list among many. Each test says what should hold. No mint is
 * needed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { ObliviousRelayPool, relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { KIND, RelayPool, pubkeyOf, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { addUp, listFilter, parseRetainerList, readHistory, receiptEvent, recordEvent, retainerListEvent, type Sums } from '../src/tube/retainer-events.ts';
import { Cleanup, newSk, now } from './reviewret-lib.ts';

describe('a creator’s record', () => {
  it('does not add up when its sums leave out a seeder that the records before it name', () => {
    const sk = newSk();
    const [good, bad] = ['aa'.repeat(32), 'bb'.repeat(32)];
    const out: NostrEvent[] = [];
    let sums: Sums[] = [];
    for (let i = 0; i < 6; i++) {
      // The bad one fails most of its tests until record 3, and is not paid after that.
      const sellers = [{ seller: good, delivered: 3, tickets: 'ab'.repeat(32), tests: 2, passed: 2, bought: 10 }, ...(i < 3 ? [{ seller: bad, delivered: 0, tests: 20, passed: 2, bought: 500 }] : [])];
      out.push(recordEvent({ v: 1, contentId: 'aa'.repeat(16), manifestSha256: 'cd'.repeat(32), ticketKey: 'ab'.repeat(96), seq: i, ...(i && { prev: out[i - 1]!.id }), from: 100 * i, to: 100 * (i + 1), sellers, before: sums.filter((x) => i < 4 || x.seller !== bad) }, sk));
      sums = addUp(sums, sellers);
    }
    const newest = readHistory(out.slice(4), pubkeyOf(sk), 'cd'.repeat(32));
    assert.equal(newest.sellers.get(bad), undefined, 'control: whoever reads the newest records only sees nothing of it');
    const all = readHistory(out, pubkeyOf(sk), 'cd'.repeat(32));
    assert.notDeepEqual(all.problems, [], 'and whoever has all of them is not told either: 500 segments paid ahead, 54 of 60 tests failed, left out of the sums');
  });
});

describe('the list of a live stream', () => {
  it('is found by the page also when its creator has forty other videos with lists', { timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const nostr = await startRelay({ name: 'R' });
    clean.add(() => nostr.close());
    const gw = await startNostrGateway({ relays: [nostr.url] });
    clean.add(() => gw.close());
    const relay = await startOhttpRelay({});
    clean.add(() => relay.close());
    const client = new OhttpClient({ relay: relay.url, gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() }, check: 'off' });
    const app = new ObliviousRelayPool([nostr.url], { fetch: (u, i) => client.fetch(u, i), pollMs: 600_000 });
    clean.add(() => app.close());
    const plain = new RelayPool([nostr.url]);
    clean.add(() => plain.close());
    const sk = newSk();
    const pk = pubkeyOf(sk);
    const seeders = [newSk(), newSk(), newSk()];
    /** A list as the agent makes it, with three seeders. */
    const list = (contentId: string, manifestSha256: string, at: number, live = false) =>
      retainerListEvent({
        contentId, manifestSha256, ticketKey: ticketPublic(ticketSecret(sk, contentId)), bonus: { pct: 10, days: 30 },
        retained: seeders.map((s, i) => ({ seller: pubkeyOf(s), name: `Seeder ${i}`, url: `https://seeder${i}.example`, since: at, receipt: receiptEvent({ id: randomBytes(16).toString('hex'), contentId, manifestSha256, creator: pk, segments: 60, price: 1, unit: 'sat', until: now() + 86_400 }, s) })),
      }, sk, at, live);
    const [id, manifest] = [randomBytes(16).toString('hex'), randomBytes(32).toString('hex')];
    // On air for an hour. The lists of the other videos are signed again every six hours, and whenever more is bought.
    const evs = [list(id, manifest, now() - 3600, true), ...Array.from({ length: 40 }, (_, i) => list(randomBytes(16).toString('hex'), randomBytes(32).toString('hex'), now() - 60 * i))];
    for (const ev of evs) assert.ok([...(await plain.publish(ev)).values()][0]!.ok);
    /** As the page asks (app.ts, askRetainers). */
    const find = async (pool: RelayPool, video: boolean) => {
      const { events } = await pool.query([listFilter(pk, video ? id : undefined)], undefined, { waited: true });
      return { read: events.length, found: events.map((e) => parseRetainerList(e)).some((l) => l?.manifestSha256 === manifest && l.contentId === id) };
    };
    assert.ok((await find(plain, false)).found && (await find(app, true)).found, 'control: the relay has it, and the page finds it if it asks for it');
    const got = await find(app, false);
    t.diagnostic(`of ${evs.length} lists the page of a stream gets ${got.read}, the newest`);
    assert.ok(got.found, 'an answer holds 64 KB: viewers of the stream do not know its seeders, and what was paid ahead (60 segments each) is lost');
  });
});
