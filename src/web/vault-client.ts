/**
 * A site's side of the external wallet (vault/vault.ts): open it as a popup,
 * wait until it says it is ready, send one request to its exact origin, and
 * take the one reply that comes from that window and origin.
 *
 * Money it gives is stored here before the wallet is told "got it" (the wallet
 * then forgets it), and redeemed after: now, or a little later, or at the next
 * visit, until the mint has taken it or says that it is spent.
 */
import type { TakeBack } from '../lib/viewer-wallet.ts';

export type VaultReply = { ok: true; token?: string; amount?: number } | { ok: false; error: string };

export function vaultRequest(vaultUrl: string, req: { type: 'allowance'; amount: number; purpose: string } | { type: 'deposit'; token: string }, timeoutMs = 180_000, /** Stores the money; if it throws, the wallet is not told, and takes it back. */ keep?: (token: string) => void): Promise<VaultReply> {
  const origin = new URL(vaultUrl).origin;
  const w = window.open(`${vaultUrl.replace(/\/$/, '')}/#popup`, 'ppk-vault', 'popup,width=460,height=640');
  if (!w) return Promise.resolve({ ok: false, error: 'the browser blocked the wallet window' });
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    /** Tell the wallet: the money is here, or nobody waits for it any more (it then takes it back). */
    const tell = (type: 'ppk-vault-got' | 'ppk-vault-gone') => {
      try {
        w.postMessage({ type, id }, origin);
      } catch {}
    };
    const done = (r: VaultReply) => {
      clearTimeout(timer);
      clearInterval(watch);
      window.removeEventListener('message', onMessage);
      resolve(r);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== w || e.origin !== origin || typeof e.data !== 'object' || !e.data) return;
      const m = e.data as { type?: string; id?: string; ok?: boolean; token?: string; amount?: number; error?: string };
      if (m.type === 'ppk-vault-ready') w.postMessage({ ...req, id }, origin);
      else if (m.type === 'ppk-vault-reply' && m.id === id) {
        try {
          if (m.ok && m.token) keep?.(m.token);
        } catch {
          return done({ ok: false, error: 'this browser has no room to store it: it goes back to your wallet' });
        }
        tell('ppk-vault-got');
        done(m.ok ? { ok: true, token: m.token, amount: m.amount } : { ok: false, error: m.error ?? 'refused' });
      }
    };
    window.addEventListener('message', onMessage);
    const timer = setTimeout(() => (tell('ppk-vault-gone'), done({ ok: false, error: 'the wallet did not answer' })), timeoutMs);
    const watch = setInterval(() => w.closed && done({ ok: false, error: 'the wallet window was closed' }), 500);
  });
}

const KEPT = 'ppk-from-wallet:';
/** Redeeming at the mint now (by entry), so that no entry is tried twice at once. */
const underWay = new Map<string, Promise<number>>();
type Pocket = { takeBack(token: string): Promise<TakeBack> };

/** Ask the external wallet for money and redeem it. Throws what to tell the viewer; money that is here but not redeemed yet is tried again. */
export async function takeFromVault(vaultUrl: string, req: { amount: number; purpose: string }, wallet: Pocket, changed: () => void = () => {}): Promise<number> {
  const key = KEPT + crypto.randomUUID();
  const r = await vaultRequest(vaultUrl, { type: 'allowance', ...req }, undefined, (token) => localStorage.setItem(key, token));
  if (!r.ok || !r.token) throw new Error(`Your wallet gave nothing: ${r.ok ? 'no token' : r.error}`);
  const got = await redeemKept(key, wallet);
  if (got > 0) return got;
  if (localStorage.getItem(key) === null) throw new Error('What your wallet gave was spent already');
  retry(wallet, changed);
  throw new Error(`Your wallet gave ${r.amount ?? req.amount}, but the mint has not taken it in yet: it is kept on this device and tried again by itself`);
}

/** 0: the mint did not take it in (it stays, unless it is spent). */
function redeemKept(key: string, wallet: Pocket): Promise<number> {
  const going = underWay.get(key);
  if (going) return going;
  const run = (async () => {
    const token = localStorage.getItem(key);
    if (!token) return 0;
    const r = await wallet.takeBack(token).catch((): TakeBack => ({ unsure: 'no answer' }));
    // (Spent: by an earlier try whose answer was lost, which the wallet settles by itself, or by whoever had it before.)
    if ('back' in r || 'spent' in r) localStorage.removeItem(key);
    return 'back' in r ? (r.back ?? 0) : 0;
  })().finally(() => underWay.delete(key));
  underWay.set(key, run);
  return run;
}

/** Redeem what an earlier try or visit left. Returns what came in. */
export async function redeemAllKept(wallet: Pocket): Promise<number> {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((k): k is string => !!k?.startsWith(KEPT));
  let got = 0;
  for (const k of keys) got += await redeemKept(k, wallet);
  return got;
}

/** Again after 2, 10, 30, 60 and 120 s; then at the next visit. */
function retry(wallet: Pocket, changed: () => void, k = 0) {
  const ms = [2_000, 10_000, 30_000, 60_000, 120_000][k];
  if (ms === undefined) return;
  const timer = setTimeout(() => void redeemAllKept(wallet).then((got) => (got ? changed() : retry(wallet, changed, k + 1))), ms);
  (timer as { unref?: () => void }).unref?.();
}
