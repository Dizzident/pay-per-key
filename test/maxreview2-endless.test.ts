/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): answers without an end (src/lib/read-limit.ts is not used everywhere
 * yet). Says what should hold. Needs nothing.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { defaultGateway, fetchGatewayPins } from '../src/lib/ohttp.ts';
import { listen } from './reviewret-lib.ts';

it('the keys of a seeder’s OHTTP gateway, some hundred bytes, are not read to the end when there is no end', { timeout: 40_000 }, async (t) => {
  // As much as it is let send, up to 300 MB (an attacker would not stop there).
  const chunk = Buffer.alloc(1 << 20, 'x');
  let mb = 0;
  let over = false;
  const flood = async (res: ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'application/ohttp-keys' });
    let gone = false;
    let go = () => {};
    res.on('close', () => ((gone = true), go()));
    res.on('drain', () => go());
    for (; mb < 300 && !gone; mb++) if (!res.write(chunk)) await new Promise<void>((r) => (go = r));
    over = true;
    res.destroy();
  };
  const seeder = await listen((_, res) => void flood(res));
  t.after(seeder.close);
  // What a creator's retainer agent does for each seeder it paid whose offer pins no keys (src/tube/retainer.ts, publishList).
  const got = await fetchGatewayPins(defaultGateway(seeder.url)).then((k) => `${k.length} keys`, (e: Error) => e.message);
  for (let i = 0; i < 50 && !over; i++) await new Promise((r) => setTimeout(r, 100));
  t.diagnostic(`it took ${mb} MB of the answer (${got})`);
  assert.ok(mb < 24, `${mb} MB read into the memory of a program that runs unattended (it has 10 s for one)`);
});
