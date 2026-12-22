import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import { getPow, minePow } from 'nostr-tools/nip13';
import { bytesToHex } from '../src/lib/iso.ts';
import { Miner, checkPow, committedTarget, creditedPow, mineSliced, mineSync } from '../src/lib/pow.ts';
import { KIND, POW, RelayPool, commentEvent, pubkeyOf, sign, signWithPow, wantEvent, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { powExempt, relayWritePolicy, sitePow, type SitePolicy } from '../src/tube/site.ts';
import { DemandBook } from '../src/tube/demand.ts';
import { splitComments } from '../src/web/tube/pow-client.ts';

const newSk = () => bytesToHex(generateSecretKey());
const SHA = 'ab'.repeat(32);
const D = 12; // low difficulties keep the tests fast; the shipped minimums are in POW

/** Mine `kind` with a nonce tag committing to `target`, until the id has at least `atLeast` bits (a lucky event). */
function minedWith(sk: string, template: { kind: number; tags: string[][]; content: string }, target: number, atLeast = target): NostrEvent {
  const m = new Miner({ pubkey: pubkeyOf(sk), created_at: Math.floor(Date.now() / 1000), ...template }, target);
  for (;;) {
    const r = m.run(1 << 16);
    if (r && getPow(r.id) >= atLeast) return sign({ kind: r.kind, created_at: r.created_at, tags: r.tags, content: r.content }, sk);
  }
}

test('miner: output is a standard NIP-13 event (nostr-tools verifies it and counts the work)', async () => {
  const sk = newSk();
  for (const d of [0, 1, 7, 8, 9, 13]) {
    const ev = signWithPow({ kind: KIND.comment, content: 'hi "there"\n\u00e9\u{1f600}', tags: [['A', `34235:${pubkeyOf(sk)}:x`, ''], ['nonce', 'stale', '99']] }, sk, d);
    assert.ok(verifyEvent(ev), `d=${d}: id and signature verify`);
    assert.ok(getPow(ev.id) >= d, `d=${d}: ${getPow(ev.id)} bits`);
    if (d) {
      assert.deepEqual(ev.tags.filter((t) => t[0] === 'nonce').length, 1, 'one nonce tag, the old one replaced');
      assert.equal(committedTarget(ev), d);
      assert.equal(checkPow(ev, d), undefined);
    }
  }
  // The same result format as nostr-tools' own miner.
  const ref = minePow({ pubkey: pubkeyOf(sk), created_at: 1, kind: 1, tags: [], content: 'x' }, 8, { keepCreatedAt: true });
  assert.equal(committedTarget(ref), 8);
  assert.equal(creditedPow({ ...ref, id: ref.id }), 8);
  // Split across workers by nonce, and sliced: still valid.
  const a = new Miner({ pubkey: pubkeyOf(sk), created_at: 5, kind: 1, tags: [], content: 'y' }, 10, { start: 3, stride: 4 });
  let r;
  while (!(r = a.run(4096)));
  assert.equal(Number(r.tags.at(-1)![1]) % 4, 3, 'worker 3 of 4 tries nonces 3, 7, 11, …');
  assert.ok(verifyEvent(sign({ kind: 1, created_at: 5, tags: r.tags, content: 'y' }, sk)));
  const progress: number[] = [];
  // mineSliced's first slice tries 256 nonces; with a random key, about 1 run in 64 finds the work there and
  // reports no progress. Pick content whose work is not in the first 256 nonces, so a slice always passes.
  let content = 'z';
  while (new Miner({ pubkey: pubkeyOf(sk), created_at: 5, kind: 1, tags: [], content }, 14).run(256)) content += 'z';
  const s = await mineSliced({ pubkey: pubkeyOf(sk), created_at: 5, kind: 1, tags: [], content }, 14, { onProgress: (n) => progress.push(n), sliceMs: 2 });
  assert.ok(getPow(s.id) >= 14 && progress.length > 0, `sliced, with ${progress.length} progress reports`);
  // mineSync agrees with signWithPow.
  assert.ok(getPow(mineSync({ pubkey: pubkeyOf(sk), created_at: 5, kind: 1, tags: [], content: '' }, 6).id) >= 6);
});

test('checkPow: work, the committed target, and the reasons', () => {
  const sk = newSk();
  const tmpl = { kind: KIND.comment, tags: [], content: 'x' };
  assert.match(checkPow(sign(tmpl, sk), D)!, /^pow: .*has none/, 'no nonce tag');
  const noTarget = sign({ ...tmpl, tags: [['nonce', '1']] }, sk);
  assert.match(checkPow(noTarget, D)!, /has none/, 'a nonce without a committed target does not count');
  // Committed to a low target, got lucky: refused (NIP-13).
  const lucky = minedWith(sk, tmpl, 8, D);
  assert.ok(getPow(lucky.id) >= D, 'the id has the work');
  assert.equal(checkPow(lucky, D), `pow: committed target 8 is less than ${D}`);
  assert.equal(creditedPow(lucky), 8, 'credited with what it committed to, not its luck');
  // Claims more than it has: refused.
  const liar = (() => {
    for (;;) {
      const e = sign({ ...tmpl, tags: [['nonce', String(Math.random()), String(D)]] }, sk);
      if (getPow(e.id) < D) return e;
    }
  })();
  assert.match(checkPow(liar, D)!, new RegExp(`^pow: difficulty \\d+ is less than its committed target ${D}`));
  assert.equal(creditedPow(liar), 0);
  const ok = minedWith(sk, tmpl, D);
  assert.equal(checkPow(ok, D), undefined);
  assert.equal(checkPow(ok, D + 1), `pow: committed target ${D} is less than ${D + 1}`);
  assert.equal(checkPow(sign(tmpl, sk), 0), undefined, 'no minimum: anything goes');
});

test('relay: refuses comments and wanted notes below its minimum, accepts mined ones, says so in NIP-11', async () => {
  const relay = await startRelay({ name: 'R', minPow: { [KIND.comment]: D, [KIND.want]: D - 2 } });
  const pool = new RelayPool([relay.url]);
  try {
    const sk = newSk();
    const info = (await (await fetch(relay.url.replace('ws', 'http'), { headers: { Accept: 'application/nostr+json' } })).json()) as { supported_nips: number[]; limitation: { min_pow_by_kind: Record<string, number> } };
    assert.ok(info.supported_nips.includes(13));
    assert.deepEqual(info.limitation.min_pow_by_kind, { [KIND.comment]: D, [KIND.want]: D - 2 });

    const tmpl = { kind: KIND.comment, tags: [['A', `${KIND.video}:${'1'.repeat(64)}:v`]], content: 'first!' };
    const say = async (ev: NostrEvent) => [...(await pool.publish(ev)).values()][0]!;
    let r = await say(sign(tmpl, sk));
    assert.equal(r.ok, false);
    assert.match(r.message, /^pow: kind 1111 needs 12 bits/);
    r = await say(minedWith(sk, tmpl, 8, D));
    assert.deepEqual(r, { ok: false, message: 'pow: committed target 8 is less than 12' }, 'lucky low-target work is refused');
    r = await say(signWithPow(tmpl, sk, D));
    assert.equal(r.ok, true, r.message);
    r = await say(wantEvent(SHA, [], newSk()));
    assert.equal(r.ok, false, 'a free wanted note is refused');
    r = await say(wantEvent(SHA, [], newSk(), D - 2));
    assert.equal(r.ok, true, r.message);
    r = await say(sign({ kind: 1, tags: [], content: 'other kinds need none' }, sk));
    assert.equal(r.ok, true);
    assert.equal((await pool.query([{ kinds: [KIND.comment] }])).events.length, 1, 'only the mined comment was stored');
  } finally {
    pool.close();
    await relay.close();
  }
});

test("site policy: per-kind minimums, the site's follows and creators on their own videos comment free", async () => {
  const creatorSk = newSk();
  const friendSk = newSk();
  const creator = pubkeyOf(creatorSk);
  const address = `${KIND.video}:${creator}:clip`;
  const policy: SitePolicy = {
    name: 'S', tagline: '', accent: '', pubkey: '', topics: {}, creators: { mode: 'open' },
    spam: { pow: { comment: D, want: D }, trusted: [pubkeyOf(friendSk)] },
  };
  assert.deepEqual(sitePow(policy), { [KIND.comment]: D, [KIND.want]: D });
  const relay = await startRelay({ name: 'Site relay', accept: (ev) => relayWritePolicy(policy, (a) => a === address)(ev), minPow: () => sitePow(policy), powExempt: (ev) => powExempt(policy, ev) });
  const pool = new RelayPool([relay.url]);
  try {
    const video = { address, pubkey: creator, event: { id: 'e'.repeat(64) } } as VideoInfo;
    const say = async (ev: NostrEvent) => [...(await pool.publish(ev)).values()][0]!;
    assert.equal((await say(sign(commentEvent(video, 'stranger, no work'), newSk()))).ok, false);
    assert.equal((await say(signWithPow(commentEvent(video, 'stranger, with work'), newSk(), D))).ok, true);
    assert.equal((await say(sign(commentEvent(video, 'a friend of the site'), friendSk))).ok, true);
    assert.equal((await say(sign(commentEvent(video, 'the creator, on their own video'), creatorSk))).ok, true);
    // A creator is exempt only on their own video, and only if the site carries them.
    const other = { ...video, address: `${KIND.video}:${'2'.repeat(64)}:x` } as VideoInfo;
    assert.equal(powExempt(policy, sign(commentEvent(other, 'not mine'), creatorSk)), false);
    assert.equal(powExempt({ ...policy, creators: { mode: 'open', block: [creator] } }, sign(commentEvent(video, 'blocked'), creatorSk)), false);
    // Wanted notes: carried only because the policy prices them; refused without work.
    assert.equal((await say(wantEvent(SHA, [], newSk()))).ok, false);
    assert.equal((await say(wantEvent(SHA, [], newSk(), D))).ok, true);
    assert.match(relayWritePolicy({ ...policy, spam: {} }, () => true)(wantEvent(SHA, [], newSk(), D))!, /does not carry wanted notes/);
    // The policy is read live: raising the minimum applies to the next event.
    policy.spam!.pow!.comment = D + 2;
    assert.equal((await say(signWithPow(commentEvent(video, 'old price'), newSk(), D))).ok, false);
  } finally {
    pool.close();
    await relay.close();
  }
});

test('client: comments shown with work or trust, hidden otherwise', () => {
  const friend = newSk();
  const v = { address: `${KIND.video}:${'1'.repeat(64)}:x`, pubkey: '1'.repeat(64), event: { id: 'e'.repeat(64) } } as VideoInfo;
  const cheap = sign(commentEvent(v, 'buy now'), newSk());
  const worked = signWithPow(commentEvent(v, 'nice'), newSk(), D);
  const trusted = sign(commentEvent(v, 'hi'), friend);
  const { shown, hidden } = splitComments([cheap, worked, trusted], { minPow: D, trusted: new Set([pubkeyOf(friend)]) });
  assert.deepEqual(shown.map((e) => e.content), ['nice', 'hi']);
  assert.deepEqual(hidden.map((e) => e.content), ['buy now']);
});

test('seeder weighting: notes without work weigh nothing; work weighs; unsold copies raise the bar', () => {
  const book = new DemandBook({ threshold: 2, windowMs: 60_000, minPow: D });
  const t = 1_000_000;
  // A flood: 1,000 free notes from 1,000 keys.
  for (let i = 0; i < 1000; i++) {
    const ev = wantEvent(SHA, [], newSk());
    assert.equal(book.weigh(ev), 0);
  }
  assert.equal(book.total(SHA, t), 0, 'the flood moved nothing');
  // Lucky low-target notes do not count either.
  assert.equal(book.weigh(minedWith(newSk(), { kind: KIND.want, tags: [['x', SHA]], content: '' }, D - 4, D)), 0);
  // Work: 1 at the minimum, doubling per extra bit, capped at 4.
  const n1 = wantEvent(SHA, [], newSk(), D);
  assert.equal(book.weigh(n1), 1);
  assert.equal(book.weigh(wantEvent(SHA, [], newSk(), D + 1)), 2);
  assert.equal(book.weigh(wantEvent(SHA, [], newSk(), D + 3)), 4);
  // Two notes at the minimum, from two keys, reach the threshold; one key twice does not.
  assert.deepEqual(book.add(SHA, n1, 1, t), { total: 1, needed: 2 });
  assert.deepEqual(book.add(SHA, n1, 1, t + 1), { total: 1, needed: 2 }, 'the same key again counts once');
  assert.deepEqual(book.add(SHA, wantEvent(SHA, [], newSk(), D), 1, t + 2), { total: 2, needed: 2 });
  // Notes expire with the window.
  assert.equal(book.total(SHA, t + 60_001), 1);
  // A copy that sold nothing: the bar for this video rises 4× per strike, and falls back after an hour.
  book.unsold(SHA, t + 10);
  assert.equal(book.needed(SHA, t + 10), 8);
  assert.equal(book.total(SHA, t + 10), 0, 'the notes that brought it are spent');
  book.unsold(SHA, t + 20);
  assert.equal(book.needed(SHA, t + 20), 32);
  assert.equal(book.needed('cd'.repeat(32), t + 20), 2, 'other videos are not affected');
  assert.equal(book.needed(SHA, t + 20 + 3_600_000), 2);
  book.prune(t + 20 + 3_600_000);
  assert.equal(book.strikesOf(SHA, t + 20 + 3_600_000), 0);
});

test('shipped difficulties: what the app mines is what the demo relays and seeders ask', () => {
  assert.equal(POW[KIND.comment], 20);
  assert.equal(POW[KIND.want], 18);
});
