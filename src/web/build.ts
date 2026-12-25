import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

/**
 * Bundle the browser apps (hls.js + cashu-ts + shared lib code):
 * the single-video player into player/app.js and the video site into tube/app.js.
 */
export async function buildWeb() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const common = { bundle: true, format: 'esm', platform: 'browser', target: 'es2022', sourcemap: true, logLevel: 'warning' } as const;
  await Promise.all([
    build({ ...common, entryPoints: [`${root}src/web/main.ts`], outfile: `${root}player/app.js` }),
    build({ ...common, entryPoints: [`${root}src/web/tube/app.ts`], outfile: `${root}tube/app.js` }),
    // Proof-of-work miner for comments and wanted notes, loaded by tube/app.js as a Web Worker.
    build({ ...common, entryPoints: [`${root}src/web/tube/pow-worker.ts`], outfile: `${root}tube/pow-worker.js` }),
    // Checks what Nostr relays answer, off the page's thread.
    build({ ...common, entryPoints: [`${root}src/web/tube/check-worker.ts`], outfile: `${root}tube/check-worker.js` }),
    // Searches a downloaded index, off the page's thread.
    build({ ...common, entryPoints: [`${root}src/web/tube/fullsearch-worker.ts`], outfile: `${root}tube/fullsearch-worker.js` }),
    build({ ...common, entryPoints: [`${root}src/web/vault/vault.ts`], outfile: `${root}vault/app.js` }),
  ]);
  return { player: `${root}player`, tube: `${root}tube`, vault: `${root}vault` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await buildWeb();
  console.log(`built ${out.player}/app.js, ${out.tube}/app.js and ${out.vault}/app.js`);
}
