/**
 * One secret per creator, and recovery when it is lost or stolen (GAPS D5):
 * derived lock and manifest keys (NIP-61 says ecash must not be locked to the
 * main Nostr key), NIP-06 words, and key rotation as in the NIP-D8 draft
 * (nostr-protocol/nips PR #2114), checked by clients and by a site's relay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { signManifest } from '../src/lib/crypto.ts';
import type { Manifest } from '../src/lib/manifest.ts';
import { verifyEd25519 } from '../src/lib/iso.ts';
import { canonicalJson } from '../src/lib/canonical.ts';
import { secpPublicKey } from '../src/lib/locked.ts';
import { deriveLockKey, deriveManifestKeys, newRecoveryKey, nostrKeyFromWords } from '../src/tube/creator-keys.ts';
import {
  IDENTITY_KIND,
  IdentityBook,
  checkOwnershipProof,
  migrateEvent,
  migrationKeyEvent,
  nutzapInfoEvent,
  parseNutzapInfo,
  resolveChain,
  validIn,
  type PinStore,
} from '../src/tube/identity.ts';
import { KIND, RelayPool, parseVideo, pubkeyOf, sign, tagValue, videoEvent, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { creatorDir, identityOf, keyServerUrl, loadOrCreateCreator, publishProfile, recoveryFile, rotateCreator } from '../src/tube/publish.ts';
import { relayWritePolicy, type SitePolicy } from '../src/tube/site.ts';

const newSk = () => bytesToHex(generateSecretKey());
const memPins = (): PinStore => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};
const T0 = 1_800_000_000;
const at = (ev: NostrEvent, created_at: number, sk: string) => sign({ kind: ev.kind, content: ev.content, tags: ev.tags, created_at }, sk);

test('one secret: NIP-06 words give the Nostr key; the lock and manifest keys are derived from it, one-way', () => {
  // NIP-06's own test vector.
  assert.equal(nostrKeyFromWords('leader monkey parrot ring guide accident before fence cannon height naive bean'), '7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a');
  assert.throws(() => nostrKeyFromWords('leader monkey parrot ring guide accident before fence cannon height naive naive'), /checksum/);
  const sk = newSk();
  const lock = deriveLockKey(sk);
  assert.equal(lock, deriveLockKey(sk), 'deterministic');
  assert.notEqual(lock, sk, 'not the Nostr key (NIP-61: never lock ecash to the main key)');
  assert.notEqual(deriveLockKey(newSk()), lock);
  assert.ok(secpPublicKey(lock).startsWith('02'), 'even y: its 02 form is the x-only key NIP-61 clients lock to');
  for (let i = 0; i < 20; i++) assert.ok(secpPublicKey(deriveLockKey(newSk())).startsWith('02'));
  const mk = deriveManifestKeys(sk);
  assert.deepEqual(mk, deriveManifestKeys(sk));
  const m = { version: 1, contentId: 'x', title: 't', creator: mk.publicKey, keyServer: 'http://k', unit: 'sat', mints: [], createdAt: 'now', segments: [] } as unknown as Manifest;
  assert.ok(verifyEd25519(canonicalJson(m), signManifest(m, mk.privateKeyPem).signature, mk.publicKey), 'the derived Ed25519 key signs manifests');

  const info = parseNutzapInfo(nutzapInfoEvent({ mints: ['http://127.0.0.1:3338/', 'http://127.0.0.1:3339'], p2pkPubkey: secpPublicKey(lock) }, sk))!;
  assert.deepEqual(info.mints.map((x) => x.url), ['http://127.0.0.1:3338', 'http://127.0.0.1:3339']);
  assert.equal(info.p2pkPubkey, secpPublicKey(lock));
  assert.equal(parseNutzapInfo(sign({ kind: 10019, content: '', tags: [['pubkey', secpPublicKey(lock).slice(2)]] }, sk))!.p2pkPubkey, secpPublicKey(lock), "an x-only key gets NIP-61's 02 prefix");
});

test('key chains: a committed recovery key moves an identity to a successor; conflicts are not followed', () => {
  const a = newSk();
  const rec = newRecoveryKey();
  const b = newSk();
  const A = pubkeyOf(a);
  const B = pubkeyOf(b);
  const commit = at(migrationKeyEvent(a, rec.sk), T0, a);
  assert.ok(checkOwnershipProof(commit.tags.find((t) => t[0] === 'proof')![1], A, rec.pubkey));

  // Not moved yet.
  let chain = resolveChain(A, [commit]);
  assert.equal(chain.current, A);
  assert.ok(validIn(chain, A, T0 + 10_000));

  // Moved, retiring A's events from T0+500 on.
  const move = at(migrateEvent(rec.sk, b, { asOf: T0 + 500 }), T0 + 1000, rec.sk);
  chain = resolveChain(A, [commit, move]);
  assert.equal(chain.current, B);
  assert.deepEqual(chain.keys.map((k) => k.pubkey), [A, B]);
  assert.ok(validIn(chain, A, T0 + 499) && !validIn(chain, A, T0 + 500), 'A counts until as_of only');
  assert.ok(validIn(chain, B, T0 + 2000));

  // A successor named without its own proof is ignored (nobody can claim a key they do not hold).
  const x = newSk();
  const noProof = sign({ kind: IDENTITY_KIND.migrate, content: '', tags: [['p', pubkeyOf(x)], ['proof', '00'.repeat(64)]], created_at: T0 + 900 }, rec.sk);
  assert.equal(resolveChain(A, [commit, noProof]).current, A);

  // A thief with A's key designates its own migration key, backdated, and moves to its own key.
  const thiefRec = newSk();
  const y = newSk();
  const evilCommit = at(migrationKeyEvent(a, thiefRec), T0 - 100, a);
  const evilMove = at(migrateEvent(thiefRec, y), T0 + 800, thiefRec);
  chain = resolveChain(A, [commit, evilCommit, evilMove]);
  assert.equal(chain.current, undefined, 'contested: no successor followed');
  assert.match(chain.contested!, /2 different migration keys/);
  assert.ok(!validIn(chain, A, T0 + 800), 'but A is retired at the earliest migration');
  // The genuine owner moves too: still contested for a fresh client…
  assert.equal(resolveChain(A, [commit, evilCommit, evilMove, move]).current, undefined);
  // …but a client that saw the genuine commitment first follows the owner.
  assert.equal(resolveChain(A, [commit, evilCommit, evilMove, move], { [A]: rec.pubkey }).current, B);
  // If the genuine commitment is deleted from relays, a client that pinned it is not fooled.
  assert.equal(resolveChain(A, [evilCommit, evilMove], { [A]: rec.pubkey }).current, undefined);
  assert.equal(resolveChain(A, [evilCommit, evilMove]).current, pubkeyOf(y), 'a fresh client is: the draft trade-off (commit early, and spread it)');
});

test('creators: one secret and a cold recovery key at creation; rotation re-announces under the successor; clients and a site relay follow it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-identity-'));
  const open = await startRelay({ name: 'open' });
  // An invite-only site that invited the creator's identity key (not any successor).
  const policy: SitePolicy = { name: 'Calm', pubkey: 'cc'.repeat(32), accent: '#000', topics: {}, creators: { mode: 'invite-only', allow: [] } } as unknown as SitePolicy;
  const curated = await startRelay({ name: 'curated', accept: (ev, ctx) => relayWritePolicy(policy, ctx.hasAddress, ctx.eventsOfKinds)(ev) });
  const pool = new RelayPool([open.url, curated.url]);
  t.after(async () => {
    pool.close();
    await open.close();
    await curated.close();
    await rm(root, { recursive: true, force: true });
  });
  const { creator: c } = await loadOrCreateCreator(root, 'Ada Lattice', 'fractals');
  assert.ok(c.words && c.words.split(' ').length === 12);
  assert.equal(c.nostrSk, nostrKeyFromWords(c.words!), 'the Nostr key comes from the words');
  assert.equal(c.lockSk, deriveLockKey(c.nostrSk), 'and the lock key from the Nostr key');
  const recovery = JSON.parse(await readFile(recoveryFile(root, c.slug), 'utf8')) as { words: string; pubkey: string };
  assert.ok(!JSON.stringify(c).includes(recovery.words), 'the recovery words are not in creator.json');
  assert.equal(c.migration!.tags.find((tag) => tag[0] === 'p')![1], recovery.pubkey);
  const A = pubkeyOf(c.nostrSk);
  policy.creators.allow = [A];

  await publishProfile(c, pool, ['http://mirror'], undefined, { mints: ['http://127.0.0.1:3338', 'http://127.0.0.1:3339'] });
  // Its own video, as it is in its folder.
  const made = JSON.stringify({ manifest: { title: 'Mandelbrot' } });
  await mkdir(join(creatorDir(root, c.slug), 'public', 'd1'), { recursive: true });
  await writeFile(join(creatorDir(root, c.slug), 'public', 'd1', 'manifest.json'), made);
  const video = (sk: string, d: string, title: string, keyServer = keyServerUrl(c)) =>
    sign(
      videoEvent({ contentId: d, title, summary: '', hashtags: [], duration: 8, manifestSha256: createHash('sha256').update(made).digest('hex'), manifestUrls: ['http://mirror/x.json'], thumbnailUrls: [], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer, mint: 'http://127.0.0.1:3338' }),
      sk,
    );
  for (const r of (await pool.publish(at(video(c.nostrSk, 'd1', 'Mandelbrot'), Math.floor(Date.now() / 1000) - 60, c.nostrSk))).values()) assert.ok(r.ok, r.message);
  // Whoever stole the key dated a video back to before it was found out: it sends buyers to the thief's key server.
  await pool.publish(at(video(c.nostrSk, 'd2', 'Stolen', 'http://thief'), Math.floor(Date.now() / 1000) - 60, c.nostrSk));
  const info = (await pool.query([{ kinds: [IDENTITY_KIND.nutzapInfo], authors: [A] }])).events.map(parseNutzapInfo)[0]!;
  assert.equal(info.p2pkPubkey, secpPublicKey(c.lockSk), 'NIP-61: viewers find the lock key and the mints');
  assert.equal(info.mints.length, 2);

  // The main key is lost (a second later: only what was signed before the move is re-announced).
  await new Promise((res) => setTimeout(res, 1100));
  await assert.rejects(rotateCreator(root, c, newRecoveryKey().words, { relays: pool }), /not the recovery key/);
  const r = await rotateCreator(root, c, recovery.words, { relays: pool, mints: ['http://127.0.0.1:3338'] });
  const B = r.successor;
  assert.notEqual(B, A);
  assert.equal(identityOf(r.creator), A, 'the identity stays the first key');
  assert.equal(r.creator.lockSk, deriveLockKey(r.creator.nostrSk), 'the lock key moved with it');
  assert.ok(r.reannounced >= 3, `profile, server list and video re-announced (${r.reannounced})`);
  assert.ok(!(await pool.query([{ kinds: [KIND.video], authors: [B] }])).events.some((e) => tagValue(e, 'title') === 'Stolen'), 'the thief’s edit is not signed again with the new key');
  assert.deepEqual(r.creator.retiredLockSks, [c.lockSk], 'the old lock key is kept: money may still be locked to it');
  const newRecovery = JSON.parse(await readFile(recoveryFile(root, c.slug), 'utf8')) as { words: string };
  assert.notEqual(newRecovery.words, recovery.words, 'a fresh recovery key, already committed by the new key');

  // The invite-only relay took the successor's video: it speaks for the invited identity.
  const onCurated = new RelayPool([curated.url]);
  const vids = (await onCurated.query([{ kinds: [KIND.video] }])).events;
  onCurated.close();
  assert.ok(vids.some((e) => e.pubkey === B), 'the curated relay carries the successor’s re-announcement');
  const stranger = newSk();
  for (const res of (await pool.publish(sign({ ...video(stranger, 'd9', 'spam'), tags: [...video(stranger, 'd9', 'spam').tags, ['=', A]] }, stranger))).entries())
    if (res[0] === curated.url) assert.equal(res[1].ok, false, 'a stranger claiming the identity is not');

  // A client subscribed to A follows B: one video, the successor's version, under A's identity.
  const book = new IdentityBook(memPins());
  await book.resolve(pool, [A]);
  assert.deepEqual(book.expand([A]).sort(), [A, B].sort());
  const all = (await pool.query([{ kinds: [KIND.video], authors: book.expand([A]) }])).events.map(parseVideo).filter((v) => !!v).filter((v) => v.title !== 'Stolen');
  assert.equal(all.length, 2, 'both announcements are on the relays');
  const shown = book.latestPerIdentity(all);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.pubkey, B, 'the successor’s version wins');
  assert.equal(book.identityOf(B), A);
  assert.equal(book.current(A), B);
  assert.ok(book.note(A)?.ok);
  // A client that meets only the successor key (e.g. from a link) finds the identity by walking back.
  const book2 = new IdentityBook();
  await book2.resolve(pool, [B]);
  assert.equal(book2.identityOf(B), A);
  // Whatever the old key signs after the move is void.
  const late = sign({ kind: KIND.comment, content: 'posted with the lost key', tags: [] }, c.nostrSk);
  assert.equal(book.accepts(late), false);
  assert.equal(book.accepts(sign({ kind: KIND.comment, content: 'hi', tags: [] }, r.creator.nostrSk)), true);
});
