// 純邏輯：解析歌詞、字幕、ID3，以及播放順序。瀏覽器和 node 測試共用。
(function (root) {
  const ext = name => name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const kind = name => ['mp3', 'm4a'].includes(ext(name)) ? 'audio' : ['mp4', 'm4v', 'mov'].includes(ext(name)) ? 'video' : null;
  const title = name => name.replace(/\.[^.]+$/, '');

  // 把影片下載來的長檔名整理成歌名
  function pretty(name) {
    let s = title(name).replace(/【[^】]*】|『[^』]*』|^\s*\[[^\]]*\]/g, ' ')
      .replace(/[(（]\s*(中文歌詞|歌詞版?|lyrics?|official[^)）]*)\s*[)）]/gi, ' ').replace(/\s+(official\s+)?(MV|lyrics?)\s*$/i, '');
    const book = s.match(/^\s*《\s*([^》]+?)\s*》(.*)$/);
    if (book) {
      const rest = book[2].split(/[，,｜|]|抖音|熱門|中英/)[0].trim();
      s = rest ? `${book[1]} · ${rest}` : book[1];
    }
    return s.replace(/\s+/g, ' ').trim() || title(name);
  }

  // 搜尋：每個詞都要找得到，不分大小寫和全形半形
  function matches(query, ...texts) {
    const flat = s => s.normalize('NFKC').toLowerCase();
    const all = flat(texts.join(' '));
    return flat(query).split(/\s+/).every(word => all.includes(word));
  }

  // 用歌名到歌詞庫查：去掉括號和分隔符號
  const lyricsQuery = name => name.replace(/[(（][^)）]*[)）]/g, ' ').replace(/ [-·] |·/g, ' ').replace(/\s+/g, ' ').trim();

  // 只收歌名對得上或長度幾乎一樣的結果；長度不同就不用時間軸，免得對不上
  function pickLyrics(results, query, seconds) {
    const flat = s => (s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const q = flat(query), near = r => seconds > 0 && Math.abs(r.duration - seconds) <= 5;
    const ok = results.filter(r => (r.syncedLyrics || r.plainLyrics) && ((flat(r.trackName) && q.includes(flat(r.trackName))) || (seconds > 0 && Math.abs(r.duration - seconds) <= 2)));
    const timed = ok.find(r => near(r) && r.syncedLyrics);
    if (timed) return timed.syncedLyrics;
    const best = ok.find(near) || ok[0];
    return best ? best.plainLyrics || null : null;
  }

  function decode(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    for (const encoding of ['utf-8', 'big5', 'gb18030']) {
      try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { /* 換下一個 */ }
    }
    return new TextDecoder().decode(bytes);
  }

  const lines = text => text.replace(/^\ufeff/, '').split(/\r\n|\r|\n/);

  function parseLrc(text) {
    let offset = 0; const timed = [], plain = [];
    for (let rest of lines(text)) {
      rest = rest.trim();
      const o = rest.match(/^\[offset:\s*([+-]?\d+)\]/);
      if (o) { offset = o[1] / 1000; continue; }
      const times = []; let m;
      while ((m = rest.match(/^\[(\d+):(\d+(?:\.\d+)?)\]/))) { times.push(m[1] * 60 + +m[2]); rest = rest.slice(m[0].length); }
      if (times.length) times.forEach(time => timed.push({ time, text: rest.trim() }));
      else if (!/^\[[a-z]+:.*\]$/i.test(rest)) plain.push(rest);
    }
    if (!timed.length) return { synced: false, lines: plain.map(t => ({ time: 0, text: t })) };
    timed.sort((a, b) => a.time - b.time);
    return { synced: true, lines: timed.map(l => ({ time: Math.max(0, l.time - offset), text: l.text })) };
  }

  const lineAt = (lyrics, time) => lyrics.synced ? lyrics.lines.reduce((hit, l, i) => l.time <= time ? i : hit, -1) : -1;

  function parseSrt(text) {
    const all = lines(text), cues = [];
    const seconds = s => { const m = s.match(/(\d+):(\d+):(\d+)[,.](\d+)/); return m && m[1] * 3600 + m[2] * 60 + +m[3] + +('0.' + m[4]); };
    for (let i = 0; i < all.length; i++) {
      const [a, b] = all[i].split('-->');
      if (b === undefined || seconds(a) === null || seconds(b) === null) continue;
      const body = [];
      while (all[i + 1]?.trim()) body.push(all[++i].replace(/<[^>]+>|\{\\[^}]*\}/g, ''));
      cues.push({ start: seconds(a), end: seconds(b), text: body.join('\n') });
    }
    return cues;
  }

  const cueAt = (cues, t) => cues.filter(c => c.start <= t && t < c.end).map(c => c.text).join('\n');

  function parseId3(b) {
    const out = {};
    if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33 || b[3] < 3) return out;
    const safe = i => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
    const big = i => b[i] * 16777216 + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
    const end = Math.min(b.length, 10 + safe(6));
    const text = (enc, d) => (enc === 1 ? decode(d) : enc === 2 ? new TextDecoder('utf-16be').decode(d) : decode(d)).replace(/\0+$/, '');
    // 回傳字串結束符之後的位置
    const skip = (enc, d, i) => { if (enc === 1 || enc === 2) { while (i + 1 < d.length && (d[i] || d[i + 1])) i += 2; return i + 2; } while (i < d.length && d[i]) i++; return i + 1; };
    let at = 10 + (b[5] & 0x40 ? (b[3] === 4 ? safe(10) : big(10) + 4) : 0);
    while (at + 10 <= end) {
      const id = String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
      const size = b[3] === 4 ? safe(at + 4) : big(at + 4);
      if (!size || at + 10 + size > end) break;
      const d = b.subarray(at + 10, at + 10 + size), enc = d[0];
      const key = { TIT2: 'title', TPE1: 'artist', TALB: 'album' }[id];
      if (key) out[key] = text(enc, d.subarray(1));
      else if (id === 'APIC') {
        const mimeEnd = skip(0, d, 1);
        const type = String.fromCharCode(...d.subarray(1, mimeEnd - 1)) || 'image/jpeg';
        out.picture = { type, data: d.subarray(skip(enc, d, mimeEnd + 1)) };
      } else if (id === 'USLT') out.lyrics = text(enc, d.subarray(skip(enc, d, 4)));
      at += 10 + size;
    }
    return out;
  }

  function order(count, first, shuffle) {
    const list = [...Array(count).keys()];
    if (!shuffle) return list;
    list.splice(first, 1);
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    return [first, ...list];
  }

  function step(list, current, direction, repeat) {
    const next = list.indexOf(current) + direction;
    if (next >= 0 && next < list.length) return list[next];
    return repeat === 'all' && list.length ? list[(next + list.length) % list.length] : null;
  }

  const api = { kind, title, pretty, matches, lyricsQuery, pickLyrics, decode, parseLrc, lineAt, parseSrt, cueAt, parseId3, order, step };
  if (typeof module === 'object') module.exports = api; else root.Logic = api;
})(this);
