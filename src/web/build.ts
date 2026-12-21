import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

/** Bundle the web player (hls.js + cashu-ts + shared lib code) into player/app.js. */
export async function buildWeb() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({
    entryPoints: [`${root}src/web/main.ts`],
    outfile: `${root}player/app.js`,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    sourcemap: true,
    logLevel: 'warning',
  });
  return `${root}player`;
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(`built ${await buildWeb()}/app.js`);
