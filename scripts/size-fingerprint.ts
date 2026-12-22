/**
 * What the OHTTP relay can learn from response sizes (GAPS V1).
 *
 * Encrypted segments are public, so anyone can list every video's segment
 * sizes. The relay sees each answer's encrypted size: if a viewing's sequence
 * of sizes matches one video only, the relay knows what that address watched
 * without reading anything. Padding blurs sizes, at a price in bandwidth.
 *
 * For each padding policy this prints the bandwidth overhead and how many
 * videos share a viewing's fingerprint (its anonymity set: 1 means the relay
 * can tell which video it was) after the first segment, the first 3, and all.
 *
 * Usage: tsx scripts/size-fingerprint.ts [tube root, default out/tube]
 * (reads the creators' public manifests and the mirrors' blob sizes; writes nothing)
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { padme, padmeWithFloor } from 'bhttp-ts';
import type { SignedManifest } from '../src/lib/manifest.ts';

const root = process.argv[2] ?? 'out/tube';
const creators = await readdir(join(root, 'creators')).catch(() => [] as string[]);
const mirrors = (await readdir(root)).filter((d) => d.startsWith('mirror-')).map((d) => join(root, d));
const videos: { title: string; sizes: number[] }[] = [];
for (const c of creators) {
  for (const id of (await readdir(join(root, 'creators', c, 'public')).catch(() => [] as string[])).filter((x) => /^[0-9a-f]{32}$/.test(x))) {
    const m = (JSON.parse(await readFile(join(root, 'creators', c, 'public', id, 'manifest.json'), 'utf8')) as SignedManifest).manifest;
    const sizes: number[] = [];
    for (const s of m.segments) {
      let size = 0;
      for (const d of mirrors) size ||= await stat(join(d, s.cipherSha256)).then((x) => x.size, () => 0);
      sizes.push(size);
    }
    if (sizes.every(Boolean)) videos.push({ title: m.title, sizes });
  }
}
if (!videos.length) {
  console.error(`no published videos found under ${root}`);
  process.exit(1);
}

const pow2 = (n: number) => 2 ** Math.ceil(Math.log2(Math.max(1, n)));
const policies: [string, (n: number, all: number[]) => number][] = [
  ['none (exact sizes)', (n) => n],
  ['Padmé, 1 KiB floor (ohttp-ts default, now)', padmeWithFloor(1024)],
  ['next power of two', pow2],
  ['multiple of 1 MiB', (n) => Math.ceil(n / 2 ** 20) * 2 ** 20],
  ['every segment as large as the video\'s largest', (_, all) => padme(Math.max(...all))],
  ['every segment the size of the largest anywhere', () => Math.max(...videos.flatMap((v) => v.sizes))],
];
const total = videos.reduce((t, v) => t + v.sizes.reduce((a, b) => a + b, 0), 0);
console.log(`${videos.length} videos, ${videos.reduce((t, v) => t + v.sizes.length, 0)} segments, ${(total / 1e6).toFixed(1)} MB (${root})\n`);
console.log('padding policy'.padEnd(50) + 'overhead   anonymity set (median, smallest) after 1 / 3 / all segments');
for (const [name, pad] of policies) {
  const padded = videos.map((v) => v.sizes.map((n) => pad(n, v.sizes)));
  const bytes = padded.reduce((t, s) => t + s.reduce((a, b) => a + b, 0), 0);
  const sets = (k: number) => {
    const key = (s: number[]) => s.slice(0, k).join(',');
    const counts = new Map<string, number>();
    for (const s of padded) counts.set(key(s), (counts.get(key(s)) ?? 0) + 1);
    const per = padded.map((s) => counts.get(key(s))!).sort((a, b) => a - b);
    return `${per[Math.floor(per.length / 2)]}, ${per[0]}`;
  };
  console.log(`${name.padEnd(50)}${`${((bytes / total - 1) * 100).toFixed(0)}%`.padStart(8)}   ${sets(1)} / ${sets(3)} / ${sets(Infinity)}`);
}
