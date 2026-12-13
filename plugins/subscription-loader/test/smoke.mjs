import { installHost, needEnv } from './harness.mjs';
const feed = needEnv('FEED');
installHost({ feed });
const query = needEnv('QUERY');
const plugin = await import('../index.mjs');

function head(t) {
  return t ? `${t.name} — ${(t.artists || []).map((a) => a.name).join('/')} [${t.duration}ms] ${t.id}` : '(none)';
}

const r = await plugin.search({ query, kind: 'tracks', offset: 0 });
console.log(`\n== search "${query}": ${r.tracks.length} tracks, more=${r.more}`);
for (const t of r.tracks.slice(0, 3)) console.log(' ', head(t));
if (r.tracks[0]) {
  try {
    const s = await plugin.stream({ id: r.tracks[0].id, quality: 'high' });
    console.log('  stream:', s.url.slice(0, 120), s.type || '', s.quality);
  } catch (e) { console.log('  stream ERR:', e.message); }
  try {
    const l = await plugin.lyrics({ id: r.tracks[0].id });
    console.log('  lyrics:', (l.lrc || '').slice(0, 60).replace(/\n/g, ' / ') || '(none)');
  } catch (e) { console.log('  lyrics ERR:', e.message); }
}
