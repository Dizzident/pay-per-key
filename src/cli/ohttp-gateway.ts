/**
 * A standalone Oblivious HTTP gateway (lib/ohttp-gateway.ts) for a target
 * that cannot serve one itself, such as a Cashu mint. Whoever runs it reads
 * every request, so it belongs to the target's operator, never to the relay's.
 *
 *   tsx src/cli/ohttp-gateway.ts --target http://127.0.0.1:3338 [--port 7502] [--key-file f]
 */
import { parseArgs } from 'node:util';
import { startOhttpGateway } from '../lib/ohttp-gateway.ts';

const { values: a } = parseArgs({ options: { target: { type: 'string', multiple: true }, port: { type: 'string', default: '7502' }, host: { type: 'string', default: '127.0.0.1' }, 'key-file': { type: 'string' } } });
if (!a.target?.length) {
  console.error('usage: ohttp-gateway --target <origin> [--target …] [--port 7502] [--key-file file]');
  process.exit(1);
}
const gw = await startOhttpGateway({ targets: a.target, port: Number(a.port), host: a.host, keyFile: a['key-file'] });
console.log(`OHTTP gateway ${gw.gateway} for ${a.target.join(', ')}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void gw.close().then(() => process.exit(0)));
