/**
 * Payment channels at scale: what one hour of viewing costs, what a key server
 * spends per payment, what it must store, and what that means for a billion
 * viewers. Runs the real protocol against the local test mints (no HTTP: the
 * per-request HTTP cost is in scripts/measure.ts).
 *
 * Usage: tsx scripts/measure-channels.ts [sat mint] [msat mint]
 */
import { serializeProofs } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { allocation, checkFunding, commitmentsFor, openChannel, swapFee, type ChannelOffer } from '../src/lib/channel.ts';

const SAT_MINT = process.argv[2] ?? 'http://127.0.0.1:3338';
const MSAT_MINT = process.argv[3] ?? 'http://127.0.0.1:3340';
const HOUR = 900; // 4-second segments in an hour

async function hourOfViewing(mint: string, unit: string, price: number) {
  const w = await ViewerWallet.open(mint, { unit });
  const capacity = HOUR * price;
  await w.topUp(capacity * 2);
  const receiver = newSecpKey();
  const ks = w.wallet.getKeyset();
  const offer: ChannelOffer = { receiver: receiver.pk, mint, unit, keysetId: ks.id, feePpk: ks.fee, minLifetime: 60, maxLifetime: 86400, maxCapacity: 1e12 };
  const start = w.balance;
  let mintOps = 0;

  const c = await openChannel(w, offer, { capacity, lifetime: 3600 });
  mintOps++;
  const check = await checkFunding(w.wallet, c.params, c.funding, { receiverSk: receiver.sk, offer });
  if (!check.ok) throw new Error(check.reason);
  const sender = commitmentsFor(c);
  const sigs: string[] = [];
  let t = performance.now();
  for (let i = 1; i <= HOUR; i++) sigs.push(sender.sign(i * price, c.senderSk));
  const signUs = ((performance.now() - t) * 1000) / HOUR;
  // Receiver: what each payment costs the key server (outputs are cached after the first few).
  t = performance.now();
  for (let i = 1; i <= HOUR; i++) if (!check.commitments.verify(i * price, sigs[i - 1]!)) throw new Error('verify failed');
  const verifyUs = ((performance.now() - t) * 1000) / HOUR;
  // Signing ahead: keys paid from prepaid credit carry an HMAC request code instead.
  t = performance.now();
  for (let i = 1; i <= HOUR; i++) check.commitments.requestCode(`/content/${'ab'.repeat(16)}/key/${i}`, capacity);
  const codeUs = ((performance.now() - t) * 1000) / HOUR;

  const closed = await check.commitments.close(w.wallet, capacity, sigs[HOUR - 1]!, receiver.sk);
  mintOps++;
  const creatorGross = closed.receiver.reduce((s, p) => s + p.amount.toNumber(), 0);
  const creatorNet = creatorGross - swapFee(ks.fee, closed.receiver.length);
  mintOps++; // the creator's sweep (or its next batch redemption)
  const state = JSON.stringify({ params: c.params, funding: serializeProofs(c.funding), balance: capacity, sig: sigs[HOUR - 1], consumed: capacity });
  const a = allocation(c.params, capacity);
  return {
    unit, price, payments: HOUR,
    viewerCost: start - w.balance, creatorNet, fees: start - w.balance - creatorNet,
    fundingProofs: c.funding.length, closeFee: a.closeFee,
    mintOps, mintOpsPerSegmentOnline: 2 * HOUR,
    signUs: +signUs.toFixed(0), verifyUs: +verifyUs.toFixed(0), requestCodeUs: +codeUs.toFixed(1),
    stateBytes: state.length,
  };
}

const sat = await hourOfViewing(SAT_MINT, 'sat', 1);
const msat = await hourOfViewing(MSAT_MINT, 'msat', 10);
console.log(JSON.stringify(sat));
console.log(JSON.stringify(msat));

// ---- projection: a billion viewers, an hour a day each
const viewers = 1e9;
const segmentsPerViewerDay = HOUR; // one hour
const creatorsPerViewerDay = 10; // channels each viewer opens per day
const payments = viewers * segmentsPerViewerDay;
const perSec = (x: number) => x / 86400;
const peak = 3; // peak / average
const fmt = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)} M` : x >= 1e3 ? `${(x / 1e3).toFixed(0)} k` : x.toFixed(0));
const rows = [
  ['Payments (key purchases)', payments],
  ['Mint swaps, one token per segment', payments * 2],
  ['Mint swaps, channels (open, close, creator sweep)', viewers * creatorsPerViewerDay * 3],
];
console.log(`\nA billion viewers, an hour a day each, ${creatorsPerViewerDay} creators each, peak ${peak}x average:`);
for (const [what, n] of rows) console.log(`  ${String(what).padEnd(52)} ${fmt(n as number).padStart(8)} /day  ${fmt(perSec(n as number)).padStart(8)} /s avg  ${fmt((perSec(n as number) * peak)).padStart(8)} /s peak`);
const NATIVE_VERIFY_US = 29; // libsecp256k1, measured in the mint container (docs/CHANNELS.md)
for (const [label, perSig] of [['a signature per key', 1], ['a signature per 8 keys (30 s ahead)', 8], ['a signature per video (10 min)', 150]] as const) {
  const sigs = (perSec(payments) * peak) / perSig;
  const codes = perSec(payments) * peak - sigs;
  const cores = (us: number) => (sigs * us + codes * msat.requestCodeUs) / 1e6;
  console.log(`  Key-server CPU at peak, ${label.padEnd(36)} ${fmt(cores(NATIVE_VERIFY_US)).padStart(6)} cores native, ${fmt(cores(msat.verifyUs)).padStart(6)} in JS`);
}
console.log(`  Key-server state: ${msat.stateBytes} bytes per open channel; ${fmt(viewers * creatorsPerViewerDay)} channels a day -> ${((viewers * creatorsPerViewerDay * msat.stateBytes) / 1e12).toFixed(1)} TB, overwritten in place, dropped at expiry`);
