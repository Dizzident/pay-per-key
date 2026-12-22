/**
 * The regtest Lightning network from `npm run regtest:up` (scripts/regtest.sh),
 * seen from tests: two Nutshell mints on two LND nodes, and a small LND REST
 * client to pay invoices and make hold invoices. Test-only; nothing here
 * leaves 127.0.0.1.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { fileURLToPath } from 'node:url';

export const REGTEST_A = process.env.PPK_REGTEST_MINT_A ?? 'http://127.0.0.1:3350';
export const REGTEST_B = process.env.PPK_REGTEST_MINT_B ?? 'http://127.0.0.1:3351';
const DIR = process.env.PPK_REGTEST_DIR ?? fileURLToPath(new URL('../../out/regtest', import.meta.url));
export type Node = 'a' | 'b';
const PORT: Record<Node, number> = { a: 18081, b: 18082 };
/** Which node backs each mint, and so which node should pay its invoices (the other one). */
export const nodeOf = (mint: string): Node | undefined => (mint.replace(/\/$/, '') === REGTEST_A ? 'a' : mint.replace(/\/$/, '') === REGTEST_B ? 'b' : undefined);
export const other = (n: Node): Node => (n === 'a' ? 'b' : 'a');

/** Is the regtest network up (both mints answer, credentials present)? */
export async function regtestUp(): Promise<boolean> {
  try {
    creds('a');
    creds('b');
  } catch {
    return false;
  }
  const ok = async (u: string) => fetch(`${u}/v1/info`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  return (await ok(REGTEST_A)) && (await ok(REGTEST_B)) && (await lnd('a', 'GET', '/v1/getinfo').then(() => true, () => false));
}

function creds(n: Node) {
  return { ca: readFileSync(`${DIR}/lnd-${n}/tls.cert`), macaroon: readFileSync(`${DIR}/lnd-${n}/admin.macaroon`).toString('hex') };
}

/**
 * One LND REST call. Streaming endpoints answer newline-delimited JSON; with
 * `until`, lines are read until one satisfies it (or the stream ends).
 */
export function lnd<T = any>(n: Node, method: string, path: string, body?: unknown, until?: (line: any) => boolean): Promise<T> {
  const { ca, macaroon } = creds(n);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT[n], path, method, ca, servername: 'localhost', headers: { 'Grpc-Metadata-macaroon': macaroon, 'Content-Type': 'application/json' } }, (res) => {
      let buf = '';
      let last: any;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        if (!until) return;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          last = JSON.parse(line);
          if (until(last)) {
            res.destroy();
            return resolve(last);
          }
        }
      });
      res.on('end', () => {
        if (until) return buf.trim() ? resolve(JSON.parse(buf)) : resolve(last);
        const json = buf ? JSON.parse(buf) : {};
        if ((res.statusCode ?? 500) >= 400) reject(new Error(`lnd-${n} ${path}: ${res.statusCode} ${json.message ?? buf}`));
        else resolve(json);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** Pay a bolt11 invoice from node `n`; resolves with LND's final payment record. */
export async function payFrom(n: Node, bolt11: string): Promise<{ status: string; fee_sat: string; failure_reason?: string }> {
  const line = await lnd(n, 'POST', '/v2/router/send', { payment_request: bolt11, timeout_seconds: 30, fee_limit_sat: '100', no_inflight_updates: true }, (l) => !!l.result?.status && l.result.status !== 'IN_FLIGHT');
  if (line?.error) throw new Error(`lnd-${n} payment: ${line.error.message}`);
  return line.result;
}

/** A hold invoice on node `n`: payments to it stay in flight until settled or cancelled. */
export async function holdInvoice(n: Node, sats: number) {
  const preimage = randomBytes(32);
  const hash = createHash('sha256').update(preimage).digest();
  const r = await lnd<{ payment_request: string }>(n, 'POST', '/v2/invoices/hodl', { hash: hash.toString('base64'), value: String(sats), expiry: '3600' });
  return {
    bolt11: r.payment_request,
    state: async () => (await lnd<{ state: string }>(n, 'GET', `/v1/invoice/${hash.toString('hex')}`)).state,
    settle: () => lnd(n, 'POST', '/v2/invoices/settle', { preimage: preimage.toString('base64') }),
    cancel: () => lnd(n, 'POST', '/v2/invoices/cancel', { payment_hash: hash.toString('base64') }),
  };
}

/** Node `n`'s side of its channels, in sat. */
export async function channelBalance(n: Node): Promise<number> {
  const r = await lnd<{ local_balance?: { sat: string } }>(n, 'GET', '/v1/balance/channels');
  return Number(r.local_balance?.sat ?? 0);
}

/** Pay a mint's quote invoice from the node that does not back that mint (a viewer topping up over Lightning). */
export async function payMintInvoice(mint: string, bolt11: string) {
  const n = nodeOf(mint);
  if (!n) throw new Error(`${mint} is not a regtest mint`);
  const r = await payFrom(other(n), bolt11);
  if (r.status !== 'SUCCEEDED') throw new Error(`paying ${mint}'s invoice failed: ${r.failure_reason}`);
  return r;
}
