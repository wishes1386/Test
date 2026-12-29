const $ = id => document.getElementById(id);
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const API = 'https://www.googleapis.com/drive/v3/files';
const store = { get: k => localStorage.getItem('wp.' + k), set: (k, v) => localStorage.setItem('wp.' + k, v) };
const audio = $('audio');
let songs = [], index = 0;
const cache = new Map();   // song index -> Promise<blob url>
const ready = new Map();   // song index -> 已下載好的 blob url（鎖屏時要立刻換歌用）
let reported = false;

function log(message) {
  const line = `${new Date().toLocaleTimeString('zh-TW', { hour12: false })}${document.hidden ? ' [背景]' : ''} ${message}`;
  const all = [...(store.get('log') || '').split('\n').filter(Boolean), line].slice(-200).join('\n');
  store.set('log', all);
  $('log').textContent = all;
}

const token = () => (Number(store.get('expires')) > Date.now() ? store.get('token') : store.get('token') && 'expired');

function saveToken(value, seconds, via) {
  store.set('token', value);
  store.set('expires', Date.now() + seconds * 1000);
  log(`登入成功（${via}），有效 ${Math.round(seconds / 60)} 分鐘`);
  refresh();
}

function refresh() {
  const left = Math.round((Number(store.get('expires')) - Date.now()) / 60000);
  $('auth').textContent = !store.get('token') ? '尚未登入' : left > 0 ? `已登入，授權剩 ${left} 分鐘` : '授權已到期，請重新登入';
  $('load').disabled = $('expire').disabled = !store.get('token');
}

function clientID() {
  const id = $('client').value.trim();
  if (!id.endsWith('.apps.googleusercontent.com')) { log('用戶端 ID 格式不對'); return null; }
  store.set('client', id);
  return id;
}

$('redirect').onclick = () => {
  const id = clientID();
  if (!id) return;
  const state = crypto.getRandomValues(new Uint32Array(4)).join('-');
  store.set('state', state);
  log('跳轉到 Google 登入');
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: id, redirect_uri: location.origin + location.pathname, response_type: 'token', scope: SCOPE, state,
  });
};

$('popup').onclick = () => {
  const id = clientID();
  if (!id) return;
  if (!window.google?.accounts) return log('Google 登入元件還沒載入，稍後再試');
  log('開啟 Google 彈出視窗');
  google.accounts.oauth2.initTokenClient({
    client_id: id, scope: SCOPE,
    callback: r => r.access_token ? saveToken(r.access_token, Number(r.expires_in), '彈出視窗') : log('登入失敗：' + r.error),
    error_callback: e => log('彈出視窗失敗：' + e.type),
  }).requestAccessToken();
};

async function drive(url) {
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token() } });
  if (!response.ok) throw new Error('雲端回應 ' + response.status + (response.status === 401 ? '（授權失效）' : ''));
  return response;
}

const list = async q => (await (await drive(API + '?' + new URLSearchParams({
  q, pageSize: 200, orderBy: 'name_natural', fields: 'files(id,name,mimeType)',
  supportsAllDrives: true, includeItemsFromAllDrives: true,
}))).json()).files;

function fetchSong(i) {
  if (!cache.has(i)) {
    const job = drive(`${API}/${songs[i].id}?alt=media&supportsAllDrives=true`)
      .then(r => r.blob())
      .then(blob => { log(`下載完成：${songs[i].name}`); const url = URL.createObjectURL(new Blob([blob], { type: songs[i].mimeType })); ready.set(i, url); return url; });
    job.catch(error => { cache.delete(i); log(`下載失敗：${songs[i].name}：${error.message}`); });
    cache.set(i, job);
  }
  return cache.get(i);
}

$('load').onclick = async () => {
  $('load').disabled = true;
  $('now').textContent = '載入中…';
  try {
    const folders = await list("name = 'good music' and mimeType = 'application/vnd.google-apps.folder' and trashed = false");
    if (!folders.length) return log('找不到 good music 資料夾');
    songs = (await list(`'${folders[0].id}' in parents and trashed = false`)).filter(f => /\.(mp3|m4a)$/i.test(f.name));
    log(`找到 ${songs.length} 首歌`);
    if (songs.length < 2) return log('至少要 2 首歌才能測接下一首');
    index = 0; cache.clear(); ready.clear();
    audio.src = await fetchSong(0);
    $('now').textContent = songs[0].name;
    $('start').disabled = $('skip').disabled = false;
    fetchSong(1).catch(() => {});
  } catch (error) { log(error.message); }
  finally { $('load').disabled = false; }
};

$('files').onchange = async () => {
  const picked = [...$('files').files];
  if (picked.length < 2) return log('請一次選 2 首以上');
  songs = picked.map(f => ({ name: f.name }));
  index = 0; cache.clear(); ready.clear();
  picked.forEach((f, i) => { ready.set(i, URL.createObjectURL(f)); cache.set(i, Promise.resolve(ready.get(i))); });
  audio.src = await fetchSong(0);
  $('now').textContent = songs[0].name;
  $('start').disabled = $('skip').disabled = false;
  log(`從檔案選了 ${songs.length} 首`);
};

function started() {
  const song = songs[index];
  $('now').textContent = song.name;
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: song.name.replace(/\.\w+$/, ''), artist: 'good music' });
}

function play(i) {
  // 已下載好就在同一個事件裡直接換歌，中間不等待：iOS 鎖屏時比較不會被擋
  const go = url => {
    index = i; reported = false;
    audio.src = url;
    const playing = audio.play();
    started();
    playing.then(() => log(`開始播放：${songs[i].name}`), error => log('接歌失敗：' + error.message));
    fetchSong((i + 1) % songs.length).catch(() => {});
  };
  if (ready.has(i)) go(ready.get(i));
  else fetchSong(i).then(go, error => log('接歌失敗：' + error.message));
}
audio.onplaying = () => log('聲音開始');
audio.ontimeupdate = () => { if (!reported && audio.currentTime >= 5) { reported = true; log('確實播超過 5 秒'); } };

$('start').onclick = () => { audio.play().then(() => { started(); log(`開始播放：${songs[index].name}`); }, e => log('無法播放：' + e.message)); };
$('skip').onclick = () => { if (audio.duration) { audio.currentTime = Math.max(0, audio.duration - 20); audio.play(); log('跳到結尾前 20 秒，請鎖屏'); } };
audio.onended = () => { log('這首播完'); play((index + 1) % songs.length); };
audio.onpause = () => { if (!audio.ended) log('暫停'); };
audio.onerror = () => log('音訊錯誤 ' + audio.error?.code);
if ('mediaSession' in navigator) {
  const on = (name, fn) => navigator.mediaSession.setActionHandler(name, fn);
  on('play', () => audio.play());
  on('pause', () => audio.pause());
  on('nexttrack', () => songs.length && play((index + 1) % songs.length));
  on('previoustrack', () => songs.length && play((index - 1 + songs.length) % songs.length));
}

$('expire').onclick = () => {
  store.set('expires', 0);
  for (const i of [...cache.keys()]) if (i !== index) { cache.delete(i); ready.delete(i); }
  log('已模擬授權到期（已丟掉預抓的下一首）');
  refresh();
};
$('copy').onclick = () => navigator.clipboard.writeText(store.get('log') || '');
$('clear').onclick = () => { store.set('log', ''); $('log').textContent = ''; };
document.addEventListener('visibilitychange', () => { log(document.hidden ? '進入背景／鎖屏' : '回到畫面'); refresh(); });

const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
$('mode').textContent = standalone ? '目前：主畫面 App 模式' : '目前：瀏覽器模式（請加到主畫面後再測）';
$('client').value = store.get('client') || '629170265677-8dta159e77hg65g79s5s1kt343bvinri.apps.googleusercontent.com';
$('log').textContent = store.get('log') || '';

// 整頁跳轉登入回來
const hash = new URLSearchParams(location.hash.slice(1));
if (hash.has('access_token') || hash.has('error')) {
  history.replaceState(null, '', location.pathname);
  if (hash.get('state') !== store.get('state')) log('登入回應不符，已忽略');
  else if (hash.has('error')) log('登入失敗：' + hash.get('error'));
  else saveToken(hash.get('access_token'), Number(hash.get('expires_in')), '整頁跳轉');
}
log(`開啟頁面（${standalone ? '主畫面' : '瀏覽器'}）`);
refresh();
setInterval(refresh, 30000);
