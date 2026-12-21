import type { IncomingMessage } from 'node:http';
import type { Proof, Wallet } from '@cashu/cashu-ts';
import {
  SpilmanError,
  SpilmanReceiver,
  keysetInfoFromWallet,
  normalizeMint,
  type ChannelOpen,
  type PaymentUpdate,
  type ReceiverChannelRecord,
  type TrustedKeyset,
} from './spilman/index.ts';
import {
  parsePaymentHeader,
  requestCode,
  verifyCloseRequest,
  type ChannelOffer,
  type ChannelStatus,
  type CloseReply,
  type CloseRequest,
} from './channel-wire.ts';
import type { StateDb } from './state-db.ts';

/** How long an exact retry of a channel payment is served the same item free. */
const RETRY_MS = 120_000;

export async function readBody(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  return (await readBytes(req, limit)).toString('utf8');
}

export function readBytes(req: IncomingMessage, limit = 1 << 20): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export interface ChannelStats {
  channelsOpened: number;
  channelPayments: number;
  channelSignatures: number;
  channelsClosed: number;
  mintRedemptions: number;
  rejected: number;
}

export interface ChannelReceiverOptions {
  wallet: Wallet;
  mintUrl: string;
  unit: string;
  /** The receiver's key: channels are locked to it, closes are signed with it. */
  privkey: string;
  minLifetime?: number;
  maxLifetime?: number;
  maxCapacity?: number;
  /** Close a channel this long before its expiry (after that the payer could take it all back). */
  closeMarginSec?: number;
  checkMs?: number;
  /** Counters, shared with the service using the receiver. */
  stats: ChannelStats;
  /** Take in our outputs after a close (still locked to `privkey`, NUT-28 blinded per proof); returns what was added. */
  collect: (proofs: Proof[], privkey: string) => Promise<number>;
  /** What is sold, for log lines ("keys", "segments"). */
  items?: string;
  /**
   * Where channels are kept. Every payment is written here before it is
   * accepted, so a restart loses neither money (the latest signed balance)
   * nor track of what was already sold against it. Without it, channels
   * live in memory only.
   */
  db?: StateDb;
  log: (msg: string) => void;
}

export type Send = (status: number, body: string | Uint8Array, headers?: Record<string, string>) => void;

/** What this service tracks around each NUT-XX channel record. */
interface Usage {
  /** Value of the items already released against the channel. */
  consumed: number;
  /** Items sold on it, and when (an exact retry within RETRY_MS is served free). */
  bought: Map<string, number>;
  sales: number;
  lastPaid: number;
  /** The close, once done (or given up): what the payer is told. */
  closed?: CloseReply;
}

/** One row per channel in the StateDb: the NUT-XX record and our usage of it, written together. */
interface Row {
  record: ReceiverChannelRecord;
  consumed: number;
  sales: number;
  lastPaid: number;
  bought: [string, number][];
  closed?: CloseReply;
}

/**
 * The receiving side of payment channels (docs/CHANNELS.md), for any service
 * that sells items per request: a creator's key server, a seeder selling
 * encrypted segments, a watchtower. Channels are NUT-XX Spilman channels
 * (src/lib/spilman), checked offline by SpilmanReceiver. This answers
 * /channel/info, /channel/open, /channel/<id> and /channel/<id>/close,
 * checks X-PPK-Channel payments (src/lib/channel-wire.ts), and closes
 * channels before they expire.
 */
export function startChannelReceiver(o: ChannelReceiverOptions) {
  const usage = new Map<string, Usage>();
  const newUsage = (): Usage => ({ consumed: 0, bought: new Map(), sales: 0, lastPaid: Date.now() });
  const closeMargin = o.closeMarginSec ?? 300;
  const keysets: TrustedKeyset[] = [keysetInfoFromWallet(o.wallet)];

  // ---- durable state: one row per channel, overwritten on every change
  const table = o.db?.table<Row>('spilman-channels');
  /** SpilmanReceiver's persist hook, and ours: the record and its usage, in one synchronous write. */
  function writeRow(rec: ReceiverChannelRecord) {
    const u = usage.get(rec.channel_id) ?? newUsage();
    usage.set(rec.channel_id, u);
    if (!table) return;
    const now = Date.now();
    for (const [item, at] of u.bought) if (now - at >= RETRY_MS) u.bought.delete(item);
    const row: Row = { record: rec, consumed: u.consumed, sales: u.sales, lastPaid: u.lastPaid, bought: [...u.bought], closed: u.closed };
    // Kept a day past expiry: until then the channel must not be reopened.
    table.put(rec.channel_id, row, rec.params.expiry_timestamp + 86_400);
  }
  const restored: Record<string, ReceiverChannelRecord> = {};
  if (table) {
    o.db!.prune();
    for (const [id, r] of table.all()) {
      restored[id] = r.record;
      usage.set(id, { consumed: r.consumed, bought: new Map(r.bought), sales: r.sales, lastPaid: r.lastPaid, closed: r.closed ?? undefined });
      if (!keysets.some((k) => k.id === r.record.params.keyset_id)) {
        try {
          keysets.push(keysetInfoFromWallet(o.wallet, r.record.params.keyset_id));
        } catch {
          o.log(`error: channel ${id.slice(0, 8)}: keyset ${r.record.params.keyset_id} unknown to the mint`);
        }
      }
    }
    const legacy = o.db!.table<unknown>('channels').size();
    if (legacy) o.log(`note: ${legacy} channels in the pre-NUT-XX format are ignored`);
  }
  const rcv = new SpilmanReceiver(
    o.privkey,
    {
      keysets,
      minLifetimeSec: o.minLifetime ?? 600,
      // A little slack: the payer's clock and the request's travel time.
      maxLifetimeSec: (o.maxLifetime ?? 7 * 86400) + 300,
      // No payment is taken this close to expiry (or within the close margin, if shorter).
      closeMarginSec: Math.min(closeMargin, 30),
      maxCapacity: o.maxCapacity ?? 1_000_000,
    },
    { channels: restored },
    { persist: writeRow },
  );
  if (table) {
    const recs = Object.values(restored);
    const open = recs.filter((r) => r.status === 'open');
    if (recs.length) o.log(`restored ${recs.length} channels from ${o.db!.path} (${open.length} open, ${open.reduce((t, c) => t + c.balance, 0)} ${o.unit} signed in them)`);
  }

  const offer = (): ChannelOffer => {
    const ks = o.wallet.getKeyset();
    if (!keysets.some((k) => k.id === ks.id)) rcv.trustKeyset(keysetInfoFromWallet(o.wallet, ks.id));
    return {
      receiver_pubkey: rcv.pubkey,
      mint: normalizeMint(o.mintUrl),
      unit: o.unit,
      keyset_id: ks.id,
      input_fee_ppk: ks.fee,
      maximum_amount_for_one_output: 0,
      min_lifetime: o.minLifetime ?? 600,
      max_lifetime: o.maxLifetime ?? 7 * 86400,
      max_capacity: o.maxCapacity ?? 1_000_000,
    };
  };

  const record = (id: string) => rcv.state.channels[id];
  const persist = (id: string) => {
    const rec = record(id);
    if (rec) writeRow(rec);
  };

  /**
   * Execute the close at the mint. If that fails because the funding is
   * already spent (we closed and crashed before saving, or the payer refunded
   * after expiry), ask the mint which of our outputs it signed (NUT-09) instead.
   */
  async function execute(id: string, cooperative?: PaymentUpdate): Promise<{ proofs: Proof[]; reply: CloseReply }> {
    try {
      const { proofs, notice } = await rcv.close(id, o.wallet, { cooperative });
      return { proofs, reply: { ...notice, executed: true } };
    } catch (e) {
      if (e instanceof SpilmanError && e.code !== 'channel_closed') throw e;
      const rec = record(id)!;
      const states = await o.wallet.checkProofsStates(rec.funding).catch(() => []);
      if (!states.length || !states.every((st) => st.state === 'SPENT')) throw e;
      const { proofs: all, balance } = await rcv.recoverClose(id, o.wallet);
      // Our outputs, unless we already swept them into our wallet before the
      // crash (then the money is there, restored by the wallet itself).
      const st = all.length ? await o.wallet.checkProofsStates(all) : [];
      const proofs = all.filter((_, i) => st[i]?.state === 'UNSPENT');
      o.log(`channel ${id.slice(0, 8)}: funding already spent; recovered ${proofs.reduce((t, p) => t + p.amount.toNumber(), 0)} ${o.unit} of our outputs from the mint${all.length > proofs.length ? ' (the rest already swept into our wallet)' : ''}`);
      // The payer restores its own outputs from the mint (NUT-09).
      return { proofs, reply: { channel_id: id, balance, sender_signatures: [], executed: true } };
    }
  }

  /** One close at a time per channel (the expiry timer and a payer's request can coincide). */
  const closing = new Map<string, Promise<CloseReply | undefined>>();
  function closeChannel(id: string, why: string, final?: PaymentUpdate) {
    const running = closing.get(id);
    if (running) return running;
    const p = doClose(id, why, final).finally(() => closing.delete(id));
    closing.set(id, p);
    return p;
  }

  /** Execute the latest commitment at the mint (one swap) and sweep our outputs (one more). */
  async function doClose(id: string, why: string, final?: PaymentUpdate): Promise<CloseReply | undefined> {
    const rec = record(id);
    const u = usage.get(id);
    if (!rec || !u || u.closed) return u?.closed;
    // The payer may settle for less than it signed (credit it prepaid but did
    // not use), never for less than the items it actually bought.
    let cooperative: PaymentUpdate | undefined;
    if (final && rec.status === 'open' && final.channel_id === id && final.balance >= u.consumed && final.balance < rec.balance && rcv.checkCooperative(final)) {
      o.log(`channel ${id.slice(0, 8)}: closing at ${final.balance} ${o.unit} used instead of ${rec.balance} signed (unused credit back to the payer)`);
      cooperative = final;
    }
    if (!rec.signature && rec.status === 'open') {
      if (final?.channel_id === id && final.balance === 0 && u.consumed === 0 && rcv.checkCooperative(final)) {
        // Never used: co-sign the all-to-the-payer commitment, so its money is
        // not stuck until expiry. Costs us one mint call and nothing else.
        o.stats.mintRedemptions++;
        const out = await execute(id, final);
        u.closed = out.reply;
        persist(id);
        o.stats.channelsClosed++;
        o.log(`closed unused channel ${id.slice(0, 8)} (${why}): everything back to the payer`);
        return u.closed;
      }
      // Nothing to claim: the payer refunds after expiry.
      u.closed = { channel_id: id, balance: 0, sender_signatures: [], executed: false };
      rcv.abandon(id); // persists the row, with u.closed
      return u.closed;
    }
    o.stats.mintRedemptions++;
    const out = await execute(id, cooperative);
    // Our outputs are still locked to our (blinded) keys: collecting them is a
    // second swap. If we crash in between, closing again recovers them (execute above).
    const net = out.proofs.length ? await o.collect(out.proofs, o.privkey) : 0;
    u.closed = out.reply;
    persist(id);
    o.stats.channelsClosed++;
    o.log(`closed channel ${id.slice(0, 8)} (${why}): ${out.reply.balance} ${o.unit} over ${u.sales} ${o.items ?? 'sales'}, +${net} ${o.unit} after fees, two mint swaps in all`);
    return u.closed;
  }

  const unclosed = () => Object.values(rcv.state.channels).filter((r) => !usage.get(r.channel_id)?.closed);

  async function closeExpiring() {
    const now = Math.floor(Date.now() / 1000);
    for (const rec of unclosed()) {
      if (rec.params.expiry_timestamp - now <= closeMargin)
        await closeChannel(rec.channel_id, 'expiring').catch((e) => o.log(`error: closing ${rec.channel_id.slice(0, 8)}: ${(e as Error).message}`));
    }
    for (const id of rcv.prune()) {
      usage.delete(id);
      table?.delete(id);
    }
  }
  const timer = setInterval(() => void closeExpiring(), o.checkMs ?? 30_000);
  timer.unref();

  const errorText = (e: unknown) => (e instanceof SpilmanError ? `${e.message} (${e.code})` : (e as Error).message);

  async function route(req: IncomingMessage, path: string, send: (s: number, b: string, h?: Record<string, string>) => void): Promise<boolean> {
    const json = { 'Content-Type': 'application/json' };
    if (path === '/channel/info' && req.method === 'GET') {
      return send(200, JSON.stringify(offer()), json), true;
    }
    if (path === '/channel/open' && req.method === 'POST') {
      let body: ChannelOpen;
      try {
        body = JSON.parse(await readBody(req)) as ChannelOpen;
      } catch {
        return send(400, JSON.stringify({ error: 'malformed request' }), json), true;
      }
      try {
        const known = new Set(Object.keys(rcv.state.channels));
        const rec = rcv.openChannel(body);
        if (!known.has(rec.channel_id)) {
          o.stats.channelsOpened++;
          o.log(`opened channel ${rec.channel_id.slice(0, 8)}: up to ${rec.params.capacity} ${o.unit} until ${new Date(rec.params.expiry_timestamp * 1000).toISOString().slice(11, 19)}, checked offline`);
        }
        return send(200, JSON.stringify({ channel_id: rec.channel_id }), json), true;
      } catch (e) {
        o.stats.rejected++;
        const status = e instanceof SpilmanError ? (e.code === 'replay' ? 409 : 400) : 503;
        return send(status, JSON.stringify({ error: errorText(e) }), json), true;
      }
    }
    const m = /^\/channel\/([0-9a-f]{64})(\/close)?$/.exec(path);
    if (!m) return false;
    const id = m[1]!;
    const rec = record(id);
    const u = usage.get(id);
    if (!rec || !u) return send(404, JSON.stringify({ error: 'unknown channel' }), json), true;
    if (!m[2] && req.method === 'GET') {
      const status: ChannelStatus = { balance: rec.balance, consumed: u.consumed, capacity: rec.params.capacity, expiry: rec.params.expiry_timestamp, closed: u.closed ?? null };
      return send(200, JSON.stringify(status), json), true;
    }
    if (m[2] && req.method === 'POST') {
      // Only the payer may ask for an early close (it gets its change back now).
      let body: Partial<CloseRequest> = {};
      try {
        body = JSON.parse(await readBody(req)) as CloseRequest;
      } catch {
        /* fall through */
      }
      if (typeof body.sig !== 'string' || !verifyCloseRequest(id, body.sig, rec.params.sender_pubkey))
        return send(401, JSON.stringify({ error: 'close must be signed by the payer' }), json), true;
      try {
        const closed = await closeChannel(id, 'asked by the payer', body.final);
        return send(200, JSON.stringify(closed), json), true;
      } catch (e) {
        return send(503, JSON.stringify({ error: `cannot close yet: ${(e as Error).message}` }), json), true;
      }
    }
    return false;
  }

  /** Pay for one item (a key, a segment) from a channel. Returns an error message, or undefined if paid. */
  function pay(header: string, path: string, item: string, price: number): string | undefined {
    const p = parsePaymentHeader(header);
    if (!p) return 'malformed X-PPK-Channel header';
    const rec = record(p.channel_id);
    const u = usage.get(p.channel_id);
    if (!rec || !u) return 'unknown channel (open it first)';
    if (rec.status !== 'open' || u.closed) return 'channel closed';
    // A lost response retried with the same balance gets the item again. Any
    // payment that covers a new purchase is charged, even for an item sold
    // before, so a site cannot pay once for many viewers this way.
    const sold = u.bought.get(item);
    if (sold && Date.now() - sold < RETRY_MS && p.balance < u.consumed + price) return undefined;
    if (p.balance > rec.params.capacity) return 'balance above capacity';
    if (p.balance < u.consumed + price) return `balance must cover ${u.consumed + price} ${o.unit}`;
    const newBalance = p.balance > rec.balance;
    if (!newBalance) {
      // Paid from credit the payer signed earlier ("signing ahead"): the
      // request must carry the code only the payer and we can compute.
      if (p.balance !== rec.balance || p.signature !== rec.signature) return 'stale balance';
      if (!p.code || p.code !== requestCode(rcv.channelFor(p.channel_id).channelSecret, p.channel_id, path, p.balance)) return 'missing or wrong request code';
    }
    const before = { consumed: u.consumed, sales: u.sales, lastPaid: u.lastPaid };
    u.consumed += price;
    u.bought.set(item, Date.now());
    u.sales++;
    u.lastPaid = Date.now();
    try {
      // On disk (balance, signature and what was sold, in one row) before the item goes out.
      if (newBalance) rcv.receivePayment(p);
      else persist(p.channel_id);
    } catch (e) {
      Object.assign(u, before);
      if (sold === undefined) u.bought.delete(item);
      else u.bought.set(item, sold);
      if (e instanceof SpilmanError) {
        o.stats.rejected++;
        return e.code === 'bad_signature' ? 'bad channel signature' : errorText(e);
      }
      o.log(`error: could not store a payment, refusing it: ${(e as Error).message}`);
      return 'cannot record payments right now';
    }
    if (newBalance) o.stats.channelSignatures++;
    o.stats.channelPayments++;
    return undefined;
  }

  /** Close idle channels, largest first, until `enough()` (to raise cash, e.g. for a commission payout). */
  async function closeIdle(enough: () => boolean, idleMs: number) {
    const idle = unclosed()
      .filter((r) => r.status === 'open' && r.balance > 0 && Date.now() - (usage.get(r.channel_id)?.lastPaid ?? 0) >= idleMs)
      .sort((a, b) => b.balance - a.balance);
    for (const r of idle) {
      if (enough()) break;
      await closeChannel(r.channel_id, 'idle, to raise cash').catch((e) => o.log(`error: closing ${r.channel_id.slice(0, 8)}: ${(e as Error).message}`));
    }
  }

  return {
    offer,
    route,
    pay,
    closeExpiring,
    closeIdle,
    /** Close every open channel now (e.g. when shutting down a service for good). */
    closeAll: async () => {
      for (const r of unclosed()) await closeChannel(r.channel_id, 'closing everything').catch(() => undefined);
    },
    stop: () => clearInterval(timer),
  };
}
