/**
 * Review 12 (REVIEW12.md): what a key server and a release agent write down for each locked payment has an end (a day after
 * its lock: src/lib/state-db.ts, `expires`), but such rows go only when somebody prunes. Seeders, retainers and the
 * watchtower do so as they run. Says what should hold: a program that runs for months does not keep a row for each
 * payment that it ever took. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { getEncodedToken } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, makeVideo, newSk, noMint, sleep, wallet } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

/** Rows whose end was more than a day ago, by table. */
function overdue(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare('SELECT ns, count(*) AS n, sum(length(k) + length(v)) AS bytes FROM state WHERE expires < ? GROUP BY ns').all(Math.floor(Date.now() / 1000) - 86_400) as { ns: string; n: number; bytes: number }[];
  db.close();
  return Object.fromEntries(rows.map((r) => [r.ns, { rows: r.n, bytes: r.bytes }]));
}
/** Three days on, with the program's timers running: what is left after 20 s at most. */
async function threeDaysOn(clean: Cleanup, left: () => object) {
  const real = Date.now;
  clean.add(() => void (Date.now = real));
  Date.now = () => real() + 3 * 86_400_000;
  for (let i = 0; i < 20 && (!i || Object.keys(left()).length); i++) await sleep(1000);
  return left();
}

describe('rows that have come to their end', { skip: noMint, timeout: 90_000 }, () => {
  it('are gone from a key server that runs on', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const v = makeVideo({ segments: 16, bytes: 16, price: 1 });
    await putVideo(dir, v);
    const lock = newSecpKey();
    const file = join(dir, 'ks.db');
    const ks = await startKeyServer({ outDir: dir, mintUrl: MINT, stateFile: file, log: () => undefined, locked: { privkey: lock.sk, flushMs: 500 }, channels: { privkey: lock.sk, checkMs: 500 } });
    clean.add(() => ks.close());
    const { proofs } = await prepayLocked(await wallet(40), { creatorPubkey: lock.pk, count: 16, price: 1, lockSeconds: 3600 });
    for (let i = 0; i < 16; i++) assert.equal((await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': getEncodedToken({ mint: MINT, unit: 'sat', proofs: [proofs[i]!] }) } })).status, 200, 'control: sold');
    const left = await threeDaysOn(clean, () => overdue(file));
    t.diagnostic(`16 keys sold; three days later, rows past their end: ${JSON.stringify(left)}`);
    assert.deepEqual(left, {});
  });

  it('are gone from a release agent that runs on', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const agent = await startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 500, ohttp: false });
    clean.add(() => agent.close());
    const [nostrSk, lock] = [newSk(), newSecpKey()];
    const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: lock.pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
    const shares = await splitKeys(Array.from({ length: 12 }, () => randomBytes(16).toString('hex')), 2, 2);
    assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
    const purse = await prepayAgent(await wallet(60), terms, terms.agents[0]!, 12, 3600, Date.now() / 1000);
    for (let i = 0; i < 12; i++) assert.equal((await fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/${i}`, { headers: { 'X-Cashu': payShare(purse, terms)! } })).status, 200, 'control: sold');
    const left = await threeDaysOn(clean, () => Object.assign({}, ...readdirSync(dir).filter((f) => f.endsWith('.db')).map((f) => overdue(join(dir, f)))) as object);
    t.diagnostic(`12 shares sold; three days later, rows past their end: ${JSON.stringify(left)}`);
    assert.deepEqual(left, {});
  });
});
