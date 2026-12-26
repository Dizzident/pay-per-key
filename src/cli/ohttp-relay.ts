/**
 * An Oblivious HTTP relay (lib/ohttp-relay.ts) in its own process: in the
 * demo it stands for an independent relay operator. It must never be run by
 * the operator of a gateway it relays to.
 *
 *   tsx src/cli/ohttp-relay.ts [--port 7501] [--host 127.0.0.1] [--open-stats]
 */
import { parseArgs } from 'node:util';
import { startOhttpRelay } from '../lib/ohttp-relay.ts';

const { values: a } = parseArgs({ options: { port: { type: 'string', default: '7501' }, host: { type: 'string', default: '127.0.0.1' }, 'hop-delay-ms': { type: 'string' }, 'open-stats': { type: 'boolean', default: false } } });
// --hop-delay-ms is for benchmarks only: it emulates the network between the relay and the gateways.
const relay = await startOhttpRelay({ port: Number(a.port), host: a.host, hopDelayMs: Number(a['hop-delay-ms'] ?? 0), openStats: a['open-stats'] });
console.log(`OHTTP relay on ${relay.url} (sees addresses, never requests; keeps no logs)`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void relay.close().then(() => process.exit(0)));
