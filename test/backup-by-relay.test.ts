/**
 * Part of docs/BACKUPS_INVESTIGATION.md. Hosts see the network address of
 * whoever uploads, checks and pays (SECURITY_REVIEW.md 2.7), so hosts that
 * compare notes can tell that their pieces have one owner. Hosts already run
 * an Oblivious HTTP gateway and put its keys in their storage offers, for
 * viewers. Can the backup agent use it as it is?
 *
 * Yes, except to upload pieces over 1 MiB, the relay's limit for one request.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { defaultGateway, fetchGatewayPins, installOhttp, type PinnedKey } from '../src/lib/ohttp.ts';
import { startRelay } from '../src/tube/relay.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { offerFor, realHost } from './lib/cheating-hosts.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

test('the agent as it is uploads, checks and pays through the Oblivious HTTP relay, but no piece over 1 MiB', { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-backup-by-relay-'));
  const nostr = await startRelay({ name: 'R' });
  const hosts = await Promise.all(Array.from({ length: 6 }, (_, i) => realHost({ root, name: `host-${i}`, mint: MINT, relay: nostr.url, pricePerGBMonth: 10, periodSec: 3600 })));
  const relay = await startOhttpRelay();
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(400);
  const payer = await ChannelPayer.load(wallet);
  // Fetched from the hosts here; an agent would take them from the signed offers (kind 10066), which carry them.
  const keys: Record<string, PinnedKey[]> = {};
  for (const h of hosts) keys[defaultGateway(h.url)] = await fetchGatewayPins(defaultGateway(h.url));

  const direct = new Set<string>();
  // 'require': a request that cannot go through the relay fails. Only the mint is reached directly.
  const net = installOhttp({ relay: relay.url, keys, mode: 'require', direct: [MINT], onEvent: (e) => void (e.route === 'direct' && direct.add(e.origin)) });
  t.after(async () => {
    net.uninstall();
    for (const h of hosts) await h.close();
    await relay.close();
    await nostr.close();
    await rm(root, { recursive: true, force: true });
  });
  const backUp = (bytes: number) => {
    const blobs = [2_000, bytes].map((n) => new Uint8Array(randomBytes(n)));
    return BackupAgent.create({ blobs, manifestSha256: createHash('sha256').update(blobs[0]!).digest('hex'), title: 'By relay', k: 4, n: 6, offers: hosts.map((h) => offerFor(h, h.url, MINT, 10, 3600)), mint: MINT, unit: 'sat', payer });
  };

  const agent = await backUp(400_000);
  assert.equal(await agent.check(true), 0);
  assert.equal(await agent.check(true), 0);
  assert.deepEqual(agent.report.pieces.map((p) => p.periodsPaid), [2, 2, 2, 2, 2, 2], 'every host was checked and paid twice');
  assert.equal(new Set(agent.report.pieces.map((p) => p.host)).size, 6);
  assert.deepEqual([...direct], [], 'no host saw the agent’s address');
  t.diagnostic(`${relay.stats().requests} requests to hosts, all through the relay`);

  await assert.rejects(backUp(6_000_000), /no host accepted/, 'pieces of 1.5 MB are over the limit for one request: uploads would have to go in parts');
});
