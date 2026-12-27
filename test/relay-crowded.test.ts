/** A relay that is nearly full asks a little computing work for what strangers send: so a flood costs whoever makes it, and honest announcements still come in. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { getPow } from '../src/lib/pow.ts';
import { migrateEvent, migrationKeyEvent } from '../src/tube/identity.ts';
import { KIND, RelayPool, pubkeyOf, publishWorked, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay, type RelayOptions } from '../src/tube/relay.ts';
import { relayPow } from '../src/web/tube/pow-client.ts';

const newSk = () => bytesToHex(generateSecretKey());
const video = (d: string, sk = newSk(), at?: number, bytes = 1000) => sign({ kind: KIND.video, content: '', ...(at && { created_at: at }), tags: [['d', d], ['title', 'x'.repeat(bytes)]] }, sk);
/** (Few bits, for a quick test.) */
const BITS = 12;

async function crowded(t: { after: (f: () => unknown) => void }, o: Partial<RelayOptions> = {}, first: NostrEvent[] = []) {
  const relay = await startRelay({ name: 'R', maxBytes: 200_000, crowdedPow: BITS, ...o });
  const pool = new RelayPool([relay.url]);
  t.after(async () => (pool.close(), await relay.close()));
  const say = async (ev: NostrEvent) => (await pool.publish(ev)).get(relay.url)!;
  for (const ev of first) assert.equal((await say(ev)).ok, true);
  let sent = 0;
  for (let r = { ok: true, message: '' }; r.ok && sent < 600; sent++) r = await say(video(`flood-${sent}`));
  const limits = async () => ((await (await fetch(relay.url.replace(/^ws/, 'http'))).json()) as { limitation: { min_pow_difficulty?: number; min_pow_by_kind?: Record<string, number> } }).limitation;
  return { relay, pool, say, sent, limits, has: (d: string) => relay.events().some((e) => e.tags[0]![1] === d) };
}

describe('a relay that is nearly full', { timeout: 60_000 }, () => {
  it('asks for work then, says so, and takes what our programs send', async (t) => {
    const r = await crowded(t);
    t.diagnostic(`refused after ${r.sent} events of a flood`);
    assert.ok(r.sent > 100 && r.sent < 200, `${r.sent}: not before it is nearly full, and before it gives anything up`);
    assert.ok(r.has('flood-0'));
    assert.equal((await r.limits()).min_pow_difficulty, BITS);
    const sk = newSk();
    const ev = video('honest', sk);
    const out = await publishWorked(r.pool, ev, sk);
    assert.deepEqual(out.get(r.relay.url), { ok: true, message: '' });
    const got = r.relay.events().find((e) => e.tags[0]![1] === 'honest')!;
    assert.ok(getPow(got.id) >= BITS && got.pubkey === ev.pubkey && got.content === ev.content && got.created_at === ev.created_at);
  });

  it('asks nothing before', async (t) => {
    const relay = await startRelay({ name: 'R', crowdedPow: BITS });
    const pool = new RelayPool([relay.url]);
    t.after(async () => (pool.close(), await relay.close()));
    const sk = newSk();
    const ev = video('a', sk);
    await publishWorked(pool, ev, sk);
    assert.equal(relay.events()[0]!.id, ev.id, 'no work is done where none is asked');
    assert.deepEqual(((await (await fetch(relay.url.replace(/^ws/, 'http'))).json()) as { limitation: object }).limitation, {});
  });

  it('takes without work: those whom the site names, new versions no larger, what is not stored, and the key events of whom it has something from', async (t) => {
    const [named, known, next, stranger] = [newSk(), newSk(), newSk(), newSk()];
    const at = Math.floor(Date.now() / 1000) - 100;
    const r = await crowded(t, { lasting: () => (ev) => ev.pubkey === pubkeyOf(named) }, [video('mine', known, at)]);
    assert.equal((await r.say(video('site', named))).ok, true, 'named by the site');
    assert.equal((await r.say(video('mine', known, at + 10))).ok, true, 'a new version');
    assert.match((await r.say(video('mine', known, at + 20, 5000))).message, /^pow:/, 'a new version that is larger');
    assert.match((await r.say(video('another', known))).message, /^pow:/, 'another one');
    assert.equal((await r.say(sign({ kind: KIND.storageRequest, content: '', tags: [] }, stranger))).ok, true, 'not stored');
    assert.equal((await r.say(migrationKeyEvent(known, next))).ok, true, 'a key event of one it has a video from');
    assert.equal((await r.say(migrateEvent(next, newSk()))).ok, true, 'its move to a new key: that is signed once, by a key kept offline');
    assert.match((await r.say(migrationKeyEvent(known, newSk()))).message, /^pow:/, 'one more: only the first is free');
    assert.match((await r.say(migrateEvent(newSk(), newSk()))).message, /^pow:/, 'a move by a key that nobody named');
    assert.match((await r.say(migrationKeyEvent(stranger, newSk()))).message, /^pow:/, 'a key event of a stranger');
  });

  it('is asked again what it wants after some minutes: it was not full when a program started', async (t) => {
    const relay = await startRelay({ name: 'R', maxBytes: 20_000, crowdedPow: BITS });
    const pool = new RelayPool([relay.url]);
    const real = Date.now;
    t.after(async () => ((Date.now = real), pool.close(), await relay.close()));
    assert.equal((await relayPow(relay.url))['*'], 0);
    for (let i = 0; i < 19; i++) await pool.publish(video(`f${i}`));
    assert.equal((await relayPow(relay.url))['*'], 0, 'control: kept for a while');
    Date.now = () => real() + 6 * 60_000;
    assert.equal((await relayPow(relay.url))['*'], BITS);
  });
});
