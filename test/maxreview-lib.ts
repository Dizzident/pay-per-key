/** Shared by the maxreview-*.test.ts files (MAXREVIEW.md). */
import { connect } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519, type CreatorKeys } from '../src/lib/crypto.ts';
import type { LiveStart } from '../src/lib/live.ts';
import { Amount, OutputData, Wallet, blindMessage, type Proof } from '@cashu/cashu-ts';
import type { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { MINT, bodyOf, listen, sha, type Video } from './reviewret-lib.ts';

/** Put a hand-made video where a key server (outDir) looks for it. */
export async function putVideo(outDir: string, v: Video, terms: unknown = {}) {
  const id = v.manifest.contentId;
  await mkdir(join(outDir, 'public', id), { recursive: true });
  await mkdir(join(outDir, 'private', id), { recursive: true });
  await writeFile(join(outDir, 'public', id, 'manifest.json'), v.blobs.get(v.manifestSha256)!);
  await writeFile(join(outDir, 'private', id, 'keys.json'), JSON.stringify({ keys: v.keys.map((k) => k.toString('hex')) }));
  await writeFile(join(outDir, 'private', id, 'terms.json'), JSON.stringify(terms));
}

/** Several GETs written to one connection at once (HTTP/1.1 pipelining); everything that comes back. */
export function pipelinedText(base: string, gets: { path: string; headers: Record<string, string> }[], ms = 10_000): Promise<string> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const s = connect(Number(u.port), u.hostname);
    let text = '';
    const done = () => {
      clearTimeout(t);
      s.destroy();
      resolve(text);
    };
    const t = setTimeout(done, ms);
    s.on('data', (b) => {
      text += b.toString('latin1');
      if ([...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].length >= gets.length) setTimeout(done, 100);
    });
    s.on('error', reject);
    s.write(gets.map((g) => `GET ${g.path} HTTP/1.1\r\nHost: ${u.host}\r\n${Object.entries(g.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`).join(''));
  });
}
/** The status of each answer. */
export const pipelined = async (...a: Parameters<typeof pipelinedText>): Promise<number[]> => [...(await pipelinedText(...a)).matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1]));

/** One proof of `amount` with exactly this secret (a sender chooses its proofs' secrets; the mint signs them blind). */
export async function proofWithSecret(w: ViewerWallet, amount: number, secret: string, mint = MINT): Promise<Proof> {
  const cw = new Wallet(mint, { unit: 'sat' });
  await cw.loadMint();
  const id = cw.keysetId;
  const bytes = new TextEncoder().encode(secret);
  const { B_, r } = blindMessage(bytes);
  const out = new OutputData({ amount: Amount.from(amount), B_: B_.toHex(true), id } as never, r, bytes);
  const { token } = await w.pay(amount); // (worth `amount` after the mint's fee)
  const got = await cw.ops.receive(token).asCustom([out]).run();
  const p = got.find((x) => x.secret === secret);
  if (!p) throw new Error('not made');
  return p;
}

export interface MintCall {
  path: string;
  body: Buffer;
}
/**
 * The test mint behind a proxy that counts what it is asked and can hold up, lose or refuse answers.
 * `before`: before the mint is asked ('refuse': 503; 'drop': the connection ends and the mint hears nothing).
 * `after`: the mint has carried it out ('drop': its answer is lost).
 */
export async function mintProxy(o: { before?: (c: MintCall) => Promise<'refuse' | 'drop' | void> | 'refuse' | 'drop' | void; after?: (c: MintCall, status: number) => Promise<'drop' | void> | 'drop' | void } = {}) {
  const calls: string[] = [];
  const hooks = { ...o };
  const s = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const path = req.url ?? '/';
    calls.push(path);
    const c = { path, body };
    const b = await hooks.before?.(c);
    if (b === 'drop') return res.destroy();
    if (b === 'refuse') return res.writeHead(503).end('busy');
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(req.method === 'GET' ? {} : { body: new Uint8Array(body) }) });
    const text = await r.text();
    if ((await hooks.after?.(c, r.status)) === 'drop') return res.destroy();
    if (!res.destroyed) res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(text);
  });
  return { ...s, calls, hooks, count: (path: string) => calls.filter((x) => x.startsWith(path)).length };
}

/** A signed start record of a stream, as `goLive` makes them, with whatever is in `o`; and its hash. */
export function liveStart(o: Partial<LiveStart> = {}, creator: CreatorKeys = generateCreatorKeys()) {
  const body: LiveStart = { version: 1, type: 'live-start', streamId: randomBytes(16).toString('hex'), title: 'on air', creator: creator.publicKey, keyServer: 'http://127.0.0.1:1', unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 1, price: 1, ...o };
  const raw = Buffer.from(JSON.stringify({ body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) }));
  return { body, creator, raw, sha256: sha(raw) };
}
