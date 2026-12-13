import { installHost, needEnv } from './harness.mjs';
const feed = needEnv('FEED');
installHost({ feed });
const query = needEnv('QUERY');
const p = await import('../index.mjs');
const r = await p.search({ query, kind: 'tracks', offset: 0 });
const t = r.tracks[0];
if (!t) { console.log('no tracks'); process.exit(0); }
for (const off of [0, 30, 30]) {
  const c = await p.comments({ id: t.id, offset: off, sort: 'hot' });
  console.log('offset', off, 'count', c.comments.length, 'first', c.comments[0]?.id, c.comments[0]?.text?.slice(0, 20), 'more', c.more);
}
