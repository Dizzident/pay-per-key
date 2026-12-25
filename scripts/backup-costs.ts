/**
 * What a paid period really costs, with periods as long as BACKUPS.md says
 * they would be in practice (a day or a week), not the demo's 30 seconds.
 *
 *   npx tsx scripts/backup-costs.ts [--periods 8] [--days 7] [--locked-only]
 *
 * Real agent, real hosts, real channels on the test mints (100 ppk input fee).
 * Only the clock is moved: agent and hosts run in this process, and
 * Date.now() is stepped from period to period. Channels to a storage host
 * last a day at most (src/tube/seeder.ts, maxLifetime), so with periods of a
 * day or more every payment opens a channel of its own. Hosts close them near
 * expiry; here `cashOut()` does it, which is the same two swaps.
 *
 * Then the same payments without channels, from parts the project already has:
 * for each host proofs locked to its key (NUT-11), checked by the host offline
 * (lib/locked.ts) and claimed together at the end. The key is blinded afresh
 * for each proof (NUT-28), so that the mint never sees which host is paid.
 * Twice: all six hosts' pay in one swap, and a swap for each host. One swap is
 * cheaper, but a proof's DLEQ lets its holder and the mint, together, find the
 * swap that made it: hosts that work with the mint would learn that they have
 * the same customer.
 */
import { parseArgs } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { OutputData, P2PKBuilder, Wallet, deriveP2BKSecretKeys, parseP2PKSecret, type Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { acceptLockedProofs, newSecpKey, secpPublicKey } from '../src/lib/locked.ts';
import { RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { BackupAgent } from '../src/tube/backup.ts';

const { values: a } = parseArgs({ options: { periods: { type: 'string', default: '8' }, days: { type: 'string', default: '7' }, 'locked-only': { type: 'boolean', default: false } } });
const PERIODS = Number(a.periods);
const DAYS = Number(a.days);

const realNow = Date.now.bind(Date);
let shift = 0;
Date.now = () => realNow() + shift;
const forward = (sec: number) => void (shift += sec * 1000);

const PERIOD = DAYS * 86_400;
const PIECE = 50_000;

async function run(label: string, mint: string, unit: string, target: number, balance: number) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-backup-costs-'));
  const relay = await startRelay({ name: 'R' });
  // A price per GB-month that makes this (small) piece cost `target` a period.
  const perGBMonth = (target - 0.5) / ((PIECE / 1e9) * (PERIOD / 2_592_000));
  const hosts = await Promise.all(
    Array.from({ length: 6 }, async (_, i) => {
      const sk = Buffer.from(generateSecretKey()).toString('hex');
      const h = await startSeeder({ name: `H${i}`, dir: join(root, `h${i}`), nostrSk: sk, channelSk: newSecpKey().sk, mintUrl: mint, unit, price: 1, relays: new RelayPool([relay.url]), seedOnDemand: false, checkMs: 3_600_000, storage: { pricePerGBMonth: perGBMonth, periodSec: PERIOD } });
      return { h, sk };
    }),
  );
  const wallet = await ViewerWallet.open(mint, { unit });
  await wallet.topUp(balance);
  const start = wallet.balance;
  const payer = await ChannelPayer.load(wallet, undefined, { changeDelaySec: [0, 0] });
  const blobs = [new Uint8Array(randomBytes(PIECE * 4))];
  const agent = await BackupAgent.create({
    blobs, manifestSha256: createHash('sha256').update(blobs[0]!).digest('hex'), title: 'Costs', k: 4, n: 6, mint, unit, payer,
    offers: hosts.map(({ h, sk }) => ({ host: pubkeyOf(sk), url: h.url, pricePerGBMonth: perGBMonth, unit, mint, periodSec: PERIOD, maxBytes: 1 << 29 })),
  });
  let locked = 0;
  for (let i = 0; i < PERIODS; i++) {
    forward(PERIOD);
    if (await agent.check()) throw new Error('a check failed');
    locked = Math.max(locked, start - wallet.balance);
    forward(Math.min(PERIOD, 86_400) - 600); // ten minutes before the channels expire, the hosts close them
    await Promise.all(hosts.map(({ h }) => h.cashOut()));
    shift -= (Math.min(PERIOD, 86_400) - 600) * 1000;
  }
  const opened = hosts.reduce((t, { h }) => t + h.stats.channelsOpened, 0);
  await payer.settle();
  await new Promise((r) => setTimeout(r, 500));
  const out = start - wallet.balance;
  const agreed = agent.report.spent;
  const got = hosts.reduce((t, { h }) => t + h.balance, 0);
  const n = PERIODS * 6;
  console.log(`| ${label} | ${target} ${unit} | ${opened} of ${n} | ${agreed} | ${out} | ${got} | ${((out - got) / n).toFixed(1)} | ${(out / Math.max(1, got)).toFixed(2)}× | ${((out / n) * (365 / DAYS) * 6 * (unit === 'msat' ? 1e-3 : 1)).toFixed(0)} sat |`);
  for (const { h } of hosts) await h.close();
  await relay.close();
  await rm(root, { recursive: true, force: true });
}

async function lockedRun(label: string, mint: string, unit: string, target: number, balance: number, swapPerHost = false) {
  const wallet = await ViewerWallet.open(mint, { unit });
  await wallet.topUp(balance);
  const start = wallet.balance;
  const w = new Wallet(mint, { unit });
  await w.loadMint();
  const hosts = Array.from({ length: 6 }, () => ({ key: newSecpKey(), held: [] as Proof[], seen: new Set<string>() }));
  const refund = newSecpKey();
  const until = Math.floor(realNow() / 1000) + 365 * 86_400; // the creator can take back what a host has not claimed in a year
  for (let i = 0; i < PERIODS; i++) {
    for (const paid of swapPerHost ? hosts.map((h) => [h]) : [hosts]) {
      const outputs = paid.map((h) => OutputData.createP2PKData(new P2PKBuilder().addLockPubkey(h.key.pk).lockUntil(until).addRefundPubkey(refund.pk).blindKeys().toOptions(), target, w.getKeyset()));
      const proofs = await wallet.sendToOutputs(target * paid.length, outputs.flat());
      for (const [j, h] of paid.entries()) {
        const secrets = new Set(outputs[j]!.map((o) => new TextDecoder().decode(o.secret)));
        const mine = proofs.filter((p) => secrets.has(p.secret));
        if (mine.some((p) => p.secret.includes(h.key.pk))) throw new Error("the mint would see the host's key");
        // The host finds the key each proof is locked to from its own key and the proof's `p2pk_e`, then checks as usual.
        let sum = 0;
        for (const p of mine) {
          const [sk] = deriveP2BKSecretKeys(p.p2pk_e!, h.key.sk, (parseP2PKSecret(p.secret) as [string, { data: string }])[1].data);
          const r = await acceptLockedProofs(w, [p], { creatorPubkey: secpPublicKey(sk!), minLockSeconds: 86_400, seen: h.seen });
          if (!r.ok) throw new Error(`a host refused a payment: ${r.reason}`);
          sum += r.amount;
        }
        if (sum !== target) throw new Error('a host was paid the wrong sum');
        h.held.push(...mine);
      }
    }
  }
  const out = start - wallet.balance;
  let got = 0;
  for (const h of hosts) got += (await w.receive(h.held, { privkey: h.key.sk })).reduce((t, p) => t + p.amount.toNumber(), 0);
  const n = PERIODS * 6;
  console.log(`| ${label} | ${target} ${unit} | none | ${n * target} | ${out} | ${got} | ${((out - got) / n).toFixed(1)} | ${(out / Math.max(1, got)).toFixed(2)}× | ${((out / n) * (365 / DAYS) * 6 * (unit === 'msat' ? 1e-3 : 1)).toFixed(0)} sat |`);
}

console.log(`${PERIODS} periods of ${DAYS} days, 6 hosts, test mints with 0.1 ${'unit'} per proof in fees (at least 1 per swap)\n`);
console.log('| mint | agreed price a period | channels opened, per host-period | agreed in all | left the creator’s wallet | reached the hosts | lost to fees per host-period | creator pays, per unit a host gets | six hosts, a year |');
console.log('|---|---|---|---|---|---|---|---|---|');
const SAT = 'http://127.0.0.1:3338';
const MSAT = 'http://127.0.0.1:3340';
if (!a['locked-only']) {
  await run('sat', SAT, 'sat', 1, 2000);
  await run('sat', SAT, 'sat', 5, 4000);
  await run('msat', MSAT, 'msat', 160, 200_000);
}
for (const [label, swapPerHost] of [['locked proofs, one swap', false], ['locked proofs, a swap per host', true]] as const) {
  await lockedRun(`sat, ${label}`, SAT, 'sat', 1, 300, swapPerHost);
  await lockedRun(`sat, ${label}`, SAT, 'sat', 5, 600, swapPerHost);
  await lockedRun(`msat, ${label}`, MSAT, 'msat', 160, 20_000, swapPerHost);
}
process.exit(0);
