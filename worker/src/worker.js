/* 記録のあずかり所（Cloudflare Worker）
 *
 *   GET  /        … ブログに載せる集計。だれでも読める
 *   POST /        … 集計を置きかえる（あいことばが要る）
 *
 *   GET  /data    … アプリのデータ一式（あいことばが要る）
 *                   { version, savedAt, data }
 *   POST /data    … 書きかえる（あいことばが要る）
 *                   body: { baseVersion, data, force? }
 *                   版が食い違えば 409 と最新を返す。呼び手が混ぜて出し直す
 *   GET  /history … 直近の版の一覧（あいことばが要る）
 *   GET  /history?v=3 … その版の中身を返す
 *   GET/PUT/DELETE /img/<id> … タスクの表紙画像（あいことばが要る）
 *   POST /og      … body: { url }。そのページの紹介画像（og:image）を探して、画像そのものを返す
 *                   データ本体には画像のIDだけを持たせ、中身はここに別に置く
 *
 * 大事なのは3つ。
 *   - 版を見ずに上書きできない（409）
 *   - 書くたびに前の版を残す（巻き戻せる）
 *   - records が激減する書き込みは、force が無ければ拒む
 */
const EMPTY_SUM = '{"generated":"","streak":0,"bestStreak":0,"level":1,"points":0,' +
                  '"totalTimes":0,"totalMinutes":0,"cats":[],"days":[]}';
const MAX = 2 * 1024 * 1024;
const KEEP = 20;              // 残す版の数
const SHRINK_LIMIT = 0.5;     // これより減るときは force が要る
const IMG_MAX = 1.5 * 1024 * 1024;   // 画像1枚の上限。アプリ側で縮めてから送る

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type,x-key,x-token',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=31536000',
};
const reply = (body, status, extra) =>
  new Response(body, {status, headers:Object.assign({}, cors, extra)});
const json = (obj, status) =>
  reply(typeof obj === 'string' ? obj : JSON.stringify(obj), status || 200,
        {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store'});

/* ---- Google の身分証（IDトークン）を確かめる ----
   署名を Google の公開鍵で検証し、宛先（aud）と有効期限と発行元を見る。
   通ったら、その端末だけの長い合鍵を発行して KV に置く。            */
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const b64url = str => {
  const s2 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s2 + '==='.slice((s2.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const b64json = str => JSON.parse(new TextDecoder().decode(b64url(str)));

async function verifyGoogle(idToken, clientId){
  const parts = String(idToken || '').split('.');
  if(parts.length !== 3) return null;
  let head, body;
  try {
    head = b64json(parts[0]);
    body = b64json(parts[1]);
  } catch(e){ return null; }      // 形が壊れているものは、ここで捨てる
  if(!head || !body) return null;
  const certs = await fetch(GOOGLE_JWKS).then(r => r.json());
  const jwk = (certs.keys || []).find(k => k.kid === head.kid);
  if(!jwk) return null;
  const key = await crypto.subtle.importKey('jwk',
    {kty:jwk.kty, n:jwk.n, e:jwk.e, alg:'RS256', ext:true},
    {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['verify']);
  const okSig = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if(!okSig) return null;
  if(body.aud !== clientId) return null;
  if(body.iss !== 'accounts.google.com' && body.iss !== 'https://accounts.google.com') return null;
  if((body.exp || 0) * 1000 < Date.now()) return null;
  if(!body.email || body.email_verified !== true) return null;
  return body;
}

/* ---- 端末トークン ----
   KV には、トークンそのものではなくハッシュ（SHA-256）を置く。KV の中身が見えても使えない。
   TOKEN_DAYS 使わなければ切れる。使っていれば RENEW_DAYS ごとに延びる。
   古い形（ハッシュなし・期限なし）は LEGACY_UNTIL まで受けつけ、使われたら新しい形に移す。 */
const DAY = 24 * 60 * 60;
const TOKEN_DAYS = 90;
const RENEW_DAYS = 7;
const LEGACY_UNTIL = Date.UTC(2027, 2, 31);

const allowedEmails = env =>
  (env.ALLOW_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
// 許可リストが空のときは、だれも通さない
const isAllowed = (env, email) => allowedEmails(env).includes(String(email || '').toLowerCase());

async function tokenKey(token){
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return 'tokh:' + [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const putToken = (env, key, rec) =>
  env.RECORDS.put(key, JSON.stringify(Object.assign({}, rec, {seen:Date.now()})),
                  {expirationTtl:TOKEN_DAYS * DAY});

async function checkToken(env, token){
  if(!/^[0-9a-f-]{73}$/.test(token)) return null;
  const key = await tokenKey(token);
  let rec = JSON.parse(await env.RECORDS.get(key) || 'null');
  if(rec){
    if(!isAllowed(env, rec.email)) return null;      // 許可を外したら、出ている合鍵も止まる
    if(Date.now() - (rec.seen || 0) > RENEW_DAYS * DAY * 1000) await putToken(env, key, rec);
    return rec;
  }
  if(Date.now() > LEGACY_UNTIL) return null;
  const old = 'tok:' + token;
  rec = JSON.parse(await env.RECORDS.get(old) || 'null');
  if(!rec || !isAllowed(env, rec.email)) return null;
  await putToken(env, key, rec);
  // KV は反映に時間がかかるので、すぐ消さずに1日だけ残す
  await env.RECORDS.put(old, JSON.stringify(rec), {expirationTtl:DAY});
  return rec;
}

/* ---- 参考URLから表紙を探す ----
   ブラウザは他のサイトを直接読めない（CORS）ので、ここで代わりに読む。
   1) Amazon は商品番号（ASIN）から商品画像のURLが決まるので、ページを読まずに取る
   2) ほかは、ページの og:image / twitter:image / image_src を見る
   3) URL が画像そのものなら、それを使う                                  */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
           '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const PAGE_MAX = 1500000;          // HTML はここまでしか読まない
const COVER_MAX = 6 * 1024 * 1024; // 表紙の元画像の上限。アプリ側で縮める
const SHORT_HOSTS = ['amzn.asia', 'amzn.to', 'a.co'];

const unent = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
                    .replace(/&#x2F;/gi, '/').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const attr = (tag, name) => {
  const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
  return m ? unent(m[2] ?? m[3] ?? m[4] ?? '') : '';
};

function coverFromHtml(html, base){
  const want = ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src'];
  const found = {};
  for(const tag of html.match(/<meta\b[^>]*>/gi) || []){
    const key = (attr(tag, 'property') || attr(tag, 'name')).toLowerCase();
    const val = attr(tag, 'content');
    if(want.includes(key) && val && !found[key]) found[key] = val;
  }
  let pick = want.map(k => found[k]).find(Boolean);
  if(!pick){
    const link = (html.match(/<link\b[^>]*rel\s*=\s*["']?image_src[^>]*>/i) || [])[0];
    if(link) pick = attr(link, 'href');
  }
  if(!pick){
    // Amazon の商品ページ内の大きい画像
    const m = html.match(/data-old-hires\s*=\s*"(https:[^"]+)"/) || html.match(/"hiRes"\s*:\s*"(https:[^"]+)"/);
    if(m) pick = m[1];
  }
  if(!pick) return null;
  try { return new URL(pick, base).href; } catch(e){ return null; }
}

async function getImage(src, referer){
  const h = {'user-agent':UA, 'accept':'image/avif,image/webp,image/*,*/*;q=0.8'};
  if(referer) h.referer = referer;
  const r = await fetch(src, {redirect:'follow', headers:h});
  const ct = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if(!r.ok || !ct.startsWith('image/') || ct === 'image/svg+xml') return null;
  const buf = await r.arrayBuffer();
  if(buf.byteLength < 200 || buf.byteLength > COVER_MAX) return null;   // 1px の目印画像などは捨てる
  return {buf, type:ct, src};
}

async function fetchCover(pageUrl){
  let u = new URL(pageUrl);
  const page = {'user-agent':UA, 'accept':'text/html,application/xhtml+xml,image/*;q=0.9,*/*;q=0.8',
                'accept-language':'ja,en;q=0.8'};
  // 短縮URLは、行き先を先に確かめる
  if(SHORT_HOSTS.includes(u.hostname)){
    const r = await fetch(u.href, {redirect:'follow', headers:page});
    u = new URL(r.url);
  }
  if(/(^|\.)amazon\./.test(u.hostname)){
    const asin = (u.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d|ASIN|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?:[/?]|$)/i) || [])[1];
    if(asin){
      const got = await getImage('https://images-na.ssl-images-amazon.com/images/P/' +
                                 asin.toUpperCase() + '.09.LZZZZZZZ.jpg');
      if(got) return got;
    }
  }
  const r = await fetch(u.href, {redirect:'follow', headers:page});
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if(ct.startsWith('image/')) return getImage(r.url);
  if(!r.ok || !ct.includes('html')) return null;
  const html = (await r.text()).slice(0, PAGE_MAX);
  const src = coverFromHtml(html, r.url);
  return src ? getImage(src, r.url) : null;
}

const countRecords = d =>
  ['logs','spots','exercises','menus','rewards','redemptions']
    .reduce((n,k) => n + (Array.isArray(d && d[k]) ? d[k].length : 0), 0);

export default {
  async fetch(req, env){
    if(req.method === 'OPTIONS') return reply(null, 204);
    if(!env.WRITE_KEY) return reply('あいことばが未設定', 500);

    const url = new URL(req.url);
    // 暗号化されていない http では受けない（手元の wrangler dev は除く）
    if(url.protocol === 'http:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)){
      url.protocol = 'https:';
      return reply(null, 308, {location:url.href});
    }
    const path = url.pathname.replace(/\/+$/, '') || '/';
    let ok = safeEqual(req.headers.get('x-key') || '', env.WRITE_KEY);
    let who = ok ? 'あいことば' : null;
    const tok = req.headers.get('x-token');
    if(!ok && tok){
      const rec = await checkToken(env, tok);
      if(rec){ ok = true; who = rec.email; }
    }

    /* ---- ブログ用の集計 ---- */
    if(path === '/'){
      if(req.method === 'GET'){
        const v = await env.RECORDS.get('records');
        return reply(v || EMPTY_SUM, 200,
          {'content-type':'application/json; charset=utf-8', 'cache-control':'public, max-age=300'});
      }
      if(req.method === 'POST'){
        if(!ok) return reply('あいことばが違う', 403);
        const text = await req.text();
        if(text.length > MAX) return reply('大きすぎる', 413);
        let d; try { d = JSON.parse(text); } catch(e){ return reply('JSONとして読めない', 400); }
        if(!d || !Array.isArray(d.days)) return reply('形が違う', 400);
        await env.RECORDS.put('records', text);
        return json({ok:true});
      }
      return reply('だめ', 405);
    }

    /* ---- Google で入る ---- */
    if(path === '/auth/google' && req.method === 'POST'){
      if(!env.GOOGLE_CLIENT_ID) return json({error:'Googleログインは未設定です'}, 501);
      let body; try { body = await req.json(); } catch(e){ return json({error:'読めません'}, 400); }
      let claims = null;
      try { claims = await verifyGoogle(body.idToken, env.GOOGLE_CLIENT_ID); }
      catch(e){ return json({error:'確認中に問題が起きました'}, 401); }
      if(!claims) return json({error:'Googleの身分証を確認できませんでした'}, 401);
      if(!allowedEmails(env).length) return json({error:'入ってよいアカウントが未設定です'}, 501);
      if(!isAllowed(env, claims.email))
        return json({error:'このアカウントは許可されていません（' + claims.email + '）'}, 403);
      const token = crypto.randomUUID() + '-' + crypto.randomUUID();
      await putToken(env, await tokenKey(token),
        {email:claims.email, name:claims.name || '', at:Date.now()});
      return json({token, email:claims.email, name:claims.name || ''});
    }
    if(path === '/auth/me' && req.method === 'GET'){
      if(!ok) return json({error:'入っていません'}, 403);
      return json({who});
    }

    /* ---- 出る（この端末の合鍵を消す） ---- */
    if(path === '/auth/logout' && req.method === 'POST'){
      if(tok && /^[0-9a-f-]{73}$/.test(tok)){
        await env.RECORDS.delete(await tokenKey(tok));
        await env.RECORDS.delete('tok:' + tok);
      }
      return json({ok:true});
    }

    /* ---- ここから先はすべて、あいことばか端末トークンが要る ---- */
    if(!ok) return reply('あいことばが違う', 403);

    /* ---- 版の履歴 ---- */
    if(path === '/history' && req.method === 'GET'){
      const want = url.searchParams.get('v');
      if(want){
        const body = await env.RECORDS.get('hist:' + want);
        return body ? json(body) : reply('その版はありません', 404);
      }
      const list = JSON.parse(await env.RECORDS.get('histlist') || '[]');
      return json({versions:list});
    }

    /* ---- 参考URLから表紙を探す ---- */
    if(path === '/og' && req.method === 'POST'){
      let body; try { body = await req.json(); } catch(e){ return json({error:'読めません'}, 400); }
      const target = String(body && body.url || '');
      if(!/^https?:\/\//i.test(target)) return json({error:'URLではありません'}, 400);
      let got = null;
      try { got = await fetchCover(target); } catch(e){ got = null; }
      if(!got) return json({error:'このページからは表紙が見つかりませんでした'}, 404);
      return reply(got.buf, 200, {'content-type':got.type, 'cache-control':'no-store',
                                  'x-cover-src':encodeURI(got.src).slice(0, 500)});
    }

    /* ---- 表紙画像 ---- */
    const im = path.match(/^\/img\/([A-Za-z0-9_-]{8,80})$/);
    if(im){
      const key = 'img:' + im[1];
      if(req.method === 'GET'){
        const got = await env.RECORDS.getWithMetadata(key, 'arrayBuffer');
        if(!got || !got.value) return reply('その画像はありません', 404);
        return reply(got.value, 200, {
          'content-type':(got.metadata && got.metadata.type) || 'image/jpeg',
          'cache-control':'private, max-age=31536000, immutable'});
      }
      if(req.method === 'PUT'){
        const type = (req.headers.get('content-type') || '').split(';')[0].trim();
        if(!/^image\/(jpeg|png|webp)$/.test(type)) return reply('画像ではない', 415);
        const buf = await req.arrayBuffer();
        if(buf.byteLength > IMG_MAX) return reply('大きすぎる', 413);
        await env.RECORDS.put(key, buf, {metadata:{type}});
        return json({ok:true});
      }
      if(req.method === 'DELETE'){
        await env.RECORDS.delete(key);
        return json({ok:true});
      }
      return reply('だめ', 405);
    }

    /* ---- データ一式 ---- */
    if(path === '/data'){
      let cur = JSON.parse(await env.RECORDS.get('appdata') || 'null');
      // 版を持たない古い形式は、版0として読み替える
      if(cur && typeof cur.version !== 'number') cur = {version:0, savedAt:0, data:cur};

      if(req.method === 'GET'){
        return json(cur || {version:0, savedAt:0, data:null});
      }

      if(req.method === 'POST'){
        const text = await req.text();
        if(text.length > MAX) return reply('大きすぎる', 413);
        let body; try { body = JSON.parse(text); } catch(e){ return reply('JSONとして読めない', 400); }
        const data = body && body.data;
        if(!data || !Array.isArray(data.logs)) return reply('形が違う', 400);

        const curVersion = cur ? cur.version : 0;
        const base = Number(body.baseVersion);

        // 版を見ていない書き込みは通さない
        if(!body.force && base !== curVersion){
          return json({conflict:true, version:curVersion, savedAt:cur ? cur.savedAt : 0,
                       data:cur ? cur.data : null}, 409);
        }

        // 急に減る書き込みは止める
        if(!body.force && cur && cur.data){
          const before = countRecords(cur.data), after = countRecords(data);
          if(before >= 5 && after < before * SHRINK_LIMIT){
            return json({refused:'shrink', before, after, version:curVersion,
                         message:'記録が大きく減るので止めました'}, 409);
          }
        }

        const version = curVersion + 1;
        const saved = {version, savedAt:Date.now(), data};

        // 前の版を残す
        if(cur){
          await env.RECORDS.put('hist:' + curVersion, JSON.stringify(cur));
          const list = JSON.parse(await env.RECORDS.get('histlist') || '[]');
          list.unshift({version:curVersion, savedAt:cur.savedAt,
                        records:countRecords(cur.data)});
          const drop = list.splice(KEEP);
          await env.RECORDS.put('histlist', JSON.stringify(list));
          for(const d of drop) await env.RECORDS.delete('hist:' + d.version);
        }

        await env.RECORDS.put('appdata', JSON.stringify(saved));
        return json({ok:true, version, savedAt:saved.savedAt});
      }
      return reply('だめ', 405);
    }

    return reply('そんな場所はありません', 404);
  },
};

function safeEqual(a, b){
  if(a.length !== b.length) return false;
  let diff = 0;
  for(let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
