/** The demo's creators and videos (generated test patterns, so nothing needs downloading). */
export interface DemoVideo {
  title: string;
  summary: string;
  hashtags: string[];
  source: string;
  seconds: number;
  tone: number;
}
export interface DemoCreator {
  name: string;
  about: string;
  price: number;
  /** In the demo, one relay and one mirror refuse this creator. */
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
      { title: 'Drifting across a Sierpiński fractal', summary: 'Thirty-six seconds of a self-similar triangle pattern sliding past. The same shape at every scale.', hashtags: ['math', 'fractals'], source: `sierpinski=${S}:seed=7:jump=2`, seconds: 36, tone: 220 },
      { title: "Conway's Game of Life, from a random soup", summary: 'A random starting grid left to run. Gliders appear around the ten-second mark.', hashtags: ['math', 'cellular-automata'], source: `life=${S}:mold=10:ratio=0.2:life_color=#36d399:death_color=#0b2a1d`, seconds: 24, tone: 330 },
    ],
  },
  {
    name: 'Rosa Quill',
    about: 'Independent commentary. Dropped by two platforms; still publishing.',
    price: 1,
    censored: true,
    videos: [
      { title: 'Why I publish without a platform', summary: 'What changes when nobody can switch you off: your audience pays you, and your videos live wherever people choose to keep them.', hashtags: ['independent', 'commentary'], source: `smptehdbars=${S}`, seconds: 20, tone: 523 },
      { title: 'Rule 110, explained badly', summary: 'A one-dimensional cellular automaton that turns out to be Turing complete.', hashtags: ['math', 'commentary', 'cellular-automata'], source: `cellauto=${S}:rule=110:scroll=1`, seconds: 28, tone: 392 },
    ],
  },
  {
    name: 'Kit Fox',
    about: 'Calm screens for busy days.',
    price: 2,
    videos: [
      { title: 'Slow gradients for focus', summary: 'Colour drifting slowly across the screen. Nothing happens, on purpose.', hashtags: ['calm', 'ambient'], source: `gradients=${S}:speed=0.008`, seconds: 32, tone: 174 },
      { title: 'Zone plate, hypnotic', summary: 'A moving zone plate: the test pattern that makes video codecs sweat.', hashtags: ['calm', 'test-card'], source: `zoneplate=${S}:kt2=2:kx2=60:ky2=60`, seconds: 16, tone: 261 },
      { title: 'Classic test card', summary: 'The test card, with a 440 Hz tone. For checking that everything works.', hashtags: ['test-card'], source: `testsrc2=${S}`, seconds: 12, tone: 440 },
    ],
  },
];
