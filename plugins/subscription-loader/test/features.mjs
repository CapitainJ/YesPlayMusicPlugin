import { installHost, needEnv } from './harness.mjs';
const feed = needEnv('FEED');
installHost({ feed });
const query = needEnv('QUERY');
const p = await import('../index.mjs');
const line = (s) => console.log('\n== ' + s);

line('home');
const h = await p.home();
console.log('sections', h.sections.length, 'tabs', h.tabs.length);
for (const s of h.sections.slice(0, 4)) console.log(' ', s.title, s.playlists?.length);
if (h.sections[0]?.playlists?.[0]) {
  const pl = h.sections[0].playlists[0];
  line('playlist ' + pl.name);
  try {
    const d = await p.playlist({ id: pl.id });
    console.log('tracks', d.tracks.length, 'more?', d.trackCount, 'first', d.tracks[0]?.name);
    if (d.tracks[0]) {
      const st = await p.stream({ id: d.tracks[0].id, quality: 'standard' });
      console.log('stream', st.url.slice(0, 80));
    }
  } catch (e) { console.log('ERR', e.message); }
}

line('albums');
try {
  const r = await p.search({ query, kind: 'albums', offset: 0 });
  console.log(query, 'albums', r.albums.length, 'more', r.more, r.albums[0]?.name);
  if (r.albums[0]) {
    const d = await p.album({ id: r.albums[0].id });
    console.log('  album tracks', d.tracks.length, d.tracks[0]?.name, d.album?.name);
  }
} catch (e) { console.log(query, 'ERR', e.message); }

line('artists');
try {
  const r = await p.search({ query, kind: 'artists', offset: 0 });
  console.log('artists', r.artists.length, r.artists[0]?.name);
  if (r.artists[0]) {
    const d = await p.artist({ id: r.artists[0].id });
    console.log('artist tracks', d.tracks.length, d.tracks[0]?.name);
  }
} catch (e) { console.log('ERR', e.message); }

line('playlists');
try {
  const r = await p.search({ query, kind: 'playlists', offset: 0 });
  console.log('playlists', r.playlists.length, r.playlists[0]?.name);
  if (r.playlists[0]) {
    const d = await p.playlist({ id: r.playlists[0].id });
    console.log('playlist tracks', d.tracks.length, d.tracks[0]?.name);
  }
} catch (e) { console.log('ERR', e.message); }

line('paging');
try {
  const a = await p.search({ query, kind: 'tracks', offset: 0 });
  const b = await p.search({ query, kind: 'tracks', offset: 30 });
  console.log('page1', a.tracks.length, 'page2', b.tracks.length, 'overlap', a.tracks.filter(x => b.tracks.some(y => y.id === x.id)).length);
} catch (e) { console.log('ERR', e.message); }
