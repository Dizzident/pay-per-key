/** Shared by test/maxreview10-late*.test.ts (MAXREVIEW3.md, finding 32): a mint that carries out a swap after its caller has given up. */
import { hashToCurve, type Proof } from '@cashu/cashu-ts';
import type { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { FROM_A_PROXY, type Answer } from './maxreview3-lib.ts';
import { MINT, bodyOf, listen, type Cleanup } from './reviewret-lib.ts';

const Y = (secret: string) => hashToCurve(new TextEncoder().encode(secret)).toHex(true);

/**
 * What becomes of the next swap:
 * - `at work`: the line to its sender breaks, and the mint is at it until `go()`. Meanwhile its inputs are PENDING, and
 *   every swap with one of them is answered `meanwhile`;
 * - `on its way`: its sender hears 504 from a gateway (or from an overloaded mint's server), and the mint begins with it
 *   at `go()` only. Meanwhile it knows nothing of it, and takes other swaps with its inputs. `silent`: the same request
 *   sent again is answered 504 too;
 * - `between two questions`: as `at work`, but the mint is through right after it has said that nothing is signed
 *   (NUT-09), and before it is asked which proofs are spent (NUT-07).
 */
export type Fate = 'at work' | 'on its way' | 'between two questions';
export const PENDING: Answer = [400, '{"detail":"proofs are pending.","code":11002}'];
/** Nutshell's answer to any fault of its own, a locked database for one. */
export const LOCKED_DB: Answer = [400, '{"detail":"database is locked","code":0}'];
export const LIMITED: Answer = [429, '{"detail":"Rate limit exceeded."}'];

/** The test mint, reached through a proxy. `path`: swaps, unless set. `nut19: false`: a mint that keeps no answers, so that cashu-ts sends nothing twice. */
export async function slowMint(clean: Cleanup, o: { nut19?: boolean } = {}) {
  const s = {
    url: '',
    next: undefined as Fate | undefined,
    path: '/v1/swap',
    /** Only a swap with an input like this. */
    which: (_secret: string): boolean => true,
    meanwhile: PENDING,
    silent: false,
    /** Swaps the mint carried out after their sender had given up; how often it was asked for the same meanwhile. */
    done: 0,
    turnedAway: 0,
    /** The one that is held goes on now. */
    go: async (): Promise<void> => void (await held?.run()),
    get holding() {
      return !!held;
    },
  };
  let held: { how: Fate; body: string; ys: Set<string>; run: () => Promise<void> } | undefined;
  const h = await listen(async (req, res) => {
    const [path, body] = [req.url ?? '/', (await bodyOf(req)).toString()];
    const answer = (status: number, text: string) => void res.writeHead(status, { 'Content-Type': text.startsWith('<') ? 'text/html' : 'application/json' }).end(text);
    const real = async () => {
      const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
      return { status: r.status, text: await r.text() };
    };
    const inputs = body ? ((JSON.parse(body) as { inputs?: { secret: string }[] }).inputs ?? []) : [];
    if (inputs.length && (path === '/v1/swap' || path === s.path)) {
      const ys = inputs.map((p) => Y(p.secret));
      if (held && ys.some((y) => held!.ys.has(y)) && (held.how !== 'on its way' || (s.silent && body === held.body))) {
        s.turnedAway++;
        return held.how === 'on its way' ? answer(504, FROM_A_PROXY) : answer(...s.meanwhile);
      }
      if (s.next && path === s.path && inputs.some((p) => s.which(p.secret))) {
        const how = s.next;
        s.next = undefined;
        let once: Promise<void> | undefined;
        const run = () => (once ??= real().then(({ status }) => void (status === 200 && s.done++, (held = undefined))));
        held = { how, body, ys: new Set(ys), run };
        return how === 'on its way' ? answer(504, FROM_A_PROXY) : void req.socket.destroy();
      }
    }
    const { status, text } = await real();
    if (path === '/v1/info' && o.nut19 === false) {
      const { nuts, ...info } = JSON.parse(text) as { nuts: Record<string, unknown> };
      delete nuts['19'];
      return answer(status, JSON.stringify({ ...info, nuts }));
    }
    if (path === '/v1/restore' && held?.how === 'between two questions') await held.run(); // (its answer is from before)
    if (path === '/v1/checkstate' && status === 200 && held && held.how !== 'on its way') {
      const x = JSON.parse(text) as { states: { Y: string; state: string }[] };
      return answer(200, JSON.stringify({ ...x, states: x.states.map((y) => (held!.ys.has(y.Y) ? { ...y, state: 'PENDING' } : y)) }));
    }
    answer(status, text);
  });
  clean.add(h.close);
  s.url = h.url;
  return s;
}

/** What a wallet holds that is still good at the mint (a wallet that has forgotten a swap shows more). */
export async function good(w: ViewerWallet): Promise<number> {
  const { proofs } = w as unknown as { proofs: Proof[] };
  const states = await w.wallet.checkProofsStates(proofs);
  return proofs.reduce((t, p, i) => t + (states[i]!.state === 'UNSPENT' ? p.amount.toNumber() : 0), 0);
}
