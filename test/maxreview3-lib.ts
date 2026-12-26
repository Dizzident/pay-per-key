/** Shared by test/maxreview3-*.test.ts and test/maxreview4-*.test.ts (MAXREVIEW3.md). */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Amount, getEncodedToken } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, MINT, bodyOf, listen, makeVideo, wallet } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';

export type Answer = [status: number, body: string];
export const FROM_A_PROXY = '<html>not now</html>';
/** The test mint behind something that may answer in its place (`instead`), or change what it answered (`after`). */
export async function front(clean: Cleanup) {
  const s = { instead: undefined as ((path: string) => Answer | undefined) | undefined, after: undefined as ((path: string, status: number) => Answer | undefined | Promise<Answer | undefined>) | undefined, swaps: 0, turnedAway: 0, open: 0 };
  const h = await listen(async (req, res) => {
    s.open++;
    try {
      const body = await bodyOf(req);
      const path = req.url ?? '/';
      if (path === '/v1/swap') s.swaps++;
      let got = s.instead?.(path);
      if (got) s.turnedAway++;
      else {
        const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: body.toString() }) });
        const text = await r.text();
        got = (await s.after?.(path, r.status)) ?? [r.status, text];
      }
      res.writeHead(got[0], { 'Content-Type': got[1].startsWith('<') ? 'text/html' : 'application/json' }).end(got[1]);
    } finally {
      s.open--;
    }
  });
  clean.add(h.close);
  return Object.assign(s, { url: h.url });
}
export const dirFor = async (clean: Cleanup) => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview3-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
export async function openPurse(clean: Cleanup, url: string, o: { db?: StateDb; primary?: boolean } = {}) {
  const db = o.db ?? new StateDb(join(await dirFor(clean), 's.db'));
  if (!o.db) clean.add(() => db.close());
  const log: string[] = [];
  const purse = await MintPurse.open(db, url, { unit: 'sat', primary: o.primary ?? true, hooks: { log: (x: string) => void log.push(x), stats: { mintRedemptions: 0, earned: 0 } } as never });
  return { purse, log, db };
}
export const locked = async (pk: string, count: number, price: number, lockSeconds = 3600) => (await prepayLocked(await wallet(count * price + Math.ceil(count / 5) + 60), { creatorPubkey: pk, count, price, lockSeconds })).proofs;
export async function keyServer(clean: Cleanup, mintUrl: string, segments: number, o: { sk?: string; agents?: string[]; flushMs?: number; channels?: Omit<NonNullable<Parameters<typeof startKeyServer>[0]['channels']>, 'privkey'> } = {}) {
  const out = await dirFor(clean);
  const v = makeVideo({ segments, bytes: 16 });
  await putVideo(out, v);
  const key = o.sk ? { sk: o.sk, pk: '' } : newSecpKey();
  const log: string[] = [];
  const ks = await startKeyServer({
    outDir: out, mintUrl, stateFile: ':memory:', log: (m) => void log.push(m), locked: { privkey: key.sk, ...(o.flushMs && { flushMs: o.flushMs }) },
    ...(o.agents && { releaseAgents: { urls: () => o.agents!, everyMs: 3_600_000 } }),
    ...(o.channels && { channels: { privkey: key.sk, ...o.channels } }),
  });
  clean.add(() => ks.close());
  const keyUrl = (i: number) => `${ks.url}/content/${v.manifest.contentId}/key/${i}`;
  const buy = (i: number, proof: Parameters<typeof getEncodedToken>[0]['proofs'][number]) =>
    fetch(keyUrl(i), { headers: { 'X-Cashu': getEncodedToken({ mint: mintUrl, unit: 'sat', proofs: [proof] }) } }).then(async (r) => (await r.arrayBuffer(), r.status));
  return { ks, key, log, buy, keyUrl };
}
/**
 * cashu/mint/limit.py of Nutshell 0.22.1, on unless switched off: 20 swaps a minute for an address, "fixed window with
 * elastic expiry". Each swap, refused or not, starts the minute anew: only a whole minute without any sets it back.
 */
export function nutshellLimit(mint: { instead?: (path: string) => Answer | undefined }) {
  let [n, until] = [0, 0];
  const ask = () => {
    const now = Date.now();
    if (now >= until) n = 0;
    until = now + 60_000;
    return ++n <= 20;
  };
  mint.instead = (path) => (path !== '/v1/swap' || ask() ? undefined : [429, '{"detail":"Rate limit exceeded."}']);
  /** Another program at the same address asks: is it let through? */
  return ask;
}
/** A token of nobody's: only the mint can tell. */
export const madeUp = (id: string, amount = 4) => ({ id, amount: Amount.from(amount), secret: randomBytes(32).toString('hex'), C: newSecpKey().pk }) as Parameters<typeof getEncodedToken>[0]['proofs'][number];
