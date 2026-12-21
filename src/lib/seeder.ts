import { createServer, type Server } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.json': 'application/json',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

/**
 * A dumb static file host for the public, encrypted content. It stands in for
 * BitTorrent / IPFS / any mirror: it holds nothing secret, earns nothing and
 * can be replaced by anyone, which is what makes the content hard to censor.
 */
export async function startSeeder(opts: { roots: Record<string, string>; port?: number; host?: string }): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const roots = Object.entries(opts.roots).map(([prefix, dir]) => [prefix.replace(/\/$/, ''), resolve(dir)] as const);
  const server = createServer(async (req, res) => {
    const headers = { 'Access-Control-Allow-Origin': '*' };
    try {
      const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
      if (path === '/favicon.ico') return res.writeHead(204, headers).end();
      if (path === '/' && roots.some(([p]) => p === '/player')) return res.writeHead(302, { ...headers, Location: '/player/' }).end();
      for (const [prefix, dir] of roots) {
        if (path !== prefix && !path.startsWith(prefix + '/')) continue;
        let file = normalize(join(dir, path.slice(prefix.length)));
        if (file !== dir && !file.startsWith(dir + sep)) break;
        if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
        const body = await readFile(file);
        res.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
        return res.end(body);
      }
      res.writeHead(404, headers).end('not found');
    } catch {
      res.writeHead(404, headers).end('not found');
    }
  });
  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((r) => server.listen(opts.port ?? 0, host, r));
  const addr = server.address();
  const url = `http://${host}:${typeof addr === 'object' && addr ? addr.port : opts.port}`;
  return { server, url, close: () => new Promise((r) => server.close(() => r())) };
}
