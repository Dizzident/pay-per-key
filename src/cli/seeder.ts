import { parseArgs } from 'node:util';
import { startSeeder } from '../lib/seeder.ts';
import { buildWeb } from '../web/build.ts';

const { values: a } = parseArgs({ options: { out: { type: 'string', default: 'out' }, port: { type: 'string', default: '8081' } } });
const { player: playerDir } = await buildWeb();
const s = await startSeeder({ port: Number(a.port), roots: { '/content': `${a.out}/public`, '/player': playerDir } });
console.log(`seeder serving encrypted content at ${s.url}/content/<contentId>/`);
console.log(`web player: ${s.url}/player/`);
