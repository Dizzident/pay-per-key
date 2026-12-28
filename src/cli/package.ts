import { mkdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { generateCreatorKeys, type CreatorKeys } from '../lib/crypto.ts';
import { keyFile } from '../lib/key-file.ts';
import { packageContent } from '../lib/packager.ts';

const { values: a } = parseArgs({
  options: {
    input: { type: 'string' },
    generate: { type: 'string', default: '12' },
    title: { type: 'string', default: 'Test pattern' },
    'segment-seconds': { type: 'string', default: '4' },
    price: { type: 'string', default: '1' },
    'min-buy': { type: 'string', default: '0' },
    unit: { type: 'string', default: 'sat' },
    'key-server': { type: 'string', default: 'http://127.0.0.1:8082' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    out: { type: 'string', default: 'out' },
    'creator-key': { type: 'string', default: 'out/creator.json' },
  },
});

await mkdir(a.out!, { recursive: true });
const { keys: creator, made } = await keyFile<CreatorKeys>(a['creator-key']!, generateCreatorKeys);
if (made) console.log(`created creator key ${creator.publicKey} -> ${a['creator-key']}`);

const r = await packageContent({
  input: a.input,
  generateSeconds: Number(a.generate),
  title: a.title!,
  segmentSeconds: Number(a['segment-seconds']),
  pricePerSegment: Number(a.price),
  minBuy: Number(a['min-buy']),
  unit: a.unit!,
  keyServer: a['key-server']!,
  mints: [a.mint!],
  creator,
  outDir: a.out!,
});
console.log(`packaged "${a.title}" as ${r.contentId}: ${r.signed.manifest.segments.length} encrypted segments`);
console.log(`  public  (mirror anywhere): ${r.publicDir}`);
console.log(`  private (key server only): ${r.privateDir}`);
