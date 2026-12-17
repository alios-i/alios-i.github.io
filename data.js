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
  const order = (arr, kind, op) => {
    const g = good[kind], now = Date.now();
    const all = [...(g ? [g] : []), ...arr.filter((u) => u !== g)];
    const ok = all.filter((u) => !(bad.get(op + u) > now));
    return ok.length ? ok : all; // if everything is blacklisted, just retry everything
  };
  // Try instances in parallel batches of 3 until fn(base) succeeds; collect reasons.
  const reasons = [];
  async function tryKind(kind, fn, max = 9, op = 'x') {
    const L = await loadLists(); const list = order(L[kind], kind, op).slice(0, max);
    for (let i = 0; i < list.length; i += 3) {
      const batch = list.slice(i, i + 3);
      try {
        const { base, r } = await Promise.any(batch.map(async (base) => {
          try { return { base, r: await fn(base) }; }
          catch (e) { bad.set(op + base, Date.now() + 60e3); reasons.push(`${kind}:${new URL(base).host} ${e.name === 'AbortError' ? 'timeout' : e.message}`); throw e; }
        }));
        good[kind] = base; LSet('good', good); return r;
      } catch {}
    }
    throw new Error('no ' + kind + ' instance worked');
  }
  async function any(pipedFn, invFn, op = 'x') {
    reasons.length = 0;
    try { return await tryKind('piped', pipedFn, 9, op); }
    catch { try { return await tryKind('inv', invFn, 6, op); } catch {
      const tally = {}; reasons.forEach((x) => { const k = x.split(' ').slice(1).join(' '); tally[k] = (tally[k] || 0) + 1; });
      const top = Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, n]) => `${k} ×${n}`).join('; ');
      const e = new Error(`[v5] All servers failed (${reasons.length} tried): ${top || 'unreachable'}`); e.details = reasons.slice(); throw e; } }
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
    async (b) => ({ items: clean((await getJSON(`${b}/api/v1/search?q=${encodeURIComponent(q)}&type=video`)).map(iCard)) }), 'search');
  const suggest = async (q) => { try { return { items: await tryKind('piped', (b) => getJSON(`${b}/suggestions?query=${encodeURIComponent(q)}`, 3500), 2) }; } catch { return { items: [] }; } };
  const home = () => any(
    async (b) => ({ items: clean((await getJSON(`${b}/trending?region=US`)).map(pCard)) }),
    async (b) => ({ items: clean((await getJSON(`${b}/api/v1/trending?type=music`)).map(iCard)) }), 'home');

  // Resolve a playable URL. Also caches related videos from the same response.
  // Returns {url, mime, audioUrl?}: when audioUrl is set the app plays video-only + audio in sync.
  const rcache = new Map();
  const h = (x) => parseInt(x.quality || x.qualityLabel || x.height) || 0;
  const VEL = document.createElement('video');
  const typeOf = (x) => { const m = x.mimeType || x.type || 'video/mp4'; return /codecs/.test(m) || !x.codec ? m : `${m}; codecs="${x.codec}"`; };
  const playable = (x) => { try { return VEL.canPlayType(typeOf(x)) !== ''; } catch { return true; } };
  const pickVideo = (arr) => { const ok = arr.filter(playable), pool = ok.length ? ok : arr; return pool.filter((x) => h(x) <= 720).sort((a, b) => h(b) - h(a))[0] || pool.sort((a, b) => h(a) - h(b))[0]; };
  const codecOf = (x) => ((x.codec || x.type || x.mimeType || '').match(/avc1|vp9|vp09|av01/i) || [''])[0].replace(/vp09/i, 'vp9').replace(/av01/i, 'av1').replace(/avc1/i, 'h264');
  const isAvc = (x) => /avc1/i.test(x.codec || x.mimeType || x.type || '');
  async function resolve(id, audio) {
    const key = id + (audio ? 'a' : 'v'), hit = rcache.get(key);
    if (hit && hit.exp > Date.now()) return hit;
    const out = await any(
      async (b) => {
        const s = await getJSON(`${b}/streams/${id}`, 9000);
        if (s.error || s.message) throw new Error(String(s.message || s.error).slice(0, 60));
        const related = clean((s.relatedStreams || []).map(pCard));
        const meta = { title: s.title, channel: s.uploader, duration: s.duration };
        const aS = s.audioStreams || [];
        const aud = aS.filter((x) => /mp4|m4a/i.test(x.mimeType || '') || x.format === 'M4A').sort((x, y) => y.bitrate - x.bitrate)[0] || aS.sort((x, y) => y.bitrate - x.bitrate)[0];
        if (audio) { if (aud) return { url: aud.url, mime: aud.mimeType || 'audio/mp4', related, meta }; }
        else {
          const vs = s.videoStreams || [];
          const muxed = pickVideo(vs.filter((x) => !x.videoOnly && /mp4/i.test(x.mimeType || '')));
          if (muxed) return { url: muxed.url, mime: 'video/mp4', related, meta, label: h(muxed) + 'p' };
          if (s.hls) return { url: s.hls, mime: 'application/vnd.apple.mpegurl', related, meta };
          const voAll = vs.filter((x) => x.videoOnly);
          const vo = pickVideo(voAll.filter(isAvc)) || pickVideo(voAll.filter((x) => /mp4/i.test(x.mimeType || ''))) || pickVideo(voAll);
          if (vo && aud) return { url: vo.url, audioUrl: aud.url, mime: 'video/mp4', related, meta, label: h(vo) + 'p ' + codecOf(vo) };
        }
        if (s.hls) return { url: s.hls, mime: 'application/vnd.apple.mpegurl', related, meta };
        throw new Error('no playable stream');
      },
      async (b) => {
        const s = await getJSON(`${b}/api/v1/videos/${id}?local=true`, 9000);
        if (s.error) throw new Error(String(s.error).slice(0, 60));
        const related = clean((s.recommendedVideos || []).map(iCard));
        const meta = { title: s.title, channel: s.author, duration: s.lengthSeconds };
        const abs = (u) => (u.startsWith('http') ? u : b + u);
        const ad = s.adaptiveFormats || [];
        const aud = ad.filter((x) => /audio\/mp4/.test(x.type)).sort((x, y) => y.bitrate - x.bitrate)[0] || ad.filter((x) => /^audio\//.test(x.type)).sort((x, y) => y.bitrate - x.bitrate)[0];
        if (audio) { if (aud) return { url: abs(aud.url), mime: 'audio/mp4', related, meta }; }
        else {
          const muxed = pickVideo((s.formatStreams || []).filter((x) => /mp4/.test(x.type)));
          if (muxed) return { url: abs(muxed.url), mime: 'video/mp4', related, meta, label: h(muxed) + 'p' };
          if (s.hlsUrl) return { url: abs(s.hlsUrl), mime: 'application/vnd.apple.mpegurl', related, meta };
          const vAll = ad.filter((x) => /^video\//.test(x.type));
          const vo = pickVideo(vAll.filter(isAvc)) || pickVideo(vAll.filter((x) => /mp4/.test(x.type))) || pickVideo(vAll);
          if (vo && aud) return { url: abs(vo.url), audioUrl: abs(aud.url), mime: 'video/mp4', related, meta, label: h(vo) + 'p ' + codecOf(vo) };
        }
        throw new Error('no playable stream');
      }, 'stream');
    if (audio) out.label = 'Audio only'; out.exp = Date.now() + 40 * 60e3; rcache.set(key, out); return out;
  }
  const related = async (id) => { const hit = rcache.get(id + 'v') || rcache.get(id + 'a'); if (hit) return { items: hit.related.filter((x) => x.id !== id) }; return { items: (await resolve(id, false)).related.filter((x) => x.id !== id) }; };
  return { search, suggest, home, resolve, related };
})();
