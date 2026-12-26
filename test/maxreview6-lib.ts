/** Shared by test/maxreview6-*.test.ts (MAXREVIEW3.md). */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Wallet, deriveKeysetId, deserializeProofs } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { endowBackup, startAuditor } from '../src/tube/endowment.ts';
import { startRelay } from '../src/tube/relay.ts';
import { offerFor, realHost, sha256, startFront, type Intercept } from './lib/cheating-hosts.ts';
import { MINT, type Cleanup, bodyOf, listen } from './reviewret-lib.ts';
import { dirFor, type Answer } from './maxreview3-lib.ts';

/**
 * The test mint, until `rotated`; from then on it has a new keyset in use and the old one is inactive: outputs of the old
 * one are refused as Nutshell refuses them (verification.py: 12002), its ecash stays good. (The new keyset has the same
 * keys and another id, as one with an expiry has, so that the mint behind can sign for it: the ids are translated on the
 * way.) `instead` may answer in its place; `asked` counts the requests by path.
 */
export async function rotatingMint() {
  const real = (await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; unit: string; input_fee_ppk: number; keys: Record<string, string> }[] };
  const old = real.keysets.find((k) => k.unit === 'sat')!;
  const final_expiry = 4_102_444_800;
  const next = { ...old, final_expiry, id: deriveKeysetId(old.keys, { unit: 'sat', input_fee_ppk: old.input_fee_ppk, expiry: final_expiry, versionByte: 1 }) };
  const s = { rotated: false, refused: 0, instead: undefined as ((path: string) => Answer | undefined) | undefined, /** What reaches the program of an answer the mint has given. */ answered: undefined as ((path: string, status: number) => Answer | undefined) | undefined, asked: {} as Record<string, number>, old: old.id, next: next.id };
  const h = await listen(async (req, res) => {
    const body = (await bodyOf(req)).toString();
    const path = req.url ?? '/';
    s.asked[path] = (s.asked[path] ?? 0) + 1;
    const answer = (status: number, text: string) => res.writeHead(status, { 'Content-Type': text.startsWith('<') ? 'text/html' : 'application/json' }).end(text);
    const json = (status: number, x: unknown) => answer(status, JSON.stringify(x));
    const instead = s.instead?.(path);
    if (instead) return answer(...instead);
    const info = ({ keys: _, ...k }: typeof old, active: boolean) => ({ ...k, active });
    if (s.rotated) {
      if (path === '/v1/keysets') return json(200, { keysets: [info(old, false), info(next, true)] });
      if (path === '/v1/keys') return json(200, { keysets: [{ ...next, active: true }] });
      if (path === `/v1/keys/${next.id}`) return json(200, { keysets: [{ ...next, active: true }] });
    }
    const outputs = path === '/v1/restore' || !body ? [] : ((JSON.parse(body) as { outputs?: { id: string }[] }).outputs ?? []);
    if (s.rotated && outputs.some((o) => o.id === old.id)) return s.refused++, json(400, { detail: 'keyset is inactive', code: 12002 });
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body: body.replaceAll(next.id, old.id) }) });
    const text = await r.text();
    const lost = s.answered?.(path, r.status);
    if (lost) return answer(...lost);
    answer(r.status, body.includes(next.id) && outputs.length ? text.replaceAll(old.id, next.id) : text);
  });
  return Object.assign(s, { url: h.url, close: h.close });
}

/**
 * A backup in three pieces (any two restore it) at the first three of four storage hosts, not yet paid for ahead, and a
 * wallet with enough for `periods` hours. The host `behind` is reached through a proxy, which answers what `instead`
 * says. `held(host, sha)`: the payments for a piece that a host knows of.
 */
export async function backedUp(clean: Cleanup, mintUrl: string, periods: number, behind: number, instead: Intercept = () => undefined) {
  const root = await dirFor(clean);
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const hosts = await Promise.all([0, 1, 2, 3].map((i) => realHost({ root, name: `host-${i}`, mint: mintUrl, relay: relay.url, pricePerGBMonth: 10, periodSec: 3600 })));
  clean.add(async () => void (await Promise.all(hosts.map((h) => h.close().catch(() => undefined)))));
  const proxy = await startFront(hosts[behind]!.url, instead);
  clean.add(proxy.close);
  const urls = hosts.map((h, i) => (i === behind ? proxy.url : h.url));
  const creator = await ViewerWallet.open(mintUrl);
  await creator.topUp(100 + 100 * periods);
  const agent = await BackupAgent.create({
    blobs: [2_000, 60_000].map((n) => new Uint8Array(randomBytes(n))), manifestSha256: sha256(new Uint8Array([1])), title: 'Endowed', plain: true, k: 2, n: 3, mint: mintUrl, unit: 'sat', payer: await ChannelPayer.load(creator),
    offers: hosts.slice(0, 3).map((h, i) => offerFor(h, urls[i]!, mintUrl, 10 + i, 3600)),
  });
  const wallet = new Wallet(mintUrl, { unit: 'sat' });
  await wallet.loadMint();
  const held = async (h: { dir: string }, sha?: string) =>
    (JSON.parse(await readFile(join(h.dir, 'storage', 'contracts.json'), 'utf8').catch(() => '[]')) as { sha256: string; endowments?: Record<string, { slots: { proofs: string[] }[] }> }[])
      .filter((c) => !sha || c.sha256 === sha)
      .flatMap((c) => Object.values(c.endowments ?? {}).flatMap((x) => x.slots.map((y) => sum(deserializeProofs(y.proofs)))));
  return { root, hosts, urls, creator, agent, wallet, held };
}
const sum = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/**
 * That backup, paid for ahead, and watched by three auditors, two of whom can move a payment; the fourth host is free,
 * behind the proxy. `lose()`: the first host loses its piece. `round()`: the first auditor, who leads, goes its round.
 * `now()`: what became of it.
 */
export async function endowed(clean: Cleanup, mintUrl: string, periods: number, instead: Intercept = () => undefined) {
  const seen = { uploads: 0, handed: 0 };
  const { root, hosts, urls, creator, agent, wallet, held } = await backedUp(clean, mintUrl, periods, 3, (r) => {
    if (r.method === 'PUT') seen.uploads++;
    if (r.path.endsWith('/endow')) seen.handed++;
    return instead(r);
  });
  const keys = [newSecpKey(), newSecpKey(), newSecpKey()];
  const log: string[] = [];
  const start = (i: number, port?: number) => startAuditor({ name: `Auditor ${i}`, dir: join(root, `auditor-${i}`), mintUrl, sk: keys[i]!.sk, tickMs: 3_600_000, ...(port && { port }), log: (m) => void log.push(m) });
  const auditors = await Promise.all(keys.map((_, i) => start(i)));
  clean.add(async () => void (await Promise.all(auditors.map((a) => a.close().catch(() => undefined)))));
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: auditors.map((a) => ({ pubkey: a.pubkey, url: a.url })), threshold: 2, periods, periodSec: 3600, graceSec: 600 });
  assert.deepEqual(e.refused, [], 'control: all hosts and auditors have taken it');
  const lost = e.record.placements.find((p) => p.url === urls[0]!)!.piece;
  const sha = agent.descriptor.pieces[lost]!.sha256;
  return {
    seen, log,
    lose: () => rm(join(hosts[0]!.piecesDir, sha)),
    restartAuditors: async () => {
      for (const [i, a] of auditors.entries()) (await a.close(), (auditors[i] = await start(i, Number(new URL(a.url).port))));
    },
    othersLeave: () => Promise.all(auditors.slice(1).map((x) => x.close())),
    othersReturn: async () => {
      for (const i of [1, 2]) auditors[i] = await start(i, Number(new URL(auditors[i]!.url).port));
    },
    /** Proposals to move a payment that the first auditor has signed and still asks the mint about. */
    signed: async () => (JSON.parse(await readFile(join(root, 'auditor-0', 'auditor.json'), 'utf8')) as { signed: unknown[] }[]).reduce((t, h) => t + h.signed.length, 0),
    round: () => auditors[0]!.auditor.tick({ lead: true, candidates: async () => [urls[3]!] }),
    now: async () => ({
      moved: auditors[0]!.auditor.endowments[0]!.placements.find((p) => p.piece === lost)!.url === urls[3]!,
      hasPiece: (await fetch(`${hosts[3]!.url}/storage/${sha}/status`)).ok,
      held: (await held(hosts[3]!, sha)).length,
    }),
  };
}
