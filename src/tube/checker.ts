/**
 * A checker (docs/BACKUPS.md, "Checkers"): someone a creator asks to look
 * after a backup while the creator is away. It asks each host for random
 * chunks, checks them against the piece's Merkle root, and after a passed
 * check hands the host its pay for the period, a voucher only that host can
 * spend (lib/voucher.ts). The creator hears later what it saw.
 *
 * What it is given: hosts' addresses, pieces' hashes and roots, vouchers.
 * Not: which video, whose, or the keys the pieces are encrypted under. So it
 * can neither read a piece nor help a host fake one, spend the pay, or
 * repair. What it can do: lie in its report (the creator looks again), hand
 * over vouchers unearned, or do nothing (so give each piece to two).
 *
 * A checker is optional. It learns that these pieces belong together, and
 * the address of whoever hires it, unless they come by an OHTTP relay.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readIfThere } from '../lib/file-store.ts';
import { attachOhttpGateway } from '../lib/ohttp-gateway.ts';
import { challengeHost, type HostCheck } from './backup.ts';

export interface CheckerPiece {
  url: string;
  sha256: string;
  root: string;
  size: number;
  chunkSize: number;
  everySec: number;
  /** One per period, each to be handed over after a passed check, not before `due` (ms). */
  pay: { due: number; proofs: string[]; /** Goes with it (lib/voucher.ts). */ salt: string }[];
}
export interface CheckerJob {
  /** Made by the creator: whoever has it can read and end the job. */
  token: string;
  /** Unix seconds. */
  until: number;
  pieces: CheckerPiece[];
}
export interface CheckerReport {
  pieces: { url: string; sha256: string; checks: number; failed: number; paid: number; last?: HostCheck; lastOk?: number; failures: { at: number; result: HostCheck }[] }[];
}

interface Held extends Omit<CheckerJob, 'token'> {
  /** The token's hash: a stolen state file does not give the jobs' tokens. */
  id: string;
  seen: { next: number; checks: number; failed: number; paid: number; last?: HostCheck; lastOk?: number; failures: { at: number; result: HostCheck }[] }[];
}

export interface CheckerOptions {
  name: string;
  dir: string;
  port?: number;
  host?: string;
  /**
   * May this address be asked? Without this, anyone could point the checker
   * at addresses of theirs, or inside its own network. Normally: storage
   * hosts that announce themselves on the relays.
   */
  allow: (url: string) => boolean | Promise<boolean>;
  maxJobs?: number;
  tickMs?: number;
  ohttp?: boolean;
  log?: (m: string) => void;
}

const HEX = /^[0-9a-f]{64}$/;
const idOf = (token: string) => createHash('sha256').update(token).digest('hex');
const int = (x: unknown, min: number, max: number) => Number.isSafeInteger(x) && (x as number) >= min && (x as number) <= max;

function wrong(j: CheckerJob): string | undefined {
  if (typeof j?.token !== 'string' || !HEX.test(j.token)) return 'bad token';
  const now = Date.now() / 1000;
  if (!(j.until > now && j.until < now + 400 * 86_400)) return 'a job must end within 400 days';
  if (!Array.isArray(j.pieces) || !j.pieces.length || j.pieces.length > 64) return '1 to 64 pieces';
  for (const p of j.pieces) {
    if (typeof p?.url !== 'string' || !HEX.test(p.sha256) || !HEX.test(p.root) || !int(p.size, 1, 2 ** 40) || !int(p.chunkSize, 1024, 65_536) || !int(p.everySec, 1, 400 * 86_400)) return 'bad piece';
    if (!Array.isArray(p.pay) || p.pay.length > 400 || p.pay.some((v) => !(v?.due > 0) || !HEX.test(v.salt) || !Array.isArray(v.proofs) || !v.proofs.length || v.proofs.length > 64 || v.proofs.some((x) => typeof x !== 'string'))) return 'bad pay';
  }
  return undefined;
}

export async function startChecker(o: CheckerOptions) {
  const log = o.log ?? (() => undefined);
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  const file = join(o.dir, 'jobs.json');
  const jobs = new Map<string, Held>((JSON.parse((await readIfThere(file)) ?? '[]') as Held[]).map((j) => [j.id, j]));
  let writing = Promise.resolve();
  const save = () =>
    (writing = writing.catch(() => undefined).then(async () => {
      await writeFile(`${file}.new`, JSON.stringify([...jobs.values()]), { mode: 0o600 });
      await rename(`${file}.new`, file);
    }));

  async function look(j: Held, i: number) {
    const p = j.pieces[i]!;
    const s = j.seen[i]!;
    const every = p.everySec * 1000;
    const r = (await o.allow(p.url)) ? await challengeHost(p.url, p, p.chunkSize, 16, Math.min(30_000, every / 2)) : 'unreachable';
    s.checks++;
    s.last = r;
    // Not reached, or not paid: again within the hour, as hosts delete what nobody pays for.
    const soon = Date.now() + Math.min(3_600_000, every / 8);
    s.next = r === 'unreachable' ? soon : Date.now() + every;
    if (r !== 'ok') {
      s.failed++;
      s.failures = [...s.failures.slice(-99), { at: Date.now(), result: r }];
      return;
    }
    s.lastOk = Date.now();
    const v = p.pay[0];
    if (v && v.due <= Date.now()) {
      const res = await fetch(`${p.url}/storage/${p.sha256}/voucher`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proofs: v.proofs, salt: v.salt }), signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
      await res?.body?.cancel().catch(() => undefined);
      // (A refusal is final: spent already, or not good. No answer, or a busy host: the same one again.)
      if (!res || res.status >= 500) s.next = soon;
      else {
        p.pay.shift();
        if (res.ok) s.paid++;
      }
    }
    if (p.pay[0]) s.next = Math.min(s.next, Math.max(p.pay[0].due, Date.now() + 1000));
  }

  let ticking: Promise<void> | undefined;
  /** Look at every host whose turn it is; end the jobs that are over. */
  const tick = () =>
    (ticking ??= (async () => {
      const now = Date.now();
      let changed = false;
      // (Kept a month past their end, for a creator who comes back late.)
      for (const j of jobs.values()) if (j.until * 1000 + 30 * 86_400_000 < now) changed = jobs.delete(j.id) || changed;
      const due = [...jobs.values()].filter((j) => j.until * 1000 > now).flatMap((j) => j.pieces.map((_, i) => [j, i] as const).filter(([, i]) => j.seen[i]!.next <= now));
      await Promise.all(Array.from({ length: Math.min(16, due.length) }, async () => { for (let x = due.shift(); x; x = due.shift()) await look(...x); changed = true; }));
      if (changed) await save();
    })().finally(() => (ticking = undefined)));

  const report = (j: Held): CheckerReport => ({ pieces: j.pieces.map((p, i) => { const { next: _, ...s } = j.seen[i]!; return { url: p.url, sha256: p.sha256, ...s }; }) });
  const body = async (req: IncomingMessage, max: number) => {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const b of req) {
      size += (b as Buffer).length;
      if (size > max) throw new Error('too large');
      parts.push(b as Buffer);
    }
    return Buffer.concat(parts).toString();
  };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/checker/info' && req.method === 'GET') return json(200, { name: o.name, room: jobs.size < (o.maxJobs ?? 1000) });
    if (path !== '/checker/job') return json(404, { error: 'not found' });
    if (req.method === 'PUT') {
      let j: CheckerJob;
      try {
        j = JSON.parse(await body(req, 8 << 20)) as CheckerJob;
      } catch {
        return json(400, { error: 'expected a job as JSON, 8 MB at most' });
      }
      const why = wrong(j);
      if (why) return json(400, { error: why });
      const id = idOf(j.token);
      if (jobs.has(id)) return json(200, { pieces: jobs.get(id)!.pieces.length }); // the same job again: its answer was lost
      if (jobs.size >= (o.maxJobs ?? 1000)) return json(503, { error: 'no room for more jobs' });
      for (const p of j.pieces) if (!(await o.allow(p.url))) return json(400, { error: 'one of the hosts is not a storage host this checker knows' });
      jobs.set(id, {
        id, until: j.until,
        pieces: j.pieces.map((p) => ({ url: p.url, sha256: p.sha256, root: p.root, size: p.size, chunkSize: p.chunkSize, everySec: p.everySec, pay: p.pay.map((v) => ({ due: v.due, proofs: v.proofs, salt: v.salt })) })),
        seen: j.pieces.map((p) => ({ next: Math.min(Date.now() + p.everySec * 1000, p.pay[0]?.due ?? Infinity), checks: 0, failed: 0, paid: 0, failures: [] })),
      });
      await save();
      log(`${o.name}: a job of ${j.pieces.length} pieces until ${new Date(j.until * 1000).toISOString()}`);
      return json(200, { pieces: j.pieces.length });
    }
    const j = jobs.get(idOf(/^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1] ?? ''));
    if (!j) return json(404, { error: 'no such job' });
    if (req.method === 'DELETE') {
      jobs.delete(j.id);
      await ticking; // (a look under way ends first: its result is in the report)
      await save();
    } else if (req.method !== 'GET') return json(405, { error: 'GET, PUT or DELETE' });
    return json(200, report(j));
  }

  const server = createServer((req, res) =>
    void handle(req, res).catch((e: Error) => {
      log(`${o.name}: ${e.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }),
  );
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  if (o.ohttp !== false) await attachOhttpGateway(server, { keyFile: join(o.dir, 'ohttp-gateway.key') });
  const timer = setInterval(() => void tick().catch((e: Error) => log(`${o.name}: ${e.message}`)), o.tickMs ?? 5_000);
  timer.unref();
  const url = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  log(`${o.name}: backup checker at ${url}`);
  return {
    url,
    tick,
    jobs: () => jobs.size,
    close: async () => {
      clearInterval(timer);
      await ticking?.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
