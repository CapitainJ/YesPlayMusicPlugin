import { installHost, needEnv } from './harness.mjs';
const feed = needEnv('FEED');
installHost({ feed });
const query = needEnv('QUERY');
const p = await import('../index.mjs');
const r = await p.search({ query, kind: 'tracks', offset: 0 });
const t = r.tracks[0];
if (!t) { console.log('no tracks'); process.exit(0); }
for (const q of ['standard', 'high', 'lossless']) {
  try {
    const s = await p.stream({ id: t.id, quality: q });
    console.log(q, '->', s.quality, s.type, s.url.slice(0, 70));
  } catch (e) { console.log(q, 'ERR', e.message, e.code); }
}
