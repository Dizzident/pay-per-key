/** Shared by test/review12-*.test.ts (REVIEW12.md). */
import { deriveKeysetId } from '@cashu/cashu-ts';
import { Cleanup, MINT, bodyOf, listen, sleep } from './reviewret-lib.ts';
import type { Answer } from './maxreview3-lib.ts';

/**
 * A mint of its own, as far as anyone can tell: the test mint is behind it, but its keyset has another id (as in
 * maxreview6-lib.ts), and it knows no other mint's ecash. `instead` may answer in its place; its keysets take `slowKeysMs`.
 */
export async function ownMint(clean: Cleanup, n = 1) {
  const real = (await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; unit: string; input_fee_ppk: number; keys: Record<string, string> }[] };
  const behind = real.keysets.find((k) => k.unit === 'sat')!;
  const final_expiry = 4_102_444_800 + n;
  const mine = { ...behind, final_expiry, id: deriveKeysetId(behind.keys, { unit: 'sat', input_fee_ppk: behind.input_fee_ppk, expiry: final_expiry, versionByte: 1 }) };
  /** An id that the mint behind does not know: what is of its own keyset is another mint's ecash here. */
  const unknown = behind.id.slice(0, -2) + (behind.id.endsWith('00') ? '11' : '00');
  const s = { instead: undefined as ((path: string) => Answer | undefined) | undefined, swaps: 0, slowKeysMs: 0, keyset: mine.id };
  const h = await listen(async (req, res) => {
    const body = (await bodyOf(req)).toString();
    const path = req.url ?? '/';
    if (path === '/v1/swap') s.swaps++;
    const answer = (status: number, text: string) => res.writeHead(status, { 'Content-Type': text.startsWith('<') ? 'text/html' : 'application/json' }).end(text);
    const instead = s.instead?.(path);
    if (instead) return answer(...instead);
    if (path.startsWith('/v1/key')) await sleep(s.slowKeysMs);
    const { keys: _, ...info } = mine;
    if (path === '/v1/keysets') return answer(200, JSON.stringify({ keysets: [{ ...info, active: true }] }));
    if (path === '/v1/keys' || path === `/v1/keys/${mine.id}`) return answer(200, JSON.stringify({ keysets: [{ ...mine, active: true }] }));
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body: body.replaceAll(behind.id, unknown).replaceAll(mine.id, behind.id) }) });
    answer(r.status, (await r.text()).replaceAll(behind.id, mine.id));
  });
  clean.add(h.close);
  return Object.assign(s, { url: h.url });
}
