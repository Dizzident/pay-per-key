/**
 * A standalone Oblivious HTTP gateway (lib/ohttp-gateway.ts) for a target
 * that cannot serve one itself, such as a Cashu mint. Whoever runs it reads
 * every request, so it belongs to the target's operator, never to the relay's.
 *
 *   tsx src/cli/ohttp-gateway.ts --target http://127.0.0.1:3338 [--port 7502] [--key-file f] [--rotate]
 *
 * Its keys are pinned by whoever vouches for it (a site's config.json, for a
 * mint): `--rotate` makes a new key and keeps the old ones a week, time for
 * them to pin the new one.
 */
import { parseArgs } from 'node:util';
import { rotateGatewayKey, startOhttpGateway } from '../lib/ohttp-gateway.ts';

const { values: a } = parseArgs({
  options: { target: { type: 'string', multiple: true }, port: { type: 'string', default: '7502' }, host: { type: 'string', default: '127.0.0.1' }, 'key-file': { type: 'string' }, rotate: { type: 'boolean' } },
});
if (!a.target?.length || (a.rotate && !a['key-file'])) {
  console.error('usage: ohttp-gateway --target <origin> [--target …] [--port 7502] [--key-file file [--rotate]]');
  process.exit(1);
}
if (a.rotate) await rotateGatewayKey(a['key-file']!);
const gw = await startOhttpGateway({ targets: a.target, port: Number(a.port), host: a.host, keyFile: a['key-file'] });
console.log(`OHTTP gateway ${gw.gateway} for ${a.target.join(', ')}; keys valid until ${(await gw.pins()).map((p) => new Date(p.expires * 1000).toISOString().slice(0, 10)).join(', ')}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void gw.close().then(() => process.exit(0)));
