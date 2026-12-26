/** Shared by test/maxreview6-*.test.ts (MAXREVIEW3.md). */
import { deriveKeysetId } from '@cashu/cashu-ts';
import { MINT, bodyOf, listen } from './reviewret-lib.ts';
import type { Answer } from './maxreview3-lib.ts';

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
  const s = { rotated: false, refused: 0, instead: undefined as ((path: string) => Answer | undefined) | undefined, asked: {} as Record<string, number>, old: old.id, next: next.id };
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
    answer(r.status, body.includes(next.id) && outputs.length ? text.replaceAll(old.id, next.id) : text);
  });
  return Object.assign(s, { url: h.url, close: h.close });
}
