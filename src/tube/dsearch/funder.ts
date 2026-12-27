/**
 * The index's funder (a site, a feed, a curator): it builds and signs the
 * index, places each pack with several search nodes as a paid storage piece
 * (src/tube/storage.ts), and pays each node per period by channel signature,
 * only after the node proves it still holds the pack: random 4 KiB chunks
 * with Merkle paths to the root in the manifest (the backup agent's own
 * check, src/tube/backup.ts `challengeHost`).
 *
 * The same packs could instead be paid for in advance with an endowment
 * (src/tube/endowment.ts, BACKUPS.md "Endowments"): they are ordinary pieces
 * with a public root. This prototype pays per period.
 */
import { jsonAtMost, said } from '../../lib/read-limit.ts';
import type { ChannelPayer } from '../../lib/channel-payer.ts';
import { challengeHost, HOST_CHECK_WHY } from '../backup.ts';
import type { NostrEvent } from '../nostr.ts';
import type { BuiltIndex } from './index.ts';

export interface Placement {
  node: string;
  pack: number;
  price: number;
  periodsPaid: number;
  state: 'ok' | 'failed';
  why?: string;
  /** It has not answered since (ms). */
  silentSince?: number;
}

/** A node that does not answer is asked again each period for this long, then given up. */
const SILENT_MS = 7 * 86_400_000;

export class IndexFunder {
  readonly placements: Placement[] = [];
  spent = 0;

  constructor(
    private readonly o: { payer: ChannelPayer; index: BuiltIndex; event: NostrEvent; samples?: number; log?: (m: string) => void },
  ) {}

  /** Upload packs to a node, check it stored what was sent, and tell it to serve the index. */
  async place(node: string, packs: number[] = this.o.index.packs.map((_, i) => i)): Promise<void> {
    const m = this.o.index.manifest;
    for (const i of packs) {
      const [sha, size, chunkRoot] = m.packs[i]!;
      const res = await fetch(`${node}/storage/${sha}`, { method: 'PUT', body: this.o.index.packs[i] as unknown as BodyInit });
      if (!res.ok) throw new Error(`${node} refused pack ${i}: ${res.status} ${await said(res)}`);
      const r = await jsonAtMost<{ root: string; size: number; price: number }>(res);
      if (r.root !== chunkRoot || r.size !== size) throw new Error(`${node} did not store pack ${i} as sent`);
      this.placements.push({ node, pack: i, price: r.price, periodsPaid: 0, state: 'ok' });
    }
    const res = await fetch(`${node}/dsearch/serve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: this.o.event, manifest: m }) });
    if (!res.ok) throw new Error(`${node} would not serve the index: ${await said(res)}`);
  }

  /**
   * One period: check every node still holding its packs, and pay for the
   * period only those that pass. One that cannot be paid, or does not answer,
   * keeps nobody else from being paid, and has its chance again next period.
   * Returns the placements found failed.
   */
  async check(): Promise<Placement[]> {
    const m = this.o.index.manifest;
    const failed: Placement[] = [];
    for (const p of this.placements.filter((x) => x.state === 'ok')) {
      const [sha, size, chunkRoot] = m.packs[p.pack]!;
      const r = await challengeHost(p.node, { sha256: sha, root: chunkRoot, size }, undefined, this.o.samples ?? 16);
      if (r === 'unreachable' && Date.now() - (p.silentSince ??= Date.now()) < SILENT_MS) {
        this.o.log?.(`${p.node}: pack ${p.pack} ${HOST_CHECK_WHY[r]}; not paid for this period`);
        continue;
      }
      if (r !== 'ok') {
        p.state = 'failed';
        p.why = HOST_CHECK_WHY[r];
        failed.push(p);
        this.o.log?.(`${p.node}: pack ${p.pack} ${p.why}; not paid`);
        continue;
      }
      delete p.silentSince;
      try {
        const { res } = await this.o.payer.buy(p.node, `${p.node}/storage/${sha}/pay`, p.price, { capacity: p.price * 24, lifetime: 86_400 });
        if (res.ok) {
          p.periodsPaid++;
          this.spent += p.price;
        } else this.o.log?.(`could not pay ${p.node}: ${res.status} ${await said(res)}`);
      } catch (e) {
        this.o.log?.(`could not pay ${p.node}: ${(e as Error).message}`);
      }
    }
    return failed;
  }
}
