/**
 * What an endowment's smallest payment costs in each currency unit, with the
 * project's own endowment code, hosts and auditors on real test mints.
 *
 *   npx tsx scripts/backup-units.ts [--usd http://127.0.0.1:3397] [--btc 49347]
 *
 * The dollar row needs a mint with a `usd` keyset, which the project's test
 * mints do not have. A throwaway one (test money only):
 *
 *   docker run -d --rm --name ppk-mint-usd -p 127.0.0.1:3397:3397 \
 *     -e MINT_BACKEND_BOLT11_SAT=FakeWallet -e MINT_BACKEND_BOLT11_USD=FakeWallet \
 *     -e "MINT_DERIVATION_PATH_LIST=[\"m/0'/0'/0'\",\"m/0'/2'/0'\"]" -e MINT_INPUT_FEE_PPK=100 \
 *     -e MINT_LISTEN_HOST=0.0.0.0 -e MINT_LISTEN_PORT=3397 -e MINT_RATE_LIMIT=FALSE \
 *     -e MINT_PRIVATE_KEY=local-test-only cashubtc/nutshell:0.22.1 poetry run mint
 */
import { parseArgs } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Wallet } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { slotLocktime } from '../src/lib/endowment.ts';
import { RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { endowBackup, startAuditor } from '../src/tube/endowment.ts';

const { values: a } = parseArgs({ options: { usd: { type: 'string' }, btc: { type: 'string', default: '49347' } } });
const USD_PER_BTC = Number(a.btc);
const inUsd = (x: number, unit: string) => (unit === 'usd' ? x / 100 : (x / (unit === 'msat' ? 1e11 : 1e8)) * USD_PER_BTC);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PERIOD = 3;
const PERIODS = 2;
const PIECE = 50_000;
const AUDITORS = 3;

async function run(mint: string, unit: string, price: number, balance: number) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-units-'));
  const relay = await startRelay({ name: 'R' });
  const perGBMonth = price === 1 ? 1 : (price - 0.5) / ((PIECE / 1e9) * (PERIOD / 2_592_000));
  const hosts = await Promise.all(
    Array.from({ length: 6 }, async (_, i) => {
      const sk = Buffer.from(generateSecretKey()).toString('hex');
      return { sk, h: await startSeeder({ name: `H${i}`, dir: join(root, `h${i}`), nostrSk: sk, channelSk: newSecpKey().sk, mintUrl: mint, unit, price: 1, relays: new RelayPool([relay.url]), seedOnDemand: false, checkMs: 500, storage: { pricePerGBMonth: perGBMonth, periodSec: PERIOD, graceSec: 2 } }) };
    }),
  );
  const creator = await ViewerWallet.open(mint, { unit });
  await creator.topUp(balance);
  const blobs = [new Uint8Array(randomBytes(PIECE * 4))];
  const agent = await BackupAgent.create({
    blobs, manifestSha256: createHash('sha256').update(blobs[0]!).digest('hex'), title: 'Units', plain: true, k: 4, n: 6, mint, unit, payer: await ChannelPayer.load(creator),
    offers: hosts.map(({ h, sk }) => ({ host: pubkeyOf(sk), url: h.url, pricePerGBMonth: perGBMonth, unit, mint, periodSec: PERIOD, maxBytes: 1 << 29 })),
  });
  const wallet = new Wallet(mint, { unit });
  await wallet.loadMint();
  const auditors = await Promise.all(Array.from({ length: AUDITORS }, (_, i) => startAuditor({ name: `A${i}`, dir: join(root, `a${i}`), mintUrl: mint, unit, sk: newSecpKey().sk, tickMs: 3_600_000 })));
  const start = creator.balance;
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: auditors.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: PERIODS, periodSec: PERIOD, graceSec: 2 });
  if (e.refused.length) throw new Error(e.refused.join('; '));
  const locked = (role: string) => e.slots.filter((s) => s.role === role).reduce((t, s) => t + s.proofs.reduce((x, p) => x + p.amount.toNumber(), 0), 0) / e.slots.filter((s) => s.role === role).length;
  while (Date.now() / 1000 < slotLocktime(e.terms, PERIODS - 1) + 3) await sleep(300);
  await sleep(1500);
  const got = hosts.reduce((t, { h }) => t + h.balance, 0) / (6 * PERIODS);
  const left = (start - creator.balance) / PERIODS;
  const monthly = left * 12;
  console.log(`| ${unit} | ${agent.report.pieces[0]!.price} | ${locked('host')} | ${got} | ${locked('auditor')} | ${left} | ${monthly} ${unit} = $${inUsd(monthly, unit).toFixed(4)} |`);
  for (const s of auditors) await s.close();
  for (const { h } of hosts) await h.close();
  await relay.close();
  await rm(root, { recursive: true, force: true });
}

console.log(`Six hosts and three auditors, 100 ppk mints, one bitcoin at $${USD_PER_BTC}. Per period, in whole units:\n`);
console.log('| unit | agreed price per host | locked per host | host nets | locked per auditor | left the creator’s wallet | a year of monthly periods |');
console.log('|---|---|---|---|---|---|---|');
await run('http://127.0.0.1:3338', 'sat', 1, 500);
await run('http://127.0.0.1:3340', 'msat', 1, 5_000);
await run('http://127.0.0.1:3340', 'msat', 370, 50_000);
if (a.usd) await run(a.usd, 'usd', 1, 500);
process.exit(0);
