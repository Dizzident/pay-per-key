/**
 * Payment channels at scale: what one hour of viewing costs, what a key server
 * spends per payment, what it must store, and what that means for a billion
 * viewers. Runs the real protocol against the local test mints (no HTTP: the
 * per-request HTTP cost is in scripts/measure.ts).
 *
 * Usage: tsx scripts/measure-channels.ts [sat mint] [msat mint]
 */
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { requestCode } from '../src/lib/channel-wire.ts';
import { SpilmanReceiver, SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';

const SAT_MINT = process.argv[2] ?? 'http://127.0.0.1:3338';
const MSAT_MINT = process.argv[3] ?? 'http://127.0.0.1:3340';
const HOUR = 900; // 4-second segments in an hour

async function hourOfViewing(mint: string, unit: string, price: number) {
  const w = await ViewerWallet.open(mint, { unit });
  const capacity = HOUR * price;
  await w.topUp(capacity * 2);
  const receiverKey = newSecpKey();
  const keyset = { ...keysetInfoFromWallet(w.wallet), mint };
  const start = w.balance;
  let mintOps = 0;

  const alice = await SpilmanSender.create({ receiverPubkey: receiverKey.pk, mint, unit, keyset, capacity, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 });
  await alice.acceptFunding(await w.sendToOutputs(alice.state.params.funding_token_amount, alice.fundingOutputData()));
  mintOps++;
  const charlie = new SpilmanReceiver(receiverKey.sk, { keysets: [keyset], minLifetimeSec: 60, closeMarginSec: 0 });
  charlie.openChannel(alice.openMessage());
  const updates = [];
  let t = performance.now();
  for (let i = 1; i <= HOUR; i++) updates.push(await alice.pay(i * price));
  const signUs = ((performance.now() - t) * 1000) / HOUR;
  // Receiver: what each payment costs the key server (outputs are cached after the first few).
  t = performance.now();
  for (const u of updates) charlie.receivePayment(u);
  const verifyUs = ((performance.now() - t) * 1000) / HOUR;
  // Signing ahead: keys paid from prepaid credit carry an HMAC request code instead.
  t = performance.now();
  const secret = charlie.channelFor(alice.channelId).channelSecret;
  for (let i = 1; i <= HOUR; i++) requestCode(secret, alice.channelId, `/content/${'ab'.repeat(16)}/key/${i}`, capacity);
  const codeUs = ((performance.now() - t) * 1000) / HOUR;

  const closed = await charlie.close(alice.channelId, w.wallet);
  mintOps++;
  const a = alice.channel.allocation(capacity);
  mintOps++; // the creator's sweep (or its next batch redemption)
  const state = JSON.stringify(charlie.state.channels[alice.channelId]);
  return {
    unit, price, payments: HOUR,
    viewerCost: start - w.balance, creatorNet: a.receiverAfterSweep, fees: start - w.balance - a.receiverAfterSweep,
    fundingProofs: alice.state.funding.length, closeFee: a.stage1Fee, receiverOutputs: closed.proofs.length,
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
  ['Mint swaps, channels (fund, close, both sweeps; measured)', viewers * creatorsPerViewerDay * 4],
  ['Mint restores, blocked-close checks (~8 per 6-min channel, unbatched)', viewers * creatorsPerViewerDay * 8],
];
console.log(`\nA billion viewers, an hour a day each, ${creatorsPerViewerDay} creators each, peak ${peak}x average:`);
for (const [what, n] of rows) console.log(`  ${String(what).padEnd(52)} ${fmt(n as number).padStart(8)} /day  ${fmt(perSec(n as number)).padStart(8)} /s avg  ${fmt((perSec(n as number) * peak)).padStart(8)} /s peak`);
const NATIVE_VERIFY_US = 140; // libsecp256k1 as WASM (tiny-secp256k1), what key servers now use (docs/PERFORMANCE.md); a native addon measured 29
for (const [label, perSig] of [['a signature per key', 1], ['a signature per 8 keys (30 s ahead)', 8], ['a signature per video (10 min)', 150]] as const) {
  const sigs = (perSec(payments) * peak) / perSig;
  const codes = perSec(payments) * peak - sigs;
  const cores = (us: number) => (sigs * us + codes * msat.requestCodeUs) / 1e6;
  console.log(`  Key-server CPU at peak, ${label.padEnd(36)} ${fmt(cores(NATIVE_VERIFY_US)).padStart(6)} cores libsecp256k1, ${fmt(cores(msat.verifyUs)).padStart(6)} in JS`);
}
console.log(`  Key-server state: ${msat.stateBytes} bytes per open channel; ${fmt(viewers * creatorsPerViewerDay)} channels a day -> ${((viewers * creatorsPerViewerDay * msat.stateBytes) / 1e12).toFixed(1)} TB, overwritten in place, dropped at expiry`);
