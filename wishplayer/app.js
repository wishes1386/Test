const L = Logic;
const CLIENT_ID = '629170265677-8dta159e77hg65g79s5s1kt343bvinri.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const API = 'https://www.googleapis.com/drive/v3/files';
const AHEAD = 5;            // 先抓好後面幾首，授權到期或網路不穩時能撐久一點
const $ = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem('wp.' + key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { localStorage.setItem('wp.' + key, JSON.stringify(value)); },
};
const audio = $('audio'), video = $('video');
let tracks = store.get('tracks', []);
let durations = store.get('durations', {});
let shuffle = store.get('shuffle', false);
let repeat = store.get('repeat', 'all');
let order = [], current = -1, el = audio, lyrics = null, cues = [], resumeAt = 0, dragging = false, wantPlay = false;
const cache = new Map();    // track id -> { promise, url, cover, title, artist, lyrics }

const ICONS = {
  play: ['M8 5l11 7-11 7z', 1], pause: ['M7 5h4v14H7zM14 5h4v14h-4z', 1], prev: ['M19 6l-9 6 9 6zM5 5h2v14H5z', 1], next: ['M5 6l9 6-9 6zM17 5h2v14h-2z', 1],
  shuffle: ['M3 7h4l10 10h4M3 17h4l3-3M14 10l3-3h4M18 4l3 3-3 3M18 14l3 3-3 3'], repeat: ['M17 3l3 3-3 3M4 12V9a3 3 0 013-3h13M7 21l-3-3 3-3M20 12v3a3 3 0 01-3 3H4'],
  one: ['M17 3l3 3-3 3M4 12V9a3 3 0 013-3h13M7 21l-3-3 3-3M20 12v3a3 3 0 01-3 3H4M11 11l1.5-1v5'],
  close: ['M6 9l6 6 6-6'], list: ['M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01'],
};
const icon = name => `<svg viewBox="0 0 24 24" class="${ICONS[name][1] ? 'f' : ''}"><path d="${ICONS[name][0]}"/></svg>`;
const clock = t => !isFinite(t) || t < 0 ? '0:00' : `${t >= 3600 ? Math.floor(t / 3600) + ':' : ''}${String(Math.floor(t / 60) % 60).padStart(t >= 3600 ? 2 : 1, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

// 沒有專輯封面時一律用這張浮世繪（鎖屏也是）
const DEFAULT_COVER = new URL('cover.jpg', location.href).href;
// 鎖屏封面用 data: 網址，iOS 對 blob: 網址不一定讀得到
const dataUrl = blob => new Promise(done => { const r = new FileReader(); r.onload = () => done(r.result); r.onerror = () => done(undefined); r.readAsDataURL(blob); });

/* ---------- 登入 ---------- */
const token = () => store.get('expires', 0) > Date.now() ? localStorage.getItem('wp.token') : null;
const signedIn = () => !!localStorage.getItem('wp.token');

// silent：不顯示任何畫面，直接向 Google 換新授權；不行的話 Google 會帶錯誤回來
function signIn(silent) {
  savePosition();
  const state = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.setItem('wp.oauth', state);
  const params = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: location.origin + location.pathname, response_type: 'token', scope: SCOPE, state });
  if (silent) { params.set('prompt', 'none'); store.set('silentAt', Date.now()); }
  const email = store.get('email', null);
  if (email) params.set('login_hint', email);
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
}

// 上次自動換授權失敗就不再試（避免一直跳轉），改用一般登入
const canRenew = () => !store.get('noSilent', false) && Date.now() - store.get('silentAt', 0) > 120000;
const relogin = () => signIn(canRenew());

function finishSignIn() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (!hash.has('access_token') && !hash.has('error')) return;
  history.replaceState(null, '', location.pathname);
  if (hash.get('state') !== localStorage.getItem('wp.oauth')) return void ($('loginError').textContent = '登入回應不符，請再試一次');
  if (hash.has('error')) { store.set('noSilent', true); return void ($('loginError').textContent = '登入沒有完成'); }
  store.set('noSilent', false);
  localStorage.setItem('wp.token', hash.get('access_token'));
  store.set('expires', Date.now() + (Number(hash.get('expires_in')) - 60) * 1000);
}

const shareToken = () => navigator.serviceWorker?.controller?.postMessage({ token: token() });

function checkExpiry() {
  const expired = signedIn() && !token();
  $('banner').hidden = !expired;
  $('banner').textContent = '授權到期了，點一下重新登入';
  return expired;
}

/* ---------- 雲端硬碟 ---------- */
async function drive(url) {
  const t = token();
  if (!t) { checkExpiry(); throw new Error('授權到期，請重新登入'); }
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + t } });
  if (response.status === 401) { store.set('expires', 0); checkExpiry(); throw new Error('授權到期，請重新登入'); }
  if (!response.ok) throw new Error('雲端硬碟回應 ' + response.status);
  return response;
}
const download = async id => (await drive(`${API}/${id}?alt=media&supportsAllDrives=true`)).arrayBuffer();

async function list(q) {
  const files = []; let pageToken;
  do {
    const params = { q, pageSize: 200, fields: 'nextPageToken,files(id,name,mimeType,size,videoMediaMetadata(durationMillis),shortcutDetails)', supportsAllDrives: true, includeItemsFromAllDrives: true };
    if (pageToken) params.pageToken = pageToken;
    const data = await (await drive(API + '?' + new URLSearchParams(params))).json();
    files.push(...data.files.map(f => f.shortcutDetails ? { ...f, id: f.shortcutDetails.targetId, mimeType: f.shortcutDetails.targetMimeType } : f));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return files.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant', { numeric: true }));
}

async function scan() {
  $('status').textContent = '讀取歌單中…';
  try {
    const folders = await list("name = 'good music' and mimeType = 'application/vnd.google-apps.folder' and trashed = false");
    if (!folders.length) return void ($('status').textContent = '雲端硬碟裡找不到 good music 資料夾');
    const found = [], queue = folders.map(f => f.id), seen = new Set();
    while (queue.length && seen.size < 60) {
      const folder = queue.shift();
      if (seen.has(folder)) continue;
      seen.add(folder);
      const files = await list(`'${folder}' in parents and trashed = false`);
      const side = (name, ext) => files.find(f => f.name.toLowerCase() === (L.title(name) + '.' + ext).toLowerCase())?.id;
      const cover = files.find(f => /^(cover|folder|front)\.(jpe?g|png)$/i.test(f.name))?.id;
      for (const f of files) {
        if (f.mimeType === 'application/vnd.google-apps.folder') queue.push(f.id);
        else if (L.kind(f.name)) found.push({ id: f.id, name: f.name, kind: L.kind(f.name), type: f.mimeType, size: Number(f.size || 0), seconds: (f.videoMediaMetadata?.durationMillis || 0) / 1000, lrc: side(f.name, 'lrc'), srt: side(f.name, 'srt'), cover });
      }
    }
    const playing = tracks[current]?.id;
    tracks = found;
    store.set('tracks', tracks);
    current = tracks.findIndex(t => t.id === playing);
    reorder();
    render();
    $('status').textContent = tracks.length ? '' : 'good music 裡沒有 MP3 或 MP4';
  } catch (error) { $('status').textContent = error.message; }
}

/* ---------- 歌單 ---------- */
const info = t => cache.get(t.id) || {};
const nameOf = t => info(t).title || L.pretty(t.name);
const coverOf = t => info(t).cover || DEFAULT_COVER;
const artistOf = t => info(t).artist || (t.kind === 'video' ? '影片' : 'good music');

function render() {
  const videos = tracks.filter(t => t.kind === 'video').length;
  $('count').textContent = `${tracks.length - videos} 首歌 · ${videos} 部影片`;
  $('rows').replaceChildren(...tracks.map((t, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<img alt="" loading="lazy"><div><b></b><small></small></div><i class="eq"><i></i><i></i><i></i></i><small></small>';
    li.onclick = () => { if (needsLogin(i)) return; start(i); document.body.classList.add('open'); };
    return li;
  }));
  tracks.forEach((_, i) => paintRow(i));
  filterRows();
}

function paintRow(i) {
  const li = $('rows').children[i], t = tracks[i];
  if (!li) return;
  li.className = i === current ? 'on' : '';
  li.dataset.n = String(i + 1).padStart(2, '0');
  const [img, box, , time] = li.children;
  if (img.src !== coverOf(t)) img.src = coverOf(t);
  box.children[0].textContent = nameOf(t);
  box.children[1].textContent = artistOf(t);
  const seconds = t.seconds || durations[t.id];
  time.textContent = seconds ? clock(seconds) : '';
}

// 只影響歌單顯示；播放順序還是整個歌單
function filterRows() {
  const query = $('search').value;
  let shown = 0;
  [...$('rows').children].forEach((li, i) => {
    const t = tracks[i];
    li.hidden = !L.matches(query, nameOf(t), artistOf(t), t.name);
    if (!li.hidden) shown++;
  });
  $('noMatch').hidden = shown > 0 || !tracks.length;
}

/* ---------- 下載與預抓 ---------- */
function fetchTrack(t) {
  let entry = cache.get(t.id);
  if (entry?.promise) return entry.promise;
  entry = { ...entry };
  cache.set(t.id, entry);
  entry.promise = download(t.id).then(async buffer => {
    const bytes = new Uint8Array(buffer), tags = t.kind === 'audio' ? L.parseId3(bytes) : {};
    entry.url = URL.createObjectURL(new Blob([buffer], { type: t.type }));
    Object.assign(entry, { title: tags.title, artist: tags.artist, lyrics: tags.lyrics });
    if (tags.picture) entry.cover = await dataUrl(new Blob([tags.picture.data], { type: tags.picture.type }));
    else if (t.cover) entry.cover = await download(t.cover).then(b => dataUrl(new Blob([b], { type: 'image/jpeg' })), () => undefined);
    paintRow(tracks.indexOf(t));
    return entry;
  });
  entry.promise.catch(() => { entry.promise = null; });
  return entry.promise;
}

const upcoming = (songs) => {
  const out = []; let i = current, found = 0;
  while (found < songs && out.length < tracks.length) {
    i = L.step(order, i, 1, repeat === 'off' ? 'off' : 'all');
    if (i === null || i === current || out.includes(i)) break;
    out.push(i);
    if (tracks[i].kind === 'audio') found++;
  }
  return out;
};

async function prefetch() {
  const next = upcoming(AHEAD);
  showUpNext();
  // 丟掉用不到的檔案，免得記憶體爆掉
  const keep = new Set([current, L.step(order, current, -1, 'all'), ...next].map(i => tracks[i]?.id));
  for (const [id, entry] of cache) {
    if (!keep.has(id) && entry.url) { URL.revokeObjectURL(entry.url); entry.url = null; entry.promise = null; }
  }
  const mine = current;
  for (const i of next) {
    if (mine !== current) return;
    if (tracks[i].kind === 'audio') await fetchTrack(tracks[i]).catch(() => {});
    if (mine === current) showUpNext();
  }
}

function showUpNext() {
  const i = upcoming(1)[0], t = tracks[i];
  const text = !t || repeat === 'one' ? '' : `下一首：${nameOf(t)}${info(t).url ? ' · 已準備好' : ''}`;
  $('upNext').textContent = text;
  $('miniSub').textContent = tracks[current] ? artistOf(tracks[current]) : '';
}

/* ---------- 播放 ---------- */
function reorder() { order = tracks.length ? L.order(tracks.length, Math.max(current, 0), shuffle) : []; }

function start(i, { autoplay = true, at } = {}) {
  const t = tracks[i];
  if (!t) return;
  savePosition();
  current = i;
  wantPlay = autoplay;
  lyrics = null; cues = [];
  resumeAt = at ?? store.get('positions', {})[t.id] ?? 0;
  const next = t.kind === 'video' ? video : audio;
  el.pause();
  el = next;
  document.body.classList.toggle('video', t.kind === 'video');
  $('status').textContent = '';
  show();

  if (t.kind === 'video') {
    shareToken();
    if (navigator.serviceWorker?.controller && t.size) {
      video.src = 'media?' + new URLSearchParams({ id: t.id, size: t.size, type: t.type });
      if (autoplay) play();
      loadExtras(t);
      prefetch();
      return;
    }
  }
  // 已經抓好就在同一個事件裡換歌：iOS 鎖屏時中間一等待就會被擋下
  const go = entry => {
    if (tracks[current] !== t) return;
    el.src = entry.url;
    if (wantPlay) play();
    show();
    loadExtras(t);
    prefetch();
  };
  const entry = cache.get(t.id);
  if (entry?.url) go(entry);
  else {
    el.removeAttribute('src');
    $('sub').textContent = '下載中…';
    fetchTrack(t).then(go, error => { if (tracks[current] !== t) return; $('sub').textContent = error.message; lyrics = { synced: false, lines: [] }; drawLyrics(); });
  }
}

const play = () => el.play().catch(error => { if (error.name === 'NotAllowedError') $('sub').textContent = '按播放鍵開始'; });

async function loadExtras(t) {
  const text = async id => L.decode(new Uint8Array(await download(id)));
  if (t.kind === 'video') {
    if (t.srt) cues = await text(t.srt).then(L.parseSrt, () => []);
    applySubtitles();
    return;
  }
  let raw = info(t).lyrics;
  if (t.lrc) raw = await text(t.lrc).catch(() => raw);
  // 字幕開著、檔案裡又沒有歌詞時，才用歌名上網找
  if (!raw && $('subs').checked && tracks[current] === t) raw = await findLyrics(t);
  if (tracks[current] !== t) return;
  lyrics = raw ? L.parseLrc(raw) : { synced: false, lines: [] };
  drawLyrics();
}

// 比對歌詞要用歌曲長度，還沒讀到的話從下載好的檔案讀
const lengthOf = t => durations[t.id] || t.seconds || new Promise(done => {
  const probe = new Audio();
  probe.preload = 'metadata';
  probe.onloadedmetadata = () => done(probe.duration);
  probe.onerror = () => done(0);
  setTimeout(done, 5000, 0);
  probe.src = info(t).url || '';
});

// LRCLIB：公開的免費歌詞庫。找到的存在手機裡，下次不用再查
async function findLyrics(t) {
  const saved = store.get('lyrics', {});
  if (saved[t.id] !== undefined) return saved[t.id];
  const query = L.lyricsQuery(info(t).title ? `${info(t).title} ${info(t).artist || ''}` : L.pretty(t.name));
  try {
    const response = await fetch('https://lrclib.net/api/search?q=' + encodeURIComponent(query));
    if (!response.ok) return '';
    const found = L.pickLyrics(await response.json(), query, await lengthOf(t)) || '';
    const all = store.get('lyrics', {});
    all[t.id] = found;
    store.set('lyrics', all);
    return found;
  } catch { return ''; }
}

function drawLyrics() {
  const box = $('lyrics');
  box.className = lyrics && !lyrics.synced ? 'plain' : '';
  const rows = !lyrics ? ['正在找歌詞…'] : lyrics.lines.length ? lyrics.lines.map(l => l.text || '♪') : ['找不到這首歌的歌詞'];
  box.replaceChildren(...rows.map((text, i) => {
    const p = document.createElement('p');
    p.textContent = text;
    if (lyrics?.synced) p.onclick = () => { el.currentTime = lyrics.lines[i].time; };
    return p;
  }));
  box.scrollTop = 0;
}

function applySubtitles() {
  const on = $('subs').checked, isVideo = tracks[current]?.kind === 'video';
  document.body.classList.toggle('lyrics', on && current >= 0 && !isVideo);
  $('caption').textContent = on && isVideo ? L.cueAt(cues, video.currentTime) : '';
  [...video.textTracks].forEach((track, i) => { track.mode = on && !cues.length && i === 0 ? 'showing' : 'disabled'; });
}

function show() {
  const t = tracks[current];
  $('mini').hidden = !t;
  if (!t) return;
  $('cover').src = $('miniCover').src = coverOf(t);
  $('title').textContent = $('miniTitle').textContent = nameOf(t);
  $('sub').textContent = artistOf(t);
  tracks.forEach((_, i) => paintRow(i));
  drawLyrics();
  applySubtitles();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: nameOf(t), artist: artistOf(t), album: 'good music', artwork: info(t).cover ? [{ src: info(t).cover }] : [{ src: DEFAULT_COVER, sizes: '768x768', type: 'image/jpeg' }] });
  }
}

// 授權過期、歌又還沒下載好時，使用者一點就直接去重新登入（自動接歌不會跳轉）
function needsLogin(i) {
  const t = tracks[i];
  if (!t || token() || cache.get(t.id)?.url) return false;
  relogin();
  store.set('last', { id: t.id, at: 0 });
  return true;
}

function toggle() {
  const target = current < 0 ? order[0] : current;
  if ((current < 0 || !el.getAttribute('src')) && needsLogin(target)) return;
  if (current < 0) return tracks.length && start(order[0]);
  if (!el.getAttribute('src')) return start(current, { at: resumeAt });
  if (el.paused) { wantPlay = true; play(); } else { wantPlay = false; el.pause(); }
}

function skip(direction) {
  if (current < 0) return;
  if (direction < 0 && el.currentTime > 3) return void (el.currentTime = 0);
  const i = L.step(order, current, direction, repeat === 'off' ? 'off' : 'all');
  if (i !== null && !needsLogin(i)) start(i, { at: 0 });
}

function savePosition() {
  const t = tracks[current];
  if (!t || !el.currentTime) return;
  const done = el.duration && el.currentTime > el.duration - 10;
  store.set('last', { id: t.id, at: done ? 0 : el.currentTime });
  // 影片和超過 10 分鐘的長音檔，各自記住看到哪
  if (t.kind === 'video' || el.duration > 600) {
    const positions = store.get('positions', {});
    if (done || el.currentTime < 10) delete positions[t.id]; else positions[t.id] = el.currentTime;
    store.set('positions', positions);
  }
}

function paintModes() {
  all('.shuffle').forEach(b => { b.innerHTML = icon('shuffle'); b.classList.toggle('on', shuffle); });
  all('.repeat').forEach(b => { b.innerHTML = icon(repeat === 'one' ? 'one' : 'repeat'); b.classList.toggle('on', repeat !== 'off'); });
  $('chip').textContent = { off: '不循環', all: '全部循環', one: '單曲循環' }[repeat] + (shuffle ? ' · 隨機' : '');
}
const paintToggle = () => {
  all('.toggle').forEach(b => { b.innerHTML = icon(el.paused ? 'play' : 'pause'); });
  document.body.classList.toggle('playing', !el.paused);
};

let savedAt = 0;
for (const media of [audio, video]) {
  const mine = fn => () => { if (media === el) fn(); };
  media.onplay = media.onpause = mine(() => { paintToggle(); if (media.paused) savePosition(); });
  media.onloadedmetadata = mine(() => {
    if (resumeAt && resumeAt < media.duration - 5) media.currentTime = resumeAt;
    resumeAt = 0;
    const t = tracks[current];
    if (isFinite(media.duration)) { durations[t.id] = media.duration; store.set('durations', durations); paintRow(current); }
  });
  media.ontimeupdate = mine(() => {
    const { currentTime: t, duration: d } = media, fraction = d ? t / d : 0;
    if (!dragging) { $('seek').value = fraction * 1000; $('seek').style.setProperty('--p', fraction * 100 + '%'); $('now').textContent = clock(t); }
    $('total').textContent = clock(d);
    $('miniLine').style.width = `calc((100% - 20px) * ${fraction})`;
    if (media === video) $('caption').textContent = $('subs').checked ? L.cueAt(cues, t) : '';
    else if (lyrics?.synced) {
      const at = L.lineAt(lyrics, t), rows = $('lyrics').children;
      if (rows[at] && !rows[at].classList.contains('now')) {
        $('lyrics').querySelector('.now')?.classList.remove('now');
        rows[at].classList.add('now');
        $('lyrics').scrollTo({ top: rows[at].offsetTop - $('lyrics').clientHeight / 2, behavior: 'smooth' });
      }
    }
    if (Date.now() - savedAt > 5000) { savedAt = Date.now(); savePosition(); }
    if (d && isFinite(d)) try { navigator.mediaSession?.setPositionState({ duration: d, position: Math.min(t, d), playbackRate: 1 }); } catch { /* 舊版 iOS */ }
  });
  media.onended = mine(() => {
    store.set('last', { id: tracks[current].id, at: 0 });
    if (repeat === 'one') { media.currentTime = 0; play(); return; }
    let i = L.step(order, current, 1, repeat);
    // 鎖屏時 iPhone 不能開始播影片，跳到下一首歌
    for (let n = 0; document.hidden && i !== null && tracks[i].kind === 'video' && n < tracks.length; n++) i = L.step(order, i, 1, repeat);
    if (i !== null) start(i, { at: 0 });
  });
  media.onerror = mine(() => {
    const t = tracks[current];
    if (!t || !media.getAttribute('src')) return;
    // 串流失敗就整部下載後再播
    if (media === video && media.getAttribute('src').startsWith('media?')) {
      $('sub').textContent = '串流失敗，改為下載中…';
      fetchTrack(t).then(entry => { if (tracks[current] === t) { video.src = entry.url; if (wantPlay) play(); } }, error => { $('sub').textContent = error.message; });
    } else $('sub').textContent = '這個檔案無法播放';
  });
}

/* ---------- 介面事件 ---------- */
all('.toggle').forEach(b => { b.onclick = e => { e.stopPropagation(); toggle(); }; });
all('.next').forEach(b => { b.innerHTML = icon('next'); b.onclick = e => { e.stopPropagation(); skip(1); }; });
all('.prev').forEach(b => { b.innerHTML = icon('prev'); b.onclick = () => skip(-1); });
all('.shuffle').forEach(b => { b.onclick = () => { shuffle = !shuffle; store.set('shuffle', shuffle); reorder(); paintModes(); if (current >= 0) prefetch(); }; });
all('.repeat').forEach(b => { b.onclick = () => { repeat = { off: 'all', all: 'one', one: 'off' }[repeat]; store.set('repeat', repeat); paintModes(); if (current >= 0) prefetch(); }; });
$('playAll').innerHTML = icon('play');
$('playAll').onclick = () => { if (!tracks.length) return; const i = shuffle ? Math.floor(Math.random() * tracks.length) : 0; if (needsLogin(i)) return; current = i; reorder(); start(i, { at: 0 }); };
$('close').innerHTML = icon('close');
$('toList').innerHTML = icon('list');
$('close').onclick = $('toList').onclick = () => document.body.classList.remove('open');
$('mini').onclick = () => document.body.classList.add('open');
$('video').onclick = toggle;
$('subs').checked = store.get('subs', false);
$('subs').onchange = () => {
  store.set('subs', $('subs').checked);
  applySubtitles();
  const t = tracks[current];
  if ($('subs').checked && t?.kind === 'audio' && lyrics && !lyrics.lines.length) { lyrics = null; drawLyrics(); loadExtras(t); }
};
$('seek').oninput = () => { dragging = true; $('now').textContent = clock($('seek').value / 1000 * el.duration); $('seek').style.setProperty('--p', $('seek').value / 10 + '%'); };
$('seek').onchange = () => { dragging = false; if (el.duration) el.currentTime = $('seek').value / 1000 * el.duration; };
$('signin').onclick = () => signIn();
$('banner').onclick = relogin;
$('reload').onclick = scan;
$('search').oninput = filterRows;
$('search').onkeydown = e => { if (e.key === 'Enter') e.target.blur(); };
$('signout').onclick = () => {
  el.pause();
  Object.keys(localStorage).filter(k => k.startsWith('wp.')).forEach(k => localStorage.removeItem(k));
  shareToken();
  location.reload();
};
if ('mediaSession' in navigator) {
  const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* 不支援 */ } };
  on('play', () => { wantPlay = true; play(); });
  on('pause', () => { wantPlay = false; el.pause(); });
  on('nexttrack', () => skip(1));
  on('previoustrack', () => skip(-1));
  on('seekto', e => { el.currentTime = e.seekTime; });
}
// 回到 App 時授權過期就自動換新；正在播歌時不跳轉，免得音樂中斷
const renewIfIdle = () => { if (checkExpiry() && el.paused && navigator.onLine && canRenew()) signIn(true); };
document.addEventListener('visibilitychange', () => { savePosition(); if (!document.hidden && signedIn()) renewIfIdle(); });
addEventListener('pagehide', savePosition);

/* ---------- 啟動 ---------- */
navigator.serviceWorker?.register('sw.js').then(() => navigator.serviceWorker.ready).then(shareToken);
navigator.serviceWorker?.addEventListener('controllerchange', shareToken);
finishSignIn();
paintModes();
paintToggle();
$('login').hidden = signedIn();
$('app').hidden = !signedIn();
if (signedIn()) {
  const last = store.get('last', null);
  current = tracks.findIndex(t => t.id === last?.id);
  reorder();
  render();
  if (current >= 0) start(current, { autoplay: false, at: last.at });
  if (!checkExpiry()) {
    scan();
    // 記住帳號，下次自動登入時 Google 才知道用哪一個
    if (!store.get('email', null)) drive('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)').then(r => r.json()).then(d => store.set('email', d.user.emailAddress)).catch(() => {});
  } else renewIfIdle();
  setInterval(checkExpiry, 30000);
}
