/**
 * Work in flight in a service (key server, watchtower, seeder, search node),
 * so that its close() can stop taking new work and wait for everything
 * started before its state db closes. A service shutting down mid-write
 * must not lose money that reached the mint but not the db, nor half-write
 * it; and a write to a closed db must not surface as an unhandled rejection.
 *
 * - `serve`: a request listener that answers 503 once stopping, and counts
 *   every other request in flight until its handler is done (whether or not
 *   its client is still there: a closed connection does not stop a handler).
 * - `job`: a timer's work: skipped once stopping, and while the last run of
 *   it still goes on; counted in flight, its error logged, never a rejection.
 * - `track`: any other promise close() must wait for.
 * - `drain`: resolves once nothing is in flight, including work started by
 *   work that was in flight.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export class InFlight {
  private readonly running = new Set<Promise<unknown>>();
  private stopping_ = false;

  constructor(private readonly log: (m: string) => void = () => {}) {}

  /** True once stop() was called: no new work is taken. */
  get stopping() {
    return this.stopping_;
  }

  /** Take no new work from now on (requests: 503; jobs: skipped). */
  stop() {
    this.stopping_ = true;
  }

  /** Count `p` in flight until it settles. Returns `p`. */
  track<T>(p: Promise<T>): Promise<T> {
    this.running.add(p);
    const done = () => void this.running.delete(p);
    p.then(done, done);
    return p;
  }

  /** A timer's work, as a callback: skipped once stopping, or while its last run goes on; in flight until done; errors logged. */
  job(what: string, fn: () => Promise<unknown>): () => void {
    let running = false;
    return () => {
      if (this.stopping_ || running) return;
      running = true;
      void this.track((async () => fn())()) // (what fails at once is caught too)
        .catch((e: Error) => this.log(`error: ${what}: ${e?.message ?? e}`))
        .finally(() => (running = false));
    };
  }

  /** A request listener: 503 once stopping; otherwise `handler`, in flight until done, an error answered 500. */
  serve(handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>, headers: Record<string, string> = {}) {
    return (req: IncomingMessage, res: ServerResponse) => {
      if (this.stopping_) {
        res.writeHead(503, { ...headers, 'Content-Type': 'text/plain', 'Retry-After': '10', Connection: 'close' }).end('shutting down');
        return;
      }
      void this.track(
        handler(req, res).catch((e: Error) => {
          this.log(`error: ${e?.message ?? e}`);
          if (!res.headersSent) res.writeHead(500, headers);
          res.end();
        }),
      );
    };
  }

  /** Resolves once nothing is in flight (work started meanwhile included). */
  async drain(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }
}

/**
 * After server.close() (`listening`: its callback) and once nothing is in
 * flight: let the answers already written reach their clients, closing each
 * connection as it goes idle; after `graceMs`, close what is left.
 */
export async function endConnections(server: Server, listening: Promise<void>, graceMs = 2000): Promise<void> {
  const until = Date.now() + graceMs;
  for (;;) {
    server.closeIdleConnections();
    const done = await Promise.race([listening.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 25))]);
    if (done) return;
    if (Date.now() > until) {
      server.closeAllConnections();
      return listening;
    }
  }
}
