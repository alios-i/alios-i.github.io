// Serverless data layer: talks to public Piped / Invidious instances straight from the browser.
// Instances are discovered live, tried in order, and the one that works is remembered.
'use strict';
const D = (() => {
  const FALLBACK_PIPED = ['https://pipedapi.kavin.rocks', 'https://pipedapi.adminforge.de', 'https://api.piped.private.coffee', 'https://pipedapi.leptons.xyz', 'https://pipedapi.reallyaweso.me', 'https://pipedapi.drgns.space', 'https://pipedapi.nosebs.ru'];
  const FALLBACK_INV = ['https://inv.nadeko.net', 'https://yewtu.be', 'https://invidious.nerdvpn.de', 'https://invidious.privacyredirect.com'];
  const LS = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const LSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  const timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
  async function getJSON(url, ms = 8000) {
    const r = await fetch(url, { signal: timeout(ms) });
    if (!r.ok) throw new Error(r.status);
    return r.json();
  }

  // ---- instance lists ----
  let lists = null;
  async function loadLists() {
    if (lists) return lists;
    const c = LS('inst', null);
    if (c && Date.now() - c.t < 6 * 3600e3) return (lists = c);
    const out = { t: Date.now(), piped: [], inv: [] };
    await Promise.allSettled([
      getJSON('https://piped-instances.kavin.rocks/', 6000).then((a) => { out.piped = a.map((x) => x.api_url).filter(Boolean); }),
      getJSON('https://api.invidious.io/instances.json?sort_type=health', 6000).then((a) => { out.inv = a.filter(([, i]) => i.api && i.cors && i.type === 'https').map(([, i]) => i.uri); }),
    ]);
    out.piped = [...new Set([...out.piped, ...FALLBACK_PIPED])].map((u) => u.replace(/\/$/, ''));
    out.inv = [...new Set([...out.inv, ...FALLBACK_INV])].map((u) => u.replace(/\/$/, ''));
    lists = out; LSet('inst', out); return out;
  }
  const good = LS('good', { piped: null, inv: null });
  const bad = new Map(); // url -> until
  const order = (arr, kind) => {
    const g = good[kind], now = Date.now();
    return [...(g ? [g] : []), ...arr.filter((u) => u !== g)].filter((u) => !(bad.get(u) > now));
  };
  // Try instances one by one until fn(base) succeeds.
  async function tryKind(kind, fn, max = 6) {
    const L = await loadLists(); let err, n = 0;
    for (const base of order(L[kind], kind)) {
      if (n++ >= max) break;
      try { const r = await fn(base); good[kind] = base; LSet('good', good); return r; }
      catch (e) { err = e; bad.set(base, Date.now() + 5 * 60e3); }
    }
    throw err || new Error('no ' + kind + ' instance');
  }
  async function any(pipedFn, invFn) {
    try { return await tryKind('piped', pipedFn); }
    catch (e1) { try { return await tryKind('inv', invFn, 4); } catch (e2) { throw new Error('All public servers failed. Try again in a minute.'); } }
  }

  // ---- normalizers ----
  const th = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
  const pid = (u) => (u || '').match(/[?&]v=([\w-]{11})/)?.[1];
  const pCard = (x) => { const id = pid(x.url); return id && x.title ? { id, title: x.title, channel: x.uploaderName || '', thumb: th(id), duration: x.duration > 0 ? x.duration : 0, views: x.views > 0 ? Intl.NumberFormat('en', { notation: 'compact' }).format(x.views) + ' views' : '', published: x.uploadedDate || '' } : null; };
  const iCard = (x) => x.videoId && x.title ? { id: x.videoId, title: x.title, channel: x.author || '', thumb: th(x.videoId), duration: x.lengthSeconds || 0, views: x.viewCountText || '', published: x.publishedText || '' } : null;
  const clean = (a) => [...new Map(a.filter(Boolean).map((x) => [x.id, x])).values()];

  // ---- public API ----
  const search = (q) => any(
    async (b) => { const r = await getJSON(`${b}/search?q=${encodeURIComponent(q)}&filter=videos`); return { items: clean(r.items.map(pCard)) }; },
    async (b) => ({ items: clean((await getJSON(`${b}/api/v1/search?q=${encodeURIComponent(q)}&type=video`)).map(iCard)) }));
  const suggest = async (q) => { try { return { items: await tryKind('piped', (b) => getJSON(`${b}/suggestions?query=${encodeURIComponent(q)}`, 3500), 2) }; } catch { return { items: [] }; } };
  const home = () => any(
    async (b) => ({ items: clean((await getJSON(`${b}/trending?region=US`)).map(pCard)) }),
    async (b) => ({ items: clean((await getJSON(`${b}/api/v1/trending?type=music`)).map(iCard)) }));

  // Resolve a playable URL. Also caches related videos from the same response.
  const rcache = new Map();
  async function resolve(id, audio) {
    const key = id + (audio ? 'a' : 'v'), hit = rcache.get(key);
    if (hit && hit.exp > Date.now()) return hit;
    const out = await any(
      async (b) => {
        const s = await getJSON(`${b}/streams/${id}`, 10000);
        if (s.error) throw new Error(s.error);
        const related = clean((s.relatedStreams || []).map(pCard));
        let url, mime;
        if (audio) {
          const a = (s.audioStreams || []).filter((x) => /mp4|m4a/.test(x.mimeType || x.format || '')).sort((x, y) => y.bitrate - x.bitrate)[0];
          if (a) { url = a.url; mime = 'audio/mp4'; }
        } else {
          const m = (s.videoStreams || []).filter((x) => !x.videoOnly && /mp4/.test(x.mimeType || '')).sort((x, y) => parseInt(y.quality) - parseInt(x.quality))[0];
          if (m) { url = m.url; mime = 'video/mp4'; }
        }
        if (!url && s.hls) { url = s.hls; mime = 'application/vnd.apple.mpegurl'; } // Safari plays HLS natively
        if (!url) throw new Error('no playable stream');
        return { url, mime, related, meta: { title: s.title, channel: s.uploader, duration: s.duration } };
      },
      async (b) => {
        const s = await getJSON(`${b}/api/v1/videos/${id}?local=true`, 10000);
        const related = clean((s.recommendedVideos || []).map(iCard));
        let f;
        if (audio) f = (s.adaptiveFormats || []).filter((x) => /audio\/mp4/.test(x.type)).sort((a, b2) => b2.bitrate - a.bitrate)[0];
        else f = (s.formatStreams || []).filter((x) => /mp4/.test(x.type)).sort((a, b2) => parseInt(b2.qualityLabel) - parseInt(a.qualityLabel))[0];
        if (!f) throw new Error('no playable stream');
        const url = f.url.startsWith('http') ? f.url : b + f.url;
        return { url, mime: audio ? 'audio/mp4' : 'video/mp4', related, meta: { title: s.title, channel: s.author, duration: s.lengthSeconds } };
      });
    out.exp = Date.now() + 40 * 60e3; rcache.set(key, out); return out;
  }
  const related = async (id) => { const hit = rcache.get(id + 'v') || rcache.get(id + 'a'); if (hit) return { items: hit.related.filter((x) => x.id !== id) }; return { items: (await resolve(id, false)).related.filter((x) => x.id !== id) }; };
  return { search, suggest, home, resolve, related };
})();
