/**
 * Curated sites on the open network.
 *
 * Anyone can run a site: a branded front end plus its own relay that creators
 * announce to. The site's policy decides what it carries (by topic, by
 * creator, per video), whether it pays for its viewers (e.g. ad-supported),
 * and whether it takes a referral commission. The creator decides, per video,
 * whether any commission may be taken and by which sites.
 *
 * Shared by the site's relay (accept/reject on publish), its server
 * (sponsorship) and the browser app (display), so all three agree.
 */
import { KIND, PPK_TAG, parseVideo, tagValue, type NostrEvent, type VideoInfo } from './nostr.ts';
import { IDENTITY_KIND, asIdentity, resolveChain, validIn } from './identity.ts';

export interface SitePolicy {
  name: string;
  tagline: string;
  /** CSS colour for the site's branding. */
  accent: string;
  /** The site's Nostr public key: its identity for commissions. */
  pubkey: string;
  topics: {
    /** Carry a video only if it has at least one of these tags (empty or missing: any topic). */
    anyOf?: string[];
    /** Never carry a video with any of these tags. */
    noneOf?: string[];
  };
  creators: {
    /** open: anyone not blocked may announce; invite-only: only `allow`. */
    mode: 'open' | 'invite-only';
    allow?: string[];
    block?: string[];
  };
  /** Per-video decisions by NIP-33 address, overriding topic rules. */
  videos?: { reject?: string[]; accept?: string[] };
  /** The site pays for its viewers' keys. */
  sponsor?: {
    enabled: boolean;
    /** Only videos with one of these tags (empty or missing: every video the site carries). */
    topics?: string[];
    /** Videos the site will not pay for. */
    except?: string[];
    /** Most the site pays for one viewing of one video. */
    maxPerView: number;
    /** Most the site pays in a day. */
    dailyBudget: number;
    ad?: { text: string; seconds: number };
  };
  /** Referral commission the site asks for, as a percentage of what is paid. */
  commission?: {
    percent: number;
    /** Videos the site chooses not to take a commission on. */
    waive?: string[];
  };
}

export type Verdict = { ok: true } | { ok: false; reason: string };

const lower = (xs: string[] | undefined) => (xs ?? []).map((x) => x.toLowerCase());

/** Does this site admit this creator at all? */
export function judgeCreator(p: SitePolicy, pubkey: string): Verdict {
  const c = p.creators;
  if (c.block?.includes(pubkey)) return { ok: false, reason: `${p.name} does not carry this creator` };
  if (c.mode === 'invite-only' && !c.allow?.includes(pubkey)) return { ok: false, reason: `${p.name} is invite-only and this creator is not on its list` };
  return { ok: true };
}

/** Would this site carry this video? The same answer on the relay, the server and in the browser. */
export function judgeVideo(p: SitePolicy, v: Pick<VideoInfo, 'pubkey' | 'address' | 'hashtags'>): Verdict {
  const creator = judgeCreator(p, v.pubkey);
  if (!creator.ok) return creator;
  if (p.videos?.reject?.includes(v.address)) return { ok: false, reason: `${p.name} declined this video` };
  if (p.videos?.accept?.includes(v.address)) return { ok: true };
  const tags = lower(v.hashtags);
  const banned = tags.filter((t) => lower(p.topics.noneOf).includes(t));
  if (banned.length) return { ok: false, reason: `${p.name} does not carry #${banned.join(', #')}` };
  const wanted = lower(p.topics.anyOf);
  if (wanted.length && !tags.some((t) => wanted.includes(t))) return { ok: false, reason: `${p.name} only carries #${wanted.join(', #')}` };
  return { ok: true };
}

/**
 * Write policy for a site's relay: video announcements are judged; profiles and
 * server lists only from creators the site admits; comments only on videos it
 * carries. Returns a refusal reason, or undefined to accept.
 */
export function relayWritePolicy(p: SitePolicy, carried: (address: string) => boolean, stored?: (kinds: number[]) => NostrEvent[]) {
  /**
   * Who an event speaks for: a creator's successor key (NIP-D8 draft) speaks
   * for the identity in its `=` tag if the key chain this relay holds says
   * so; then the site's rules for that identity apply (invites, blocks,
   * per-video decisions, by the identity's address).
   */
  const speaker = (ev: NostrEvent) => {
    const claim = tagValue(ev, '=');
    if (!claim || claim === ev.pubkey || !stored) return ev.pubkey;
    const chain = resolveChain(claim, stored([IDENTITY_KIND.migrationKey, IDENTITY_KIND.migrate]));
    return validIn(chain, ev.pubkey, ev.created_at) ? claim : ev.pubkey;
  };
  return (ev: NostrEvent): string | undefined => {
    switch (ev.kind) {
      case KIND.video: {
        const v = parseVideo(ev);
        if (!v || !ev.tags.some((t) => t[0] === 't' && t[1] === PPK_TAG)) return 'invalid: not a pay-per-key video';
        const verdict = judgeVideo(p, asIdentity(v, speaker(ev)));
        return verdict.ok ? undefined : `blocked: ${verdict.reason}`;
      }
      case KIND.profile:
      case KIND.blossomServers:
      case IDENTITY_KIND.nutzapInfo: {
        const verdict = judgeCreator(p, speaker(ev));
        return verdict.ok ? undefined : `blocked: ${verdict.reason}`;
      }
      // Key-chain events (NIP-D8 draft) are small and check themselves: carried for anyone,
      // so viewers of this site can follow a creator who moves to a new key.
      case IDENTITY_KIND.migrationKey:
      case IDENTITY_KIND.migrate:
        return undefined;
      case KIND.comment: {
        const target = tagValue(ev, 'A');
        return target && carried(target) ? undefined : `blocked: ${p.name} only stores comments on videos it carries`;
      }
      default:
        return `blocked: ${p.name}'s relay only carries videos, profiles and comments`;
    }
  };
}

export interface CommissionTerms {
  /** Percentage the site will receive (0 = none). */
  percent: number;
  /** Why, in words, for display. */
  why: string;
}

/**
 * The commission that applies to one video on one site: the creator's per-video
 * maximum (and optional list of eligible sites), capped by what the site asks,
 * unless the site waives it for this video. The creator's key server enforces
 * its side independently; this is for display and for deciding what to ask.
 */
export function commissionTerms(p: SitePolicy, v: VideoInfo): CommissionTerms {
  const asked = p.commission?.percent ?? 0;
  if (asked <= 0) return { percent: 0, why: `${p.name} takes no commission` };
  if (p.commission?.waive?.includes(v.address)) return { percent: 0, why: `${p.name} waives its commission on this video` };
  if (v.commission.max <= 0) return { percent: 0, why: 'the creator allows no commission on this video' };
  if (v.commission.sites.length && !v.commission.sites.includes(p.pubkey)) return { percent: 0, why: 'the creator allows commission only for other sites' };
  const percent = Math.min(asked, v.commission.max);
  return { percent, why: `${p.name} asks ${asked}%, the creator allows up to ${v.commission.max}%` };
}

/** Would the site pay for this video (before budgets)? */
export function sponsors(p: SitePolicy, v: Pick<VideoInfo, 'address' | 'hashtags'>): boolean {
  const s = p.sponsor;
  if (!s?.enabled || s.except?.includes(v.address)) return false;
  const topics = lower(s.topics);
  return !topics.length || lower(v.hashtags).some((t) => topics.includes(t));
}

/** Public description of a site's rules, for its "About this site" page. */
export function describePolicy(p: SitePolicy): string[] {
  const out: string[] = [];
  out.push(p.topics.anyOf?.length ? `Topics: only videos tagged #${p.topics.anyOf.join(', #')}.` : 'Topics: any.');
  if (p.topics.noneOf?.length) out.push(`Never carried: #${p.topics.noneOf.join(', #')}.`);
  out.push(p.creators.mode === 'invite-only' ? `Creators: invite-only (${p.creators.allow?.length ?? 0} invited).` : `Creators: anyone may announce${p.creators.block?.length ? `, except ${p.creators.block.length} blocked` : ''}.`);
  if (p.videos?.reject?.length) out.push(`${p.videos.reject.length} video(s) individually declined.`);
  const s = p.sponsor;
  out.push(s?.enabled ? `Viewing is paid for by ${p.name}${s.topics?.length ? ` for #${s.topics.join(', #')}` : ''} (up to ${s.maxPerView} sat a viewing, ${s.dailyBudget} sat a day)${s.ad ? ', with a short ad' : ''}.` : 'Viewers pay creators directly.');
  out.push(p.commission?.percent ? `Commission: ${p.name} asks ${p.commission.percent}% of what is paid, where the creator allows it${p.commission.waive?.length ? ` (waived on ${p.commission.waive.length} video(s))` : ''}.` : 'Commission: none.');
  return out;
}
