import { installHost, needEnv } from './harness.mjs';
installHost();
const feed = needEnv('FEED');
const p = await import('../index.mjs');
console.log(await p.testConnection({ settings: { feed } }));
