/**
 * Review of c200821 (MAXREVIEW3.md): files that hold keys, when they cannot be read. Money and identities hang on them.
 * Says what should hold: such a file is never replaced by new keys (as src/cli/keyserver.ts does it: "only where there is
 * none"). The third case needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { creatorDir, loadOrCreateCreator, recoveryFile } from '../src/tube/publish.ts';
import { loadSiteIdentity } from '../src/tube/site-server.ts';
import { Cleanup, MINT, newSk, noMint, setup } from './reviewret-lib.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { dirFor } from './maxreview3-lib.ts';

const cleanup = (t: TestContext) => {
  const clean = new Cleanup();
  t.after(clean.run);
  return clean;
};
/** What became of the file: its keys are still there, whether or not the program started. */
const kept = async (file: string, secrets: string[]) => {
  const now = await readFile(file, 'utf8');
  return secrets.every((x) => now.includes(x));
};

describe('a file with keys that cannot be read is not replaced by new keys', { timeout: 60_000 }, () => {
  it('a creator’s, read again as it is (control)', async (t) => {
    const root = await dirFor(cleanup(t));
    const first = await loadOrCreateCreator(root, 'Ada', 'draws');
    const again = await loadOrCreateCreator(root, 'Ada', 'draws');
    assert.equal(again.created, false);
    assert.equal(again.creator.words, first.creator.words);
  });

  it('a creator’s, with a comma too many after someone changed the description by hand', async (t) => {
    const root = await dirFor(cleanup(t));
    const { creator } = await loadOrCreateCreator(root, 'Ada', 'draws');
    const file = join(creatorDir(root, creator.slug), 'creator.json');
    const recovery = (JSON.parse(await readFile(recoveryFile(root, creator.slug), 'utf8')) as { words: string }).words;
    await writeFile(file, (await readFile(file, 'utf8')).replace('"draws"', '"draws and paints",'));
    const then = await loadOrCreateCreator(root, 'Ada').then((r) => (r.created ? 'a new creator was made under the same name' : 'it was read'), (e: Error) => `refused: ${e.message.slice(0, 80)}`);
    const [keys, cold] = [await kept(file, [creator.words!, creator.lockSk, creator.nostrSk]), await kept(recoveryFile(root, creator.slug), [recovery])];
    t.diagnostic(`${then}; the creator’s 12 words and keys are ${keys ? 'still there' : 'gone'}, the recovery words ${cold ? 'still there' : 'gone'}`);
    assert.ok(keys, 'the words, the key payments are locked to and the key that signs were written over: every video, and all money locked to that key, is lost');
    assert.ok(cold, 'and with them the recovery words, the only other way back');
  });

  it('a site’s (its commission is locked to it), damaged', async (t) => {
    const dir = await dirFor(cleanup(t));
    const { secrets } = await loadSiteIdentity(dir);
    const file = join(dir, 'site.json');
    await writeFile(file, (await readFile(file, 'utf8')).replace(/\}\s*$/, ''));
    await loadSiteIdentity(dir).catch(() => undefined);
    assert.ok(await kept(file, [secrets.payoutSk, secrets.nostrSk]), 'one missing bracket, and the key that commission is locked to was written over');
  });

  it('a storage host’s (a backup paid for ahead is locked to it), after one failed read', { skip: noMint || (process.getuid?.() === 0 && 'root reads every file') }, async (t) => {
    const clean = cleanup(t);
    const c = await setup(clean);
    const dir = join(c.root, 'host');
    const start = async () => {
      const h = await startSeeder({ name: 'H', dir, nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: c.pool, seedOnDemand: false, checkMs: 3_600_000, storage: { pricePerGBMonth: 10, periodSec: 3600 } });
      clean.add(() => h.close().catch(() => undefined));
      return h;
    };
    await (await start()).close();
    const file = join(dir, 'storage', 'endowment-key.json');
    const { sk } = JSON.parse(await readFile(file, 'utf8')) as { sk: string };
    await chmod(file, 0o200); // (stands for a disk or a network share that fails for a moment: this one read fails, the write after it does not)
    const then = await start().then(async (h) => (await h.close(), 'it started'), (e: Error) => `refused: ${e.message.slice(0, 90)}`);
    await chmod(file, 0o600);
    t.diagnostic(`${then}; the key is ${(await kept(file, [sk])) ? 'still there' : 'gone'}`);
    assert.ok(await kept(file, [sk]), 'every period paid for ahead is locked to that key: the host never gets them');
  });
});
