/**
 * A site's side of the external wallet (vault/vault.ts): open it as a popup,
 * wait until it says it is ready, send one request to its exact origin, and
 * take the one reply that comes from that window and origin.
 */
export type VaultReply = { ok: true; token?: string; amount?: number } | { ok: false; error: string };

export function vaultRequest(vaultUrl: string, req: { type: 'allowance'; amount: number; purpose: string } | { type: 'deposit'; token: string }, timeoutMs = 180_000): Promise<VaultReply> {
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
      else if (m.type === 'ppk-vault-reply' && m.id === id) (tell('ppk-vault-got'), done(m.ok ? { ok: true, token: m.token, amount: m.amount } : { ok: false, error: m.error ?? 'refused' }));
    };
    window.addEventListener('message', onMessage);
    const timer = setTimeout(() => (tell('ppk-vault-gone'), done({ ok: false, error: 'the wallet did not answer' })), timeoutMs);
    const watch = setInterval(() => w.closed && done({ ok: false, error: 'the wallet window was closed' }), 500);
  });
}
