/**
 * A free mirror that serves packaged videos by hash, as a Blossom server does
 * (`/<sha256>` for a segment, `/<sha256>.json` for a signed manifest): what a
 * paid seeder copies from (src/tube/seeder.ts `seed`). Videos packaged with
 * packageContent are served from their files, so no fixed port and no Nostr
 * publishing are needed.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { levelCount, segmentAt } from '../../src/lib/manifest.ts';
import type { PackageResult } from '../../src/lib/packager.ts';

export async function blobHost(videos: PackageResult[]) {
  const blobs = new Map<string, Uint8Array>();
  const manifestSha = new Map<string, string>();
  for (const v of videos) {
    const raw = new Uint8Array(await readFile(join(v.publicDir, 'manifest.json')));
    const sha = createHash('sha256').update(raw).digest('hex');
    blobs.set(`${sha}.json`, raw);
    manifestSha.set(v.contentId, sha);
    const m = v.signed.manifest;
    for (let l = 0; l < levelCount(m); l++)
      for (let i = 0; i < m.segments.length; i++) {
        const seg = segmentAt(m, l, i)!;
        blobs.set(seg.cipherSha256, new Uint8Array(await readFile(join(v.publicDir, seg.uri))));
      }
  }
  const server = createServer((req, res) => {
    const name = new URL(req.url ?? '/', 'http://x').pathname.slice(1);
    const b = blobs.get(name);
    if (!b) return void res.writeHead(404).end('not found');
    res.writeHead(200, { 'Content-Type': name.endsWith('.json') ? 'application/json' : 'video/mp2t' }).end(b);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    /** The hash a seeder seeds a video by: its signed manifest's. */
    manifestSha: (v: PackageResult) => manifestSha.get(v.contentId)!,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A free mirror that is always busy (503, as a mirror past its capacity answers): for viewings whose bytes must come from a seeder. */
export async function busyMirror() {
  const server = createServer((_req, res) => void res.writeHead(503, { 'X-Reason': 'busy: over capacity' }).end('busy'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}
