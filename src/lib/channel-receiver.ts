import type { IncomingMessage } from 'node:http';
import { deserializeProofs, type Proof, type Wallet } from '@cashu/cashu-ts';
import { Commitments, checkFunding, parsePayHeader, secpPub, sharedSecret, type ChannelOffer, type ChannelParams } from './channel.ts';
import { verifyCloseRequest } from './channel-payer.ts';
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
  /** Take in our outputs after a close (still locked to `privkey`); returns what was added. */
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

/**
 * The receiving side of payment channels (docs/CHANNELS.md), for any service
 * that sells items per request: a creator's key server, a seeder selling
 * encrypted segments, a watchtower. It answers /channel/info, /channel/open,
 * /channel/<id> and /channel/<id>/close, checks X-PPK-Channel payments
 * offline, and closes channels before they expire.
 */
export function startChannelReceiver(o: ChannelReceiverOptions) {
  interface OpenChannel {
    params: ChannelParams;
    cm: Commitments;
    /** Latest balance the sender signed, and its signature. */
    balance: number;
    sig?: string;
    /** Value of the keys already released against it. */
    consumed: number;
    /** Keys sold on this channel, and when (an exact retry within RETRY_MS is served free). */
    bought: Map<string, number>;
    sales: number;
    lastPaid: number;
    closed?: { balance: number; sender: { amount: number; sig: unknown }[] };
  }
  const channels = new Map<string, OpenChannel>();
  /** Funding proofs already used by a channel (until it expires), so one funding cannot back two channels. */
  const fundingSeen = new Set<string>();

  // ---- durable state: one row per channel, overwritten on every change
  interface Row {
    params: ChannelParams;
    funding: string[];
    balance: number;
    sig?: string;
    consumed: number;
    sales: number;
    lastPaid: number;
    bought: [string, number][];
    closed?: OpenChannel['closed'];
  }
  const table = o.db?.table<Row>('channels');
  const fundingOf = new Map<string, string[]>();
  function persist(id: string) {
    const ch = channels.get(id);
    if (!table || !ch) return;
    const now = Date.now();
    for (const [item, at] of ch.bought) if (now - at >= RETRY_MS) ch.bought.delete(item);
    const row: Row = { params: ch.params, funding: fundingOf.get(id)!, balance: ch.balance, sig: ch.sig, consumed: ch.consumed, sales: ch.sales, lastPaid: ch.lastPaid, bought: [...ch.bought], closed: ch.closed };
    // Kept a day past expiry: until then the same funding must not open a second channel.
    table.put(id, row, ch.params.expiry + 86_400);
  }
  if (table) {
    o.db!.prune();
    for (const [id, r] of table.all()) {
      const funding = deserializeProofs(r.funding);
      channels.set(id, {
        params: r.params, cm: new Commitments(r.params, funding, sharedSecret(r.params, o.privkey)), balance: r.balance, sig: r.sig,
        consumed: r.consumed, bought: new Map(r.bought), sales: r.sales, lastPaid: r.lastPaid, closed: r.closed ?? undefined,
      });
      fundingOf.set(id, r.funding);
      for (const p of funding) fundingSeen.add(p.secret);
    }
    const open = [...channels.values()].filter((c) => !c.closed);
    if (channels.size) o.log(`restored ${channels.size} channels from ${o.db!.path} (${open.length} open, ${open.reduce((t, c) => t + c.balance, 0)} ${o.unit} signed in them)`);
  }
  const offer = (): ChannelOffer => {
    const ks = o.wallet.getKeyset();
    return {
      receiver: secpPub(o.privkey),
      mint: o.mintUrl,
      unit: o.unit,
      keysetId: ks.id,
      feePpk: ks.fee,
      minLifetime: o.minLifetime ?? 600,
      maxLifetime: o.maxLifetime ?? 7 * 86400,
      maxCapacity: o.maxCapacity ?? 1_000_000,
    };
  };

  /**
   * Execute a commitment at the mint. If the funding is already spent (we
   * closed it and crashed before saving, or the payer refunded it after
   * expiry), ask the mint which of our outputs it signed (NUT-09) instead.
   */
  async function execute(ch: OpenChannel, balance: number, sig: string) {
    try {
      return await ch.cm.close(o.wallet, balance, sig, o.privkey);
    } catch (e) {
      const states = await o.wallet.checkProofsStates(ch.cm.inputs).catch(() => []);
      if (!states.length || !states.every((st) => st.state === 'SPENT')) throw e;
      // Our outputs, unless we already swept them into our wallet before the
      // crash (then the money is there, restored by the wallet itself).
      const all = await ch.cm.recoverReceiver(o.wallet);
      const st = all.length ? await o.wallet.checkProofsStates(all) : [];
      const receiver = all.filter((_, i) => st[i]?.state === 'UNSPENT');
      o.log(`channel ${ch.cm.id.slice(0, 8)}: funding already spent; recovered ${receiver.reduce((t, p) => t + p.amount.toNumber(), 0)} ${o.unit} of our outputs from the mint${all.length > receiver.length ? ' (the rest already swept into our wallet)' : ''}`);
      return { receiver, sender: [] };
    }
  }

  /** One close at a time per channel (the expiry timer and a payer's request can coincide). */
  const closing = new Map<string, Promise<OpenChannel['closed']>>();
  function closeChannel(id: string, why: string, final?: { balance: number; sig: string }) {
    const running = closing.get(id);
    if (running) return running;
    const p = doClose(id, why, final).finally(() => closing.delete(id));
    closing.set(id, p);
    return p;
  }

  /** Execute the latest commitment at the mint (one swap) and sweep our outputs (one more). */
  async function doClose(id: string, why: string, final?: { balance: number; sig: string }) {
    const ch = channels.get(id);
    if (!ch || ch.closed) return ch?.closed;
    // The viewer may settle for less than it signed (credit it prepaid but did
    // not use), never for less than the keys it actually bought.
    if (final && final.balance >= ch.consumed && final.balance < ch.balance && ch.cm.verify(final.balance, final.sig)) {
      o.log(`channel ${id.slice(0, 8)}: closing at ${final.balance} ${o.unit} used instead of ${ch.balance} signed (unused credit back to the viewer)`);
      ch.balance = final.balance;
      ch.sig = final.sig;
    }
    if (ch.balance === 0 || !ch.sig) {
      if (final?.balance === 0 && ch.consumed === 0 && ch.cm.verify(0, final.sig)) {
        // Never used: co-sign the all-to-the-sender commitment, so its money is
        // not stuck until expiry. Costs us one mint call and nothing else.
        o.stats.mintRedemptions++;
        const out = await execute(ch, 0, final.sig);
        ch.closed = { balance: 0, sender: out.sender };
        persist(id);
        o.stats.channelsClosed++;
        o.log(`closed unused channel ${id.slice(0, 8)} (${why}): everything back to the payer`);
        return ch.closed;
      }
      ch.closed = { balance: 0, sender: [] }; // nothing to claim: the sender refunds after expiry
      persist(id);
      return ch.closed;
    }
    o.stats.mintRedemptions++;
    const out = await execute(ch, ch.balance, ch.sig);
    // Our outputs are still locked to our key: collecting them is a second
    // swap. If we crash in between, restarting recovers them (execute above).
    const net = out.receiver.length ? await o.collect(out.receiver, o.privkey) : 0;
    ch.closed = { balance: ch.balance, sender: out.sender };
    persist(id);
    o.stats.channelsClosed++;
    o.log(`closed channel ${id.slice(0, 8)} (${why}): ${ch.balance} ${o.unit} over ${ch.sales} ${o.items ?? 'sales'}, +${net} ${o.unit} after fees, two mint swaps in all`);
    return ch.closed;
  }
  async function closeExpiring() {
    const now = Math.floor(Date.now() / 1000);
    const margin = o.closeMarginSec ?? 300;
    for (const [id, ch] of channels) {
      if (!ch.closed && ch.params.expiry - now <= margin) await closeChannel(id, 'expiring').catch((e) => o.log(`error: closing ${id.slice(0, 8)}: ${(e as Error).message}`));
    }
  }
  const timer = setInterval(() => void closeExpiring(), o.checkMs ?? 30_000);
  timer.unref();

  async function route(req: IncomingMessage, path: string, send: (s: number, b: string, h?: Record<string, string>) => void): Promise<boolean> {
    const json = { 'Content-Type': 'application/json' };
    if (path === '/channel/info' && req.method === 'GET') {
      return send(200, JSON.stringify(offer()), json), true;
    }
    if (path === '/channel/open' && req.method === 'POST') {
      let body: { params: ChannelParams; funding: string[] };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        return send(400, JSON.stringify({ error: 'malformed request' }), json), true;
      }
      const funding = deserializeProofs(body.funding ?? []);
      if (funding.some((p) => fundingSeen.has(p.secret))) return send(409, JSON.stringify({ error: 'funding already used by another channel' }), json), true;
      const check = await checkFunding(o.wallet, body.params, funding, { receiverSk: o.privkey, offer: offer() });
      if (!check.ok) {
        o.stats.rejected++;
        return send(400, JSON.stringify({ error: check.reason }), json), true;
      }
      const id = check.commitments.id;
      if (channels.has(id)) return send(409, JSON.stringify({ error: 'channel already open' }), json), true;
      for (const p of funding) fundingSeen.add(p.secret);
      channels.set(id, { params: body.params, cm: check.commitments, balance: 0, consumed: 0, bought: new Map(), sales: 0, lastPaid: Date.now() });
      fundingOf.set(id, body.funding);
      persist(id);
      o.stats.channelsOpened++;
      o.log(`opened channel ${id.slice(0, 8)}: up to ${body.params.capacity} ${o.unit} until ${new Date(body.params.expiry * 1000).toISOString().slice(11, 19)}, checked offline`);
      return send(200, JSON.stringify({ id }), json), true;
    }
    const m = /^\/channel\/([0-9a-f]{64})(\/close)?$/.exec(path);
    if (!m) return false;
    const ch = channels.get(m[1]!);
    if (!ch) return send(404, JSON.stringify({ error: 'unknown channel' }), json), true;
    if (!m[2] && req.method === 'GET') {
      return send(200, JSON.stringify({ balance: ch.balance, consumed: ch.consumed, capacity: ch.params.capacity, expiry: ch.params.expiry, closed: ch.closed ?? null }), json), true;
    }
    if (m[2] && req.method === 'POST') {
      // Only the sender may ask for an early close (it gets its change back now).
      let sig = '';
      let final: { balance: number; sig: string } | undefined;
      try {
        ({ sig, final } = JSON.parse(await readBody(req)) as { sig: string; final?: { balance: number; sig: string } });
      } catch {
        /* fall through */
      }
      if (!verifyCloseRequest(m[1]!, sig, ch.params.sender)) return send(401, JSON.stringify({ error: 'close must be signed by the sender' }), json), true;
      try {
        const closed = await closeChannel(m[1]!, 'asked by the viewer', final);
        return send(200, JSON.stringify(closed), json), true;
      } catch (e) {
        return send(503, JSON.stringify({ error: `cannot close yet: ${(e as Error).message}` }), json), true;
      }
    }
    return false;
  }

  /** Pay for one item (a key, a segment) from a channel. Returns an error message, or undefined if paid. */
  function pay(header: string, path: string, item: string, price: number): string | undefined {
    const p = parsePayHeader(header);
    if (!p) return 'malformed X-PPK-Channel header';
    const ch = channels.get(p.id);
    if (!ch) return 'unknown channel (open it first)';
    if (ch.closed) return 'channel closed';
    // A lost response retried with the same balance gets the key again. Any
    // payment that covers a new purchase is charged, even for a key sold
    // before, so a site cannot pay once for many viewers this way.
    const sold = ch.bought.get(item);
    if (sold && Date.now() - sold < RETRY_MS && p.balance < ch.consumed + price) return undefined;
    if (p.balance > ch.params.capacity) return 'balance above capacity';
    if (p.balance < ch.consumed + price) return `balance must cover ${ch.consumed + price} ${o.unit}`;
    if (p.balance > ch.balance) {
      // A new, higher balance: one Schnorr check.
      if (!ch.cm.verify(p.balance, p.sig)) return 'bad channel signature';
      o.stats.channelSignatures++;
      ch.balance = p.balance;
      ch.sig = p.sig;
    } else {
      // Paid from credit the viewer signed earlier ("signing ahead"): the
      // request must carry the code only the viewer and we can compute.
      if (p.balance !== ch.balance || p.sig !== ch.sig) return 'stale balance';
      if (!p.code || p.code !== ch.cm.requestCode(path, p.balance)) return 'missing or wrong request code';
    }
    const consumedBefore = ch.consumed;
    ch.consumed += price;
    ch.bought.set(item, Date.now());
    ch.sales++;
    ch.lastPaid = Date.now();
    try {
      // On disk before the item goes out.
      persist(p.id);
    } catch (e) {
      ch.consumed = consumedBefore;
      ch.sales--;
      ch.bought.delete(item);
      o.log(`error: could not store a payment, refusing it: ${(e as Error).message}`);
      return 'cannot record payments right now';
    }
    o.stats.channelPayments++;
    return undefined;
  }


  /** Close idle channels, largest first, until `enough()` (to raise cash, e.g. for a commission payout). */
  async function closeIdle(enough: () => boolean, idleMs: number) {
    const idle = [...channels].filter(([, c]) => !c.closed && c.balance > 0 && Date.now() - c.lastPaid >= idleMs).sort(([, a], [, b]) => b.balance - a.balance);
    for (const [id] of idle) {
      if (enough()) break;
      await closeChannel(id, 'idle, to raise cash').catch((e) => o.log(`error: closing ${id.slice(0, 8)}: ${(e as Error).message}`));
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
      for (const id of channels.keys()) await closeChannel(id, 'closing everything').catch(() => undefined);
    },
    stop: () => clearInterval(timer),
  };
}
