/**
 * Review 12 (REVIEW12.md): a viewer has paid for a channel at the mint, and its message to the key server (`POST
 * /channel/open`) is lost on the way, or the answer is: a line that breaks, a relay that starts again. The key server takes
 * the same opening twice (src/lib/spilman/receiver.ts, `openChannel`). Says what should hold: the next try uses the channel
 * that is paid for, and locks no money in a second one. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, wallet } from './reviewret-lib.ts';
import { keyServer } from './maxreview3-lib.ts';

describe('a channel that is paid for, and whose opening', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, lost] of [['arrives, but its answer is lost (control)', 'answer'], ['is lost on the way', 'request'], ['finds the key server just stopping', 'stopping']] as const)
    it(`${title}: it is used at the next try, and no other is paid for`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const { ks, keyUrl } = await keyServer(clean, MINT, 16, { channels: {} });
      let lose = 2; // (twice: also if it is sent again at once)
      const line = await listen(async (req, res) => {
        const body = await bodyOf(req);
        const cut = req.url === '/channel/open' && lose-- > 0;
        if (cut && lost === 'request') return void req.socket.destroy();
        if (cut && lost === 'stopping') return void res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '10', Connection: 'close' }).end('shutting down'); // (as InFlight.serve does)
        const r = await fetch(ks.url + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^(x-|content-type)/.test(k))) as Record<string, string>, ...(body.length && { body }) });
        const text = Buffer.from(await r.arrayBuffer());
        if (cut) return void req.socket.destroy();
        res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !/^(content-length|transfer-encoding|connection)$/.test(k)))).end(text);
      });
      clean.add(line.close);
      const w = await wallet(100);
      const payer = await ChannelPayer.load(w);
      const before = w.balance;
      const tries: string[] = [];
      while (tries.length < 5 && tries.at(-1) !== '200')
        tries.push(await payer.buy(line.url, keyUrl(0).replace(ks.url, line.url), 1, { capacity: 16, lifetime: 3600, scope: 'one viewing' }).then((r) => String(r.res.status), (e: Error) => e.message));
      t.diagnostic(`tries: ${tries.join(', ')}; ${before - w.balance} sat locked, in ${payer.list().length} channel(s)`);
      assert.equal(tries.at(-1), '200', 'control: the line is good again, and it has the key');
      assert.equal(payer.list().length, 1, 'the channel is given up (its money waits for its end, an hour), and another one paid for');
      assert.ok(before - w.balance <= 20);
    });
});
