import { parseArgs } from 'node:util';
import { startSeeder } from '../lib/seeder.ts';

const { values: a } = parseArgs({ options: { out: { type: 'string', default: 'out' }, port: { type: 'string', default: '8081' } } });
const s = await startSeeder({
  port: Number(a.port),
  roots: { '/content': `${a.out}/public` },
});
console.log(`seeder serving encrypted content at ${s.url}/content/<contentId>/`);
