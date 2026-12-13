import { installHost, needEnv } from './harness.mjs';
const feed = needEnv('FEED');
installHost({ feed });
const query = needEnv('QUERY');
const p = await import('../index.mjs');
const r = await p.search({ query, kind: 'tracks', offset: 0 });
const t = r.tracks[0];
if (!t) { console.log('no tracks'); process.exit(0); }
console.log('track', t.name, 'album', t.album.name, t.album.id);
try {
  const a = await p.album({ id: t.album.id });
  console.log('album', a.album.name, a.tracks.length, a.tracks[0]?.name);
} catch (e) { console.log('ERR', e.message); }
