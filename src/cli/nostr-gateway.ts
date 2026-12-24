/**
 * An OHTTP gateway for Nostr relays (src/tube/nostr-gateway.ts): viewers'
 * reads and writes reach the relays through an OHTTP relay and this gateway,
 * which runs them over WebSocket, so the relays never see a viewer's address.
 * Run by the relays' operator (it reads the filters, which the relay reads
 * anyway), never by the OHTTP relay's operator.
 *
 *   tsx src/cli/nostr-gateway.ts --relay ws://127.0.0.1:7001 [--relay …] [--port 7511] [--key-file f] [--rotate] [--answer-ms 250]
 *
 * Every answer leaves `--answer-ms` after its request came (default
 * NOSTR_ANSWER_MS, 250), so how long it took does not tell how much it holds:
 * beside the relay a few milliseconds are enough; a gateway far from its
 * relay needs more (a fresh WebSocket per request), or its answers come cut.
 *
 * Its keys are pinned by whoever vouches for it (a site's config.json), with
 * the one size every request to it must have (served as OHTTP-Request-Size):
 * `--rotate` makes a new key and keeps the old ones a week. Posts are held in
 * memory as long as each asks (up to 10 minutes): stopping it loses those.
 */
import { parseArgs } from 'node:util';
import { rotateGatewayKey } from '../lib/ohttp-gateway.ts';
import { NOSTR_ANSWER_MS, startNostrGateway } from '../tube/nostr-gateway.ts';

const { values: a } = parseArgs({
  options: { relay: { type: 'string', multiple: true }, port: { type: 'string', default: '7511' }, host: { type: 'string', default: '127.0.0.1' }, 'key-file': { type: 'string' }, rotate: { type: 'boolean' }, 'answer-ms': { type: 'string', default: String(NOSTR_ANSWER_MS) } },
});
if (!a.relay?.length || (a.rotate && !a['key-file']) || !(Number(a['answer-ms']) > 0)) {
  console.error('usage: nostr-gateway --relay <ws url> [--relay …] [--port 7511] [--key-file file [--rotate]] [--answer-ms 250]');
  process.exit(1);
}
if (a.rotate) await rotateGatewayKey(a['key-file']!);
const gw = await startNostrGateway({ relays: a.relay, port: Number(a.port), host: a.host, keyFile: a['key-file'], answerMs: Number(a['answer-ms']) });
console.log(`Nostr OHTTP gateway ${gw.gateway} for ${a.relay.join(', ')}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void gw.close().then(() => process.exit(0)));
