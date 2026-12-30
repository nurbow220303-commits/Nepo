import { DurableObject } from 'cloudflare:workers';

// «Наш Оскар» — сервер. Все данные в одном Durable Object (SQLite).
const WHO = ['nepo', 'dana'];
const MAX_FAILS = 8;
const LOCK_MS = 30 * 60 * 1000;
const META_TTL = 7 * 24 * 3600 * 1000;
const MISS_TTL = 24 * 3600 * 1000;
const MAX_POSTER = 1900 * 1024;
const CINE = 'https://v3-cinemeta.strem.io';

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
// Тот же формат, что и в первой версии приложения, — старые PIN подходят.
async function pinHash(who, pin) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`oscar26|${who}|${pin}`)));
}
const newToken = () => hex(crypto.getRandomValues(new Uint8Array(24)));
const okId = id => /^[a-z]\d{1,14}$/.test(id || '');

const GENRES = {
  Action: 'Боевик', Adventure: 'Приключения', Animation: 'Мультфильм', Biography: 'Биография', Comedy: 'Комедия',
  Crime: 'Криминал', Documentary: 'Документальный', Drama: 'Драма', Family: 'Семейный', Fantasy: 'Фэнтези',
  History: 'История', Horror: 'Ужасы', Music: 'Музыка', Musical: 'Мюзикл', Mystery: 'Детектив', Romance: 'Мелодрама',
  'Sci-Fi': 'Фантастика', Sport: 'Спорт', Thriller: 'Триллер', War: 'Военный', Western: 'Вестерн',
};

async function getJson(url) {
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (oscar)' }, cf: { cacheTtl: 3600 } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function ytSearch(q) {
  try {
    const r = await fetch('https://www.youtube.com/results?hl=ru&gl=KZ&search_query=' + encodeURIComponent(q), {
      headers: { 'accept-language': 'ru-RU,ru;q=0.9,en;q=0.6', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15' },
    });
    if (!r.ok) return null;
    const html = await r.text();
    const m = html.match(/"videoRenderer":\{"videoId":"([\w-]{11})"/) || html.match(/"videoId":"([\w-]{11})"/);
    return m ? m[1] : null;
  } catch { return null; }
}

function runtimeRu(rt) {
  if (!rt) return '';
  let min = 0;
  const h = /(\d+)\s*h/i.exec(rt), m = /(\d+)\s*min/i.exec(rt);
  if (h) min += +h[1] * 60;
  if (m) min += +m[1];
  if (!h && !m && /^\d+$/.test(rt.trim())) min = +rt.trim();
  if (!min) return '';
  return min >= 60 ? `${Math.floor(min / 60)} ч ${min % 60 ? (min % 60) + ' мин' : ''}`.trim() : `${min} мин`;
}

async function lookup({ imdb, en, ru, year, type }) {
  const kind = type === 'series' ? 'series' : 'movie';
  let meta = null;
  if (imdb) meta = (await getJson(`${CINE}/meta/${kind}/${imdb}.json`))?.meta || null;
  if (!meta && en) {
    for (const k of [kind, kind === 'movie' ? 'series' : 'movie']) {
      const res = await getJson(`${CINE}/catalog/${k}/top/search=${encodeURIComponent(en)}.json`);
      const list = res?.metas || [];
      const y = +year || 0;
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '');
      const near = x => !y || Math.abs(parseInt(x.releaseInfo || x.year || 0, 10) - y) <= 1;
      const q = norm(en), same = x => norm(x.name) === q, like = x => { const n = norm(x.name); return n && (n.includes(q) || q.includes(n)); };
      const pick = list.find(x => same(x) && near(x)) || list.find(x => like(x) && near(x));
      if (pick) { meta = (await getJson(`${CINE}/meta/${k}/${pick.imdb_id || pick.id}.json`))?.meta || pick; break; }
    }
  }
  const out = { found: !!meta };
  if (meta) {
    out.imdb = meta.imdb_id || meta.id || imdb || '';
    out.rating = meta.imdbRating ? String(meta.imdbRating) : '';
    out.runtime = runtimeRu(meta.runtime);
    out.year = String(meta.releaseInfo || meta.year || '').slice(0, 9);
    out.genres = (meta.genres || meta.genre || []).slice(0, 3).map(g => GENRES[g] || g);
    out.plot = String(meta.description || '').slice(0, 1200);
    out.cast = (meta.cast || []).slice(0, 10);
    out.director = (meta.director || []).slice(0, 2);
    out.type = meta.type || kind;
    out.trailerEn = meta.trailerStreams?.[0]?.ytId || meta.trailers?.find(t => /trailer/i.test(t.type || ''))?.source || meta.trailers?.[0]?.source || '';
  }
  out.trailer = await ytSearch(`${ru || en} ${year || ''} трейлер на русском`) || out.trailerEn || '';
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return env.STORE.get(env.STORE.idFromName('main')).fetch(request);
    return env.ASSETS.fetch(request);
  },
};

export class Store extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const st = this.ctx.storage;
    const parts = path.split('/').filter(Boolean); // api, x, id
    const id = parts[2];

    try {
      if (path === '/api/status' && method === 'GET') {
        const pins = {};
        for (const w of WHO) pins[w] = !!(await st.get('pin:' + w));
        const profiles = {};
        for (const w of WHO) profiles[w] = (await st.get('profile:' + w)) || null;
        return json({ pins, profiles });
      }

      // Перенос из первой версии: только пока ни одного PIN нет.
      // Пока PIN нет — перенос открыт всем; потом — только NEPO после входа.
      // Уже заданные PIN-коды не перезаписываются.
      if (path === '/api/import' && method === 'POST') {
        let any = false;
        for (const w of WHO) if (await st.get('pin:' + w)) any = true;
        if (any) {
          const t = request.headers.get('x-token') || '';
          const ss = /^[0-9a-f]{48}$/.test(t) ? await st.get('sess:' + t) : null;
          if (!ss || ss.who !== 'nepo') return json({ error: 'Перенос делает NEPO после входа' }, 403);
        }
        const body = await request.json();
        let n = 0;
        for (const w of WHO) {
          const h = body?.pins?.[w];
          if (typeof h === 'string' && /^[0-9a-fh]{6,80}$/.test(h) && !(await st.get('pin:' + w))) await st.put('pin:' + w, h);
        }
        for (const r of body?.ratings || []) {
          if (!r || !WHO.includes(r.who) || !okId(r.id)) continue;
          await st.put(`rate:${r.who}:${r.id}`, r); n++;
        }
        const token = newToken();
        await st.put('sess:' + token, { who: 'nepo', ts: Date.now() });
        return json({ ok: true, ratings: n, token });
      }

      if ((path === '/api/setup' || path === '/api/login') && method === 'POST') {
        const { who, pin } = await request.json();
        if (!WHO.includes(who)) return json({ error: 'Нет такого профиля' }, 400);
        if (!/^\d{4,8}$/.test(String(pin || ''))) return json({ error: 'PIN — от 4 до 8 цифр' }, 400);
        const stored = await st.get('pin:' + who);
        if (path === '/api/setup') {
          if (stored) return json({ error: 'PIN уже задан' }, 409);
          await st.put('pin:' + who, await pinHash(who, pin));
        } else {
          const lock = (await st.get('lock:' + who)) || { fails: 0, until: 0 };
          if (lock.until > Date.now()) return json({ error: 'Слишком много попыток. Подождите 30 минут.' }, 429);
          if (!stored || stored !== (await pinHash(who, pin))) {
            lock.fails += 1;
            if (lock.fails >= MAX_FAILS) { lock.until = Date.now() + LOCK_MS; lock.fails = 0; }
            await st.put('lock:' + who, lock);
            return json({ error: 'Неверный PIN' }, 401);
          }
          await st.delete('lock:' + who);
        }
        const token = newToken();
        await st.put('sess:' + token, { who, ts: Date.now() });
        return json({ ok: true, token });
      }

      // Аватарки видны на экране выбора профиля, ещё до входа.
      if (parts[1] === 'avatar' && WHO.includes(id) && method === 'GET') {
        const meta = await st.get('ameta:' + id);
        const data = meta && await st.get('avatar:' + id);
        if (!data) return new Response('Нет аватарки', { status: 404 });
        return new Response(data, { headers: { 'content-type': meta.type, 'cache-control': 'public, max-age=31536000, immutable' } });
      }

      // Всё ниже — только с токеном входа.
      const token = request.headers.get('x-token') || url.searchParams.get('t') || '';
      const sess = /^[0-9a-f]{48}$/.test(token) ? await st.get('sess:' + token) : null;
      if (!sess) return json({ error: 'Нужно войти' }, 401);
      const me = sess.who;

      if (path === '/api/logout' && method === 'POST') { await st.delete('sess:' + token); return json({ ok: true }); }

      // Программа доступна обоим профилям. Конверты хранятся отдельно.
      if (path === '/api/ceremony' && method === 'GET') {
        const program = await st.get('ceremony:2026:program');
        const posters = {};
        for (const [key, meta] of await st.list({ prefix: 'pmeta:' })) posters[key.slice(6)] = meta.v;
        const categories = (program?.categories || []).map(({ id, title, sub, nominees }) => ({
          id, title, sub, nominees: nominees.map(item => ({ id: item.id, credit: item.credit })),
        }));
        return json({ posters, programId: program?.id || null, categories });
      }

      if (path === '/api/ceremony/envelope' && method === 'POST') {
        const body = await request.json().catch(() => null);
        const program = await st.get('ceremony:2026:program');
        const category = program?.categories.find(c => c.id === body?.id);
        if (!category || body?.programId !== program.id) return json({ error: 'Программа ещё не готова' }, 409);
        const result = await st.get(`ceremony:2026:envelope:${program.id}:${category.id}`);
        if (!result || !category.nominees.some(n => n.id === result.id)) return json({ error: 'Конверт недоступен' }, 409);
        return json({ label: result.label });
      }

      if (path === '/api/state' && method === 'GET') {
        const ratings = {}, progress = { nepo: 0, dana: 0 };
        for (const [k, v] of await st.list({ prefix: 'rate:' })) {
          const [, w, fid] = k.split(':');
          if (!fid.startsWith('g') && v && !v.nw && v.overall != null) progress[w] = (progress[w] || 0) + 1;
          if (w === me) ratings[fid] = v;
        }
        const posters = {};
        for (const [k, v] of await st.list({ prefix: 'pmeta:' })) posters[k.slice(6)] = v.v;
        const backdrops = {}, looks = {};
        for (const [k, v] of await st.list({ prefix: 'bmeta:' })) backdrops[k.slice(6)] = v.v;
        for (const [k, v] of await st.list({ prefix: 'look:' })) looks[k.slice(5)] = v;
        const cfg = (await st.get('cfg')) || null;
        const notes = {};
        for (const [k, v] of await st.list({ prefix: 'note:' })) notes[k.slice(5)] = v;
        const custom = [...(await st.list({ prefix: 'film:' })).values()];
        const profiles = {};
        for (const w of WHO) profiles[w] = (await st.get('profile:' + w)) || {};
        const waits = { nepo: {}, dana: {} };
        for (const [k, v] of await st.list({ prefix: 'wait:' })) { const [, w, fid] = k.split(':'); if (waits[w] && v) waits[w][fid] = v.v; }
        return json({ me, ratings, progress, posters, backdrops, looks, cfg, notes, custom, profiles, waits, later: (await st.get('later:' + me)) || [] });
      }

      if (parts[1] === 'rate' && okId(id)) {
        if (method === 'PUT') {
          const r = await request.json();
          if (!r || typeof r !== 'object' || JSON.stringify(r).length > 8000) return json({ error: 'Плохие данные' }, 400);
          await st.put(`rate:${me}:${id}`, { ...r, who: me, id, ts: Date.now() });
          return json({ ok: true });
        }
        if (method === 'DELETE') { await st.delete(`rate:${me}:${id}`); return json({ ok: true }); }
      }

      if (path === '/api/feed' && method === 'GET') {
        const posts = [...(await st.list({ prefix: 'post:' })).values()];
        return json({ posts });
      }

      if (parts[1] === 'post' && okId(id)) {
        if (method === 'PUT') {
          const b = await request.json().catch(() => null);
          if (!b || typeof b !== 'object' || JSON.stringify(b).length > 80000) return json({ error: 'Плохие данные' }, 400);
          const AR = ['3:4', '9:16', '16:9', '1:1', '4:5'];
          const media = (Array.isArray(b.media) ? b.media : []).slice(0, 12).map(m => ({
            k: ['img', 'vid', 'yt'].includes(m && m.k) ? m.k : 'img',
            id: okId(m && m.id) ? m.id : '',
            yt: /^[\w-]{6,20}$/.test((m && m.yt) || '') ? m.yt : '',
            ar: AR.includes(m && m.ar) ? m.ar : '16:9',
          })).filter(m => (m.k === 'yt' ? m.yt : m.id));
          const post = {
            id, kind: ['art', 'news', 'vid'].includes(b.kind) ? b.kind : 'art',
            t: String(b.t || '').trim().slice(0, 240), x: String(b.x || '').slice(0, 30000), media,
            date: Number.isFinite(+b.date) && +b.date > 0 ? +b.date : Date.now(), by: me, ts: Date.now(),
          };
          await st.put('post:' + id, post);
          return json({ ok: true, post });
        }
        if (method === 'DELETE') { await st.put('post:' + id, { id, deleted: true, by: me, ts: Date.now() }); return json({ ok: true }); }
      }

      if (parts[1] === 'media' && okId(id)) {
        const n = parts[3];
        if (method === 'PUT' && n !== undefined) {
          if (!/^\d{1,4}$/.test(n)) return json({ error: 'Плохой номер части' }, 400);
          const buf = await request.arrayBuffer();
          if (!buf.byteLength || buf.byteLength > 1900000) return json({ error: 'Часть слишком большая' }, 413);
          await st.put(`mc:${id}:${+n}`, new Uint8Array(buf));
          return json({ ok: true });
        }
        if (method === 'PUT') {
          const b = await request.json().catch(() => ({}));
          const mime = String(b.mime || '');
          if (!/^(image\/(jpeg|png|webp|gif)|video\/(mp4|quicktime|webm|x-m4v))$/.test(mime)) return json({ error: 'Такой формат не поддерживается' }, 415);
          const size = Math.floor(+b.size), cs = Math.floor(+b.cs), cnt = Math.floor(+b.n);
          if (!(size > 0 && size <= 600 * 1024 * 1024 && cs > 0 && cs <= 1900000 && cnt <= 10000 && cnt === Math.ceil(size / cs))) return json({ error: 'Плохие данные файла' }, 400);
          // Проверяем только несколько частей за раз, в том числе у старых загрузок.
          for (let first = 0; first < cnt; first += 4) {
            const keys = Array.from({ length: Math.min(4, cnt - first) }, (_, i) => `mc:${id}:${first + i}`);
            const chunks = await st.get(keys, { noCache: true });
            for (const [offset, key] of keys.entries()) {
              const expected = Math.min(cs, size - (first + offset) * cs);
              if (chunks.get(key)?.byteLength !== expected) return json({ error: 'Файл загрузился не полностью' }, 409);
            }
          }
          await st.put('mm:' + id, { mime, size, cs, n: cnt, by: me, ts: Date.now() });
          return json({ ok: true });
        }
        if (method === 'GET') {
          const m = await st.get('mm:' + id);
          if (!m) return new Response('Нет файла', { status: 404 });
          const size = m.size, cs = m.cs, rh = request.headers.get('range');
          let a = 0, z = size - 1, partial = false;
          if (rh) {
            const r = /bytes=(\d*)-(\d*)/.exec(rh);
            if (r) {
              if (r[1] === '') a = Math.max(0, size - (+r[2] || 0));
              else { a = +r[1]; z = r[2] !== '' ? Math.min(size - 1, +r[2]) : Math.min(size - 1, a + 8 * 1024 * 1024 - 1); }
              if (a >= size || a > z) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
              partial = true;
            }
          }
          let i = Math.floor(a / cs);
          const last = Math.floor(z / cs);
          const body = new ReadableStream({
            async pull(ctrl) {
              if (i > last) { ctrl.close(); return; }
              const c = await st.get(`mc:${id}:${i}`);
              if (!c) { ctrl.error(new Error('missing chunk')); return; }
              const u = c instanceof Uint8Array ? c : new Uint8Array(c);
              const s0 = i === Math.floor(a / cs) ? a - i * cs : 0, e0 = i === last ? z - i * cs + 1 : u.length;
              ctrl.enqueue(u.subarray(s0, e0)); i++;
            },
          });
          const h = { 'content-type': m.mime, 'accept-ranges': 'bytes', 'content-length': String(z - a + 1), 'cache-control': 'private, max-age=31536000, immutable' };
          if (partial) h['content-range'] = `bytes ${a}-${z}/${size}`;
          return new Response(body, { status: partial ? 206 : 200, headers: h });
        }
        if (method === 'DELETE') {
          const m = await st.get('mm:' + id);
          if (m) { const keys = [...Array(m.n)].map((_, k) => `mc:${id}:${k}`); for (let k = 0; k < keys.length; k += 128) await st.delete(keys.slice(k, k + 128)); await st.delete('mm:' + id); }
          return json({ ok: true });
        }
      }

      if (parts[1] === 'wait' && okId(id)) {
        if (method === 'PUT') {
          const b = await request.json().catch(() => ({}));
          const v = Number(b && b.v);
          if (!Number.isInteger(v) || v < 0 || v > 10) return json({ error: 'Ожидание — число от 0 до 10' }, 400);
          await st.put(`wait:${me}:${id}`, { v, ts: Date.now() });
          return json({ ok: true, v });
        }
        if (method === 'DELETE') { await st.delete(`wait:${me}:${id}`); return json({ ok: true }); }
      }

      if (parts[1] === 'later' && okId(id)) {
        const list = new Set((await st.get('later:' + me)) || []);
        if (method === 'PUT') list.add(id); else if (method === 'DELETE') list.delete(id);
        await st.put('later:' + me, [...list]);
        return json({ ok: true, later: [...list] });
      }

      if (path === '/api/profile' && method === 'PUT') {
        const b = await request.json();
        const p = {
          name: String(b.name || '').trim().slice(0, 30),
          color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#e5383b',
          hideImdb: !!b.hideImdb, sound: b.sound !== false,
        };
        const old = (await st.get('profile:' + me)) || {};
        if (old.av) p.av = old.av;
        await st.put('profile:' + me, p);
        return json({ ok: true, profile: p });
      }

      if (path === '/api/avatar' && method === 'PUT') {
        const type = (request.headers.get('content-type') || '').split(';')[0];
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return json({ error: 'Нужен JPG, PNG или WEBP' }, 415);
        const buf = await request.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > 900 * 1024) return json({ error: 'Файл слишком большой' }, 413);
        await st.put('avatar:' + me, new Uint8Array(buf));
        const v = Date.now().toString(36);
        await st.put('ameta:' + me, { type, v });
        const prof = { ...((await st.get('profile:' + me)) || {}), av: v };
        await st.put('profile:' + me, prof);
        return json({ ok: true, profile: prof });
      }

      if (path === '/api/pin' && method === 'POST') {
        const { old, pin } = await request.json();
        if (!/^\d{4,8}$/.test(String(pin || ''))) return json({ error: 'PIN — от 4 до 8 цифр' }, 400);
        if ((await st.get('pin:' + me)) !== (await pinHash(me, old))) return json({ error: 'Старый PIN неверный' }, 401);
        await st.put('pin:' + me, await pinHash(me, pin));
        return json({ ok: true });
      }

      if (parts[1] === 'poster' && okId(id)) {
        if (method === 'GET') {
          const meta = await st.get('pmeta:' + id);
          const data = meta && await st.get('poster:' + id);
          if (!data) return new Response('Нет постера', { status: 404 });
          return new Response(data, { headers: { 'content-type': meta.type, 'cache-control': 'private, max-age=31536000, immutable' } });
        }
        if (method === 'PUT') {
          const type = (request.headers.get('content-type') || '').split(';')[0];
          if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return json({ error: 'Нужен JPG, PNG или WEBP' }, 415);
          const buf = await request.arrayBuffer();
          if (!buf.byteLength || buf.byteLength > MAX_POSTER) return json({ error: 'Файл слишком большой' }, 413);
          await st.put('poster:' + id, new Uint8Array(buf));
          const v = Date.now().toString(36);
          await st.put('pmeta:' + id, { type, v, size: buf.byteLength });
          return json({ ok: true, v });
        }
        if (method === 'DELETE') { await st.delete(['poster:' + id, 'pmeta:' + id]); return json({ ok: true }); }
      }

      // Свой фон для фильма: фото и настройки размытия/затемнения.
      if (parts[1] === 'backdrop' && okId(id)) {
        if (method === 'GET') {
          const meta = await st.get('bmeta:' + id);
          const data = meta && await st.get('bimg:' + id);
          if (!data) return new Response('Нет фона', { status: 404 });
          return new Response(data, { headers: { 'content-type': meta.type, 'cache-control': 'private, max-age=31536000, immutable' } });
        }
        if (method === 'PUT') {
          const type = (request.headers.get('content-type') || '').split(';')[0];
          if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return json({ error: 'Нужен JPG, PNG или WEBP' }, 415);
          const buf = await request.arrayBuffer();
          if (!buf.byteLength || buf.byteLength > MAX_POSTER) return json({ error: 'Файл слишком большой' }, 413);
          await st.put('bimg:' + id, new Uint8Array(buf));
          const v = Date.now().toString(36);
          await st.put('bmeta:' + id, { type, v });
          return json({ ok: true, v });
        }
        if (method === 'DELETE') { await st.delete(['bimg:' + id, 'bmeta:' + id]); return json({ ok: true }); }
      }
      const look = b => ({ blur: Math.max(0, Math.min(100, Math.round(+b?.blur || 0))), dim: Math.max(0, Math.min(100, Math.round(+b?.dim || 0))) });
      if (parts[1] === 'look' && okId(id)) {
        if (method === 'PUT') { const l = look(await request.json()); await st.put('look:' + id, l); return json({ ok: true, look: l }); }
        if (method === 'DELETE') { await st.delete('look:' + id); return json({ ok: true }); }
      }
      if (path === '/api/cfg' && method === 'PUT') { const l = look(await request.json()); await st.put('cfg', l); return json({ ok: true, cfg: l }); }

      if (path === '/api/film' && method === 'POST') {
        const b = await request.json();
        const t = String(b.t || '').trim().slice(0, 120);
        if (!t) return json({ error: 'Нужно название' }, 400);
        const isGame = b.kind === 'game';
        const f = {
          id: (isGame ? 'g' : 'c') + Date.now(), t, en: String(b.en || '').trim().slice(0, 120),
          y: Math.min(2100, Math.max(1900, parseInt(b.y, 10) || new Date().getFullYear())),
          g: isGame ? 'game' : (['hor', 'dra', 'act', 'mel', 'ani', 'com', 'sci', 'sup', 'ser'].includes(b.g) ? b.g : 'dra'),
          kz: b.kz ? 1 : 0, cast: [], by: me,
          ...(isGame ? { kind: 'game' } : {}),
        };
        await st.put('film:' + f.id, f);
        const imdb = /tt\d{5,10}/.exec(String(b.imdb || ''))?.[0];
        if (imdb) await st.put('note:' + f.id, { imdb });
        return json({ ok: true, film: f });
      }
      if (parts[1] === 'film' && okId(id) && method === 'DELETE') {
        await st.delete(['film:' + id, 'meta:' + id, 'note:' + id, 'poster:' + id, 'pmeta:' + id]);
        return json({ ok: true });
      }

      // Наши правки к фильму: своё описание, ссылка IMDb, свой трейлер.
      if (parts[1] === 'note' && okId(id) && method === 'PUT') {
        const b = await request.json();
        const n = (await st.get('note:' + id)) || {};
        if ('plotRu' in b) n.plotRu = String(b.plotRu || '').slice(0, 2000);
        if ('imdb' in b) { n.imdb = /tt\d{5,10}/.exec(String(b.imdb || ''))?.[0] || ''; await st.delete('meta:' + id); }
        if ('trailer' in b) n.trailer = /(?:v=|youtu\.be\/|embed\/|shorts\/)?([\w-]{11})(?:\b|$)/.exec(String(b.trailer || ''))?.[1] || '';
        await st.put('note:' + id, n);
        return json({ ok: true, note: n });
      }

      if (parts[1] === 'meta' && okId(id) && method === 'GET') {
        const cached = await st.get('meta:' + id);
        const fresh = cached && (Date.now() - cached.ts < (cached.data.found ? META_TTL : MISS_TTL));
        if (fresh && !url.searchParams.has('force')) return json(cached.data);
        const note = (await st.get('note:' + id)) || {};
        const data = await lookup({
          imdb: note.imdb || url.searchParams.get('imdb') || '',
          en: url.searchParams.get('en') || '', ru: url.searchParams.get('ru') || '',
          year: url.searchParams.get('y') || '', type: url.searchParams.get('type') || 'movie',
        });
        if (!data.found && !data.trailer && cached) return json(cached.data);
        await st.put('meta:' + id, { ts: Date.now(), data });
        return json(data);
      }

      // Выгрузка всех оценок для подсчёта «Оскара».
      if (path === '/api/export' && method === 'GET') {
        if (me !== 'nepo') return json({ error: 'Только для Непо' }, 403);
        const ratings = [...(await st.list({ prefix: 'rate:' })).values()];
        const notes = Object.fromEntries([...(await st.list({ prefix: 'note:' }))].map(([k, v]) => [k.slice(5), v]));
        const custom = [...(await st.list({ prefix: 'film:' })).values()];
        const metas = Object.fromEntries([...(await st.list({ prefix: 'meta:' }))].map(([k, v]) => [k.slice(5), v.data]));
        const waits = [...(await st.list({ prefix: 'wait:' }))].map(([k, v]) => { const [, who, id] = k.split(':'); return { who, id, v: v.v, ts: v.ts }; });
        return json({ exported: new Date().toISOString(), ratings, notes, custom, metas, waits });
      }

      return json({ error: 'Не найдено' }, 404);
    } catch (e) {
      return json({ error: 'Ошибка сервера', detail: String(e && e.message || e) }, 500);
    }
  }
}
