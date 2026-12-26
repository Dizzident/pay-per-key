/** Shared by test/maxreview12-*.test.ts (MAXREVIEW3.md, findings 35 and 36): a payer that keeps to no wallet's rules. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { getDecodedToken } from '@cashu/cashu-ts';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encodePaymentHeader, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { MINT } from './reviewret-lib.ts';
import { LIFETIME, type Shop } from './maxreview11-lib.ts';

/** `n` channels of one payer's, each with `signed` sat signed for one key of `price`. */
export async function channels(s: Shop, n: number, price: number, signed = price, lifetime = LIFETIME) {
  const w = await ViewerWallet.open(MINT);
  await w.topUp(n * (signed + 5) + 60);
  const keyset = keysetInfoFromWallet(w.wallet);
  const key = await s.film(price);
  const all: SpilmanSender[] = [];
  for (let i = 0; i < n; i++) {
    const offer = (await (await fetch(`${s.ks.url}/channel/info`)).json()) as ChannelOffer;
    const a = await SpilmanSender.create({ receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: 'sat', keyset, capacity: signed, setup_timestamp: offer.now!, expiry_timestamp: offer.now! + lifetime });
    await a.acceptFunding(await w.sendToOutputs(a.state.params.funding_token_amount, a.fundingOutputData()));
    assert.equal((await fetch(`${s.ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(a.openMessage()) })).status, 200);
    assert.equal((await fetch(key(i), { headers: { 'X-PPK-Channel': encodePaymentHeader(await a.pay(signed)) } })).status, 200);
    all.push(a);
  }
  return { w, all };
}
/** One output of what each of these closes would have the mint sign (its payer's own, where it has one). */
export const oneOfEach = (all: SpilmanSender[]) =>
  all.map((a) => {
    const outs = a.channel.commitmentOutputs(a.state.balance);
    return { a, o: outs.find((x) => x.context === 'sender') ?? outs[0]! };
  });

/** A BOLT 11 invoice of nobody's. The test mint pays none (FakeWallet): it reports what the description says, here a payment under way, as to an invoice whose payee neither takes nor refuses it ("hold invoice"), and failed when the mint next looks, which it does when somebody asks for the quote. */
function heldInvoice(sat: number): string {
  const LETTERS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const enc = new TextEncoder();
  const words = (bytes: Uint8Array) => {
    const bits = [...bytes].flatMap((b) => [...b.toString(2).padStart(8, '0')]);
    return Array.from({ length: Math.ceil(bits.length / 5) }, (_, i) => parseInt(bits.slice(5 * i, 5 * i + 5).join('').padEnd(5, '0'), 2));
  };
  const number = (v: number, len: number) => Array.from({ length: len }, (_, i) => Math.floor(v / 32 ** (len - 1 - i)) % 32);
  const tag = (t: string, ws: number[]) => [LETTERS.indexOf(t), ...number(ws.length, 2), ...ws];
  const says = JSON.stringify({ pay_invoice_state: 'PENDING', check_payment_state: 'FAILED', pay_err: false, check_err: false });
  const prefix = `lnbc${sat * 10}n`;
  // (The mint's own clock: the test's may stand still.)
  const now = Math.floor((performance.timeOrigin + performance.now()) / 1000);
  const data = [...number(now, 7), ...tag('p', words(randomBytes(32))), ...tag('s', words(randomBytes(32))), ...tag('d', words(enc.encode(says))), ...tag('x', number(86_400, 4))];
  const bits = data.flatMap((w) => [...w.toString(2).padStart(5, '0')]);
  const bytes = Uint8Array.from({ length: Math.ceil(bits.length / 8) }, (_, i) => parseInt(bits.slice(8 * i, 8 * i + 8).join('').padEnd(8, '0'), 2));
  const sig = secp256k1.sign(sha256(Buffer.concat([enc.encode(prefix), bytes])), secp256k1.utils.randomSecretKey(), { prehash: false, format: 'recovered' });
  const all = [...data, ...words(Uint8Array.from([...sig.slice(1), sig[0]!]))];
  let sum = 1;
  for (const v of [...enc.encode(prefix)].map((c) => c >> 5).concat(0, [...enc.encode(prefix)].map((c) => c & 31), all, [0, 0, 0, 0, 0, 0])) {
    const top = sum >>> 25;
    sum = ((sum & 0x1ffffff) << 5) ^ v;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => (sum ^= (top >> i) & 1 ? g : 0));
  }
  sum ^= 1;
  return `${prefix}1${[...all, ...Array.from({ length: 6 }, (_, i) => (sum >>> (5 * (5 - i))) & 31)].map((w) => LETTERS[w]).join('')}`;
}
/** A Lightning payment that stays under way, with these as the outputs for its change (NUT-08): until it ends the mint has not signed them, and lets nobody else use them. Gives what ends it, unpaid: the payer has all back. */
export async function hold(w: ViewerWallet, outputs: { amount: unknown; id: string; B_: string }[]) {
  const post = async (path: string, body: unknown) => {
    const r = await fetch(MINT + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    assert.equal(r.status, 200, `control: ${path}: ${text}`);
    return JSON.parse(text) as { quote: string; amount: number; fee_reserve: number; state: string };
  };
  const q = await post('/v1/melt/quote/bolt11', { request: heldInvoice(1), unit: 'sat' });
  const inputs = getDecodedToken((await w.pay(q.amount + q.fee_reserve)).token, w.wallet.keyChain.getAllKeysetIds()).proofs;
  const paid = await post('/v1/melt/bolt11', { quote: q.quote, inputs: inputs.map((p) => ({ ...p, amount: Number(p.amount) })), outputs: outputs.map((o) => ({ amount: Number(o.amount), id: o.id, B_: o.B_ })) });
  assert.equal(paid.state, 'PENDING', 'control: the payment is under way');
  return async () => ((await (await fetch(`${MINT}/v1/melt/quote/bolt11/${q.quote}`)).json()) as { state: string }).state;
}
