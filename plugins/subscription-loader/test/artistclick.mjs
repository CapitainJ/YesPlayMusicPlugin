import { installHost, needEnv } from './harness.mjs';
const feed = needEnv('FEED');
installHost({ feed });
const query = needEnv('QUERY');
const p = await import('../index.mjs');
const r = await p.search({ query, kind: 'tracks', offset: 0 });
const t = r.tracks[0];
if (!t) { console.log('no tracks'); process.exit(0); }
console.log('track', t.name, 'artist', t.artists[0].name, t.artists[0].id);
try {
  const a = await p.artist({ id: t.artists[0].id });
  console.log('artist page', a.artist.name, a.tracks.length, a.tracks[0]?.name);
  const a2 = await p.artist({ id: t.artists[0].id });
  console.log('again', a2.tracks.length);
} catch (e) { console.log('ERR', e.message); }
