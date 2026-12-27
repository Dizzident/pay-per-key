/** What the programs here have in common that run servers together (tube-demo.ts, start.ts). */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchGatewayPins, type PinnedKey } from '../lib/ohttp.ts';
import { relayHttpUrl } from '../tube/nostr-ohttp.ts';
import { answersOk, probe } from './probe.ts';

/** Each probe of a service's ready URL gives up after this: a process that takes the connection and never answers must not hang the program. */
const PROBE_MS = 2000;

/** Programs of their own, ended with this one. */
export class Services {
  private readonly children: ChildProcess[] = [];
  constructor() {
    process.on('exit', () => this.stop());
  }
  stop() {
    for (const c of this.children) c.kill();
  }

  /** Start `script` (beside this file), and wait until `ready` answers. */
  async start(name: string, script: string, args: string[], ready: string) {
    // Something already answering here (a copy left by an earlier run) would pass the ready check
    // below while our child dies on EADDRINUSE: we would then run someone else's old service.
    // Something that takes the connection and never answers holds the port just the same.
    const there = await probe(ready, PROBE_MS);
    if (there === 'answers') throw new Error(`${name}: ${ready} already answers (a copy left running earlier?); stop it first`);
    if (there === 'silent') throw new Error(`${name}: something holds ${ready} and does not answer within ${PROBE_MS} ms; stop it first`);
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL(script, import.meta.url)), ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
    this.children.push(child);
    for (let i = 0; i < 100; i++) {
      if (await answersOk(ready, PROBE_MS)) return;
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${name} did not start`);
  }
}

export interface Ohttp {
  relay: string;
  gateways: Record<string, string>;
  keys: Record<string, PinnedKey[]>;
}

/**
 * Network privacy (GAPS V1, D9): an Oblivious HTTP relay, in its own process as an independent operator would run it, and
 * a gateway in front of each mint (Nutshell serves none itself) and of each Nostr relay. Key servers, mirrors and seeders
 * serve their own gateways. Viewers' requests reach them through the relay, so none of them sees a viewer's address, and
 * the relay sees no request.
 */
export async function startOhttp(s: Services, o: { dir: string; mints: string[]; nostrRelays: string[]; ports: { relay: number; mints: number; nostr: number }; openStats?: boolean }): Promise<Ohttp> {
  await mkdir(o.dir, { recursive: true });
  const relay = `http://127.0.0.1:${o.ports.relay}`;
  await s.start('OHTTP relay', './ohttp-relay.ts', ['--port', String(o.ports.relay), ...(o.openStats ? ['--open-stats'] : [])], `${relay}/stats`);
  const gateways: Record<string, string> = {};
  const at = (port: number) => `http://127.0.0.1:${port}/.well-known/ohttp-gateway`;
  for (const [i, m] of o.mints.entries()) {
    const port = o.ports.mints + i;
    await s.start(`OHTTP gateway for ${m}`, './ohttp-gateway.ts', ['--target', m, '--port', String(port), '--key-file', join(o.dir, `mint-gateway-${i + 1}.key`)], at(port));
    gateways[new URL(m).origin] = at(port);
  }
  // A gateway beside each Nostr relay (src/tube/nostr-gateway.ts), run by that relay's operator, never by the OHTTP
  // relay's: viewers read and post through the OHTTP relay, so no Nostr relay sees their address. The relays speak only
  // WebSocket; the gateway runs each request over one of its own. Sites pin these gateways' keys in config.json.
  for (const [i, r] of o.nostrRelays.entries()) {
    const port = o.ports.nostr + i;
    await s.start(`Nostr gateway for ${r}`, './nostr-gateway.ts', ['--relay', r, '--port', String(port), '--key-file', join(o.dir, `nostr-gateway-${i + 1}.key`)], at(port));
    gateways[new URL(relayHttpUrl(r)).origin] = at(port);
  }
  // The gateways' keys, pinned for the wallet page (sites pin theirs, and their mirrors', in config.json).
  const keys: Record<string, PinnedKey[]> = {};
  for (const g of Object.values(gateways)) keys[g] = await fetchGatewayPins(g);
  return { relay, gateways, keys };
}

/** The viewer's wallet on its own origin (V5): sites ask it for money; it never runs their code. Its gateways' keys are read again every ten minutes. */
export async function startWalletPage(o: { appDir: string; port: number; mint: string; ohttp?: Ohttp }): Promise<{ url: string; close: () => void }> {
  const config = () => JSON.stringify({ mint: o.mint, ...(o.ohttp ? { ohttp: o.ohttp } : {}) });
  // (Also as a file: the pages may be served by something else.)
  await writeFile(join(o.appDir, 'config.json'), config());
  const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json' };
  const server = createServer(async (req, res) => {
    const path = URL.canParse(req.url ?? '/', 'http://x') ? new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/$/, '/index.html') : '';
    const file = /^\/[a-z.-]+$/.test(path) ? join(o.appDir, path.slice(1)) : '';
    const body = path === '/config.json' ? config() : file ? await readFile(file).catch(() => undefined) : undefined;
    res.writeHead(body ? 200 : 404, { 'Content-Type': types[extname(path)] ?? 'text/plain', 'Cache-Control': 'no-store' });
    res.end(body ?? 'not found');
  });
  await new Promise<void>((r, no) => server.once('error', no).listen(o.port, '127.0.0.1', r));
  const { ohttp } = o;
  const timer = ohttp && setInterval(() => void Promise.all(Object.values(ohttp.gateways).map(async (g) => (ohttp.keys[g] = await fetchGatewayPins(g).catch(() => ohttp.keys[g]!)))).catch(() => undefined), 600_000).unref();
  return { url: `http://127.0.0.1:${o.port}`, close: () => (clearInterval(timer), void server.close()) };
}
