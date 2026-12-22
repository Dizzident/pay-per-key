/** The demo's creators, videos and sites (generated test patterns, so nothing needs downloading). */
import type { SitePolicy } from './site.ts';

export type SiteId = 'commons' | 'gamehub' | 'calm';

export interface DemoVideo {
  title: string;
  summary: string;
  hashtags: string[];
  source: string;
  seconds: number;
  tone: number;
  /** The creator's referral terms for this video (omit: no commission). */
  commission?: { max: number; onlyFor?: SiteId[] };
}
export interface DemoCreator {
  name: string;
  about: string;
  price: number;
  /** In the demo, one general relay and one mirror refuse this creator. */
  censored?: boolean;
  videos: DemoVideo[];
}

const S = 'size=640x360:rate=25';

export const DEMO: DemoCreator[] = [
  {
    name: 'Ada Lattice',
    about: 'Generative maths, rendered slowly. Paid by the second, not by the click.',
    price: 1,
    videos: [
      { title: 'Drifting across a Sierpiński fractal', summary: 'Thirty-six seconds of a self-similar triangle pattern sliding past. The same shape at every scale.', hashtags: ['math', 'fractals'], source: `sierpinski=${S}:seed=7:jump=2`, seconds: 36, tone: 220, commission: { max: 5, onlyFor: ['gamehub'] } },
      { title: "Conway's Game of Life, from a random soup", summary: 'A random starting grid left to run. Gliders appear around the ten-second mark.', hashtags: ['math', 'cellular-automata'], source: `life=${S}:mold=10:ratio=0.2:life_color=#36d399:death_color=#0b2a1d`, seconds: 24, tone: 330 },
    ],
  },
  {
    name: 'Rosa Quill',
    about: 'Independent commentary. Dropped by two platforms; still publishing.',
    price: 1,
    censored: true,
    videos: [
      { title: 'Why I publish without a platform', summary: 'What changes when nobody can switch you off: your audience pays you, and your videos live wherever people choose to keep them.', hashtags: ['independent', 'commentary', 'politics'], source: `smptehdbars=${S}`, seconds: 20, tone: 523 },
      { title: 'Rule 110, explained badly', summary: 'A one-dimensional cellular automaton that turns out to be Turing complete.', hashtags: ['math', 'commentary', 'cellular-automata'], source: `cellauto=${S}:rule=110:scroll=1`, seconds: 28, tone: 392, commission: { max: 5 } },
    ],
  },
  {
    name: 'Kit Fox',
    about: 'Calm screens for busy days.',
    price: 2,
    videos: [
      { title: 'Slow gradients for focus', summary: 'Colour drifting slowly across the screen. Nothing happens, on purpose.', hashtags: ['calm', 'ambient'], source: `gradients=${S}:speed=0.008`, seconds: 32, tone: 174, commission: { max: 5 } },
      { title: 'Zone plate, hypnotic', summary: 'A moving zone plate: the test pattern that makes video codecs sweat.', hashtags: ['calm', 'test-card'], source: `zoneplate=${S}:kt2=2:kx2=60:ky2=60`, seconds: 16, tone: 261 },
      { title: 'Classic test card', summary: 'The test card, with a 440 Hz tone. For checking that everything works.', hashtags: ['test-card'], source: `testsrc2=${S}`, seconds: 12, tone: 440 },
    ],
  },
  {
    name: 'Pixel Pete',
    about: 'Games, speedruns and the occasional hot take.',
    price: 2,
    videos: [
      { title: "Speedrunning a level that doesn't exist", summary: 'Rule 30 scrolling past at full speed. Any% route, no glitches.', hashtags: ['gaming', 'speedrun'], source: `cellauto=${S}:rule=30:scroll=1`, seconds: 24, tone: 659, commission: { max: 10 } },
      { title: 'Procedural dungeons from a single rule', summary: 'How one tiny rule can generate an endless dungeon map.', hashtags: ['gaming', 'procgen'], source: `cellauto=${S}:rule=90:scroll=1`, seconds: 20, tone: 587 },
      { title: 'Should game characters get a vote?', summary: 'A gaming video that is also about politics. Some sites carry it, some do not.', hashtags: ['gaming', 'politics'], source: `smptebars=${S}`, seconds: 12, tone: 494, commission: { max: 10 } },
      { title: 'A tour of retro colour palettes', summary: 'Sweeping through the colours old consoles could and could not show.', hashtags: ['gaming', 'retro'], source: `gradients=${S}:speed=0.05:n=8`, seconds: 16, tone: 440, commission: { max: 15 } },
    ],
  },
];

export interface DemoSite {
  id: SiteId;
  port: number;
  /** Runs its own curated relay that creators announce to. */
  relayPort?: number;
  /** Reads the general relays instead (curation applied in the browser). */
  readsGeneralRelays?: boolean;
  policy: (creatorPk: (name: string) => string) => Omit<SitePolicy, 'pubkey'>;
  /** Per-video decisions made after the videos exist (by title). */
  afterPublish?: (p: SitePolicy, address: (title: string) => string) => SitePolicy;
}

export const SITES: DemoSite[] = [
  {
    id: 'commons',
    port: 8090,
    readsGeneralRelays: true,
    policy: () => ({
      name: 'Commons',
      tagline: 'Everything on the open relays. You pay creators directly.',
      accent: '#ff5a3c',
      topics: {},
      creators: { mode: 'open' },
      commission: { percent: 5 },
    }),
  },
  {
    id: 'gamehub',
    port: 8091,
    relayPort: 7011,
    policy: () => ({
      name: 'GameHub',
      tagline: 'Games only. Free to watch: we pay the creators and show you one short ad.',
      accent: '#8b6cff',
      topics: { anyOf: ['gaming', 'speedrun', 'retro', 'procgen'], noneOf: ['politics'] },
      creators: { mode: 'open' },
      sponsor: { enabled: true, maxPerView: 40, dailyBudget: 2000, ad: { text: 'GameHub Pro: the same creators, no ads. (This is the ad.)', seconds: 3 } },
      commission: { percent: 10 },
      spam: { pow: { comment: 20 } },
    }),
    // GameHub chooses not to take its commission on one video.
    afterPublish: (p, address) => ({ ...p, commission: { percent: 10, waive: [address('A tour of retro colour palettes')] } }),
  },
  {
    id: 'calm',
    port: 8092,
    relayPort: 7012,
    policy: (creatorPk) => ({
      name: 'Calm Corner',
      tagline: 'A small, invite-only site for slow, quiet videos.',
      accent: '#36d399',
      topics: {},
      creators: { mode: 'invite-only', allow: [creatorPk('Kit Fox')] },
      // A small site: comments cost a little more work (creators comment free on their own videos).
      spam: { pow: { comment: 21 } },
    }),
    // Calm Corner declines one of its invited creator's videos.
    afterPublish: (p, address) => ({ ...p, videos: { reject: [address('Classic test card')] } }),
  },
];

/**
 * Curators: people who publish lists of videos (NIP-51) for viewers to follow
 * (GAPS D3). One asks a commission, which creators allow on some videos.
 */
export interface DemoCurator {
  name: string;
  about: string;
  lists: { d: string; title: string; description: string; commission?: number; picks: string[] }[];
}
export const CURATORS: DemoCurator[] = [
  {
    name: 'Mo Patterns',
    about: 'Lists of videos about rules, patterns and the shapes they make.',
    lists: [
      {
        d: 'patterns',
        title: 'Patterns from simple rules',
        description: 'Cellular automata and fractals: tiny rules, big pictures.',
        commission: 5,
        picks: ['Rule 110, explained badly', "Conway's Game of Life, from a random soup", 'Drifting across a Sierpiński fractal', 'Procedural dungeons from a single rule', "Speedrunning a level that doesn't exist"],
      },
    ],
  },
  {
    name: 'Quiet Hours',
    about: 'Slow videos for the end of the day.',
    lists: [{ d: 'wind-down', title: 'Wind down', description: 'Nothing happens, slowly.', picks: ['Slow gradients for focus', 'Zone plate, hypnotic', 'A tour of retro colour palettes'] }],
  },
];
