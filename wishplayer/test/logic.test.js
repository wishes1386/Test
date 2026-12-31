const test = require('node:test'), assert = require('node:assert');
const L = require('../logic.js');

test('kind and title', () => {
  assert.equal(L.kind('a.MP3'), 'audio'); assert.equal(L.kind('b.mp4'), 'video'); assert.equal(L.kind('c.lrc'), null);
  assert.equal(L.title('歌.名.mp3'), '歌.名');
});
test('lrc: multiple tags, offset, order', () => {
  const r = L.parseLrc('[ti:x]\n[offset:1000]\n[00:10.00][00:30.50]副歌\r\n[00:05.00]第一句');
  assert.ok(r.synced);
  assert.deepEqual(r.lines.map(l => [l.time, l.text]), [[4, '第一句'], [9, '副歌'], [29.5, '副歌']]);
  assert.equal(L.lineAt(r, 3), -1); assert.equal(L.lineAt(r, 9.2), 1);
  const p = L.parseLrc('一\n二'); assert.equal(p.synced, false); assert.equal(L.lineAt(p, 100), -1);
});
test('srt', () => {
  const c = L.parseSrt('\ufeff1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>你好</i>\r\n第二行\r\n\r\n2\r\n00:01:00.000 --> 00:01:02.000\r\n{\\an8}再見\r\n');
  assert.equal(L.cueAt(c, 2), '你好\n第二行'); assert.equal(L.cueAt(c, 61), '再見'); assert.equal(L.cueAt(c, 10), '');
});
test('decode utf-8, big5, utf-16', () => {
  assert.equal(L.decode(Buffer.from('中文', 'utf8')), '中文');
  assert.equal(L.decode(Uint8Array.from([0xa4, 0xa4, 0xa4, 0xe5])), '中文');
  assert.equal(L.decode(Uint8Array.from([0xff, 0xfe, 0x2d, 0x4e])), '中');
});
test('id3 v2.3: title, artist, cover, lyrics; garbage is ignored', () => {
  const frame = (id, body) => { const h = Buffer.alloc(10); h.write(id); h.writeUInt32BE(body.length, 4); return Buffer.concat([h, body]); };
  const u16 = s => Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  const frames = Buffer.concat([
    frame('TIT2', u16('晴天')), frame('TPE1', Buffer.from('\x03歌手', 'utf8')),
    frame('APIC', Buffer.concat([Buffer.from('\x00image/png\x00\x03\x00', 'latin1'), Buffer.from([1, 2, 3])])),
    frame('USLT', Buffer.concat([Buffer.from('\x03chi\x00', 'latin1'), Buffer.from('歌詞', 'utf8')])),
  ]);
  const head = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, frames.length >> 7, frames.length & 127]);
  const t = L.parseId3(Buffer.concat([head, frames]));
  assert.equal(t.title, '晴天'); assert.equal(t.artist, '歌手'); assert.equal(t.lyrics, '歌詞');
  assert.equal(t.picture.type, 'image/png'); assert.deepEqual([...t.picture.data], [1, 2, 3]);
  assert.deepEqual(L.parseId3(Buffer.from('not an mp3')), {});
  assert.doesNotThrow(() => L.parseId3(Buffer.concat([head, frames.subarray(0, 25)])));
});
test('play order, next and previous', () => {
  assert.deepEqual(L.order(3, 1, false), [0, 1, 2]);
  const s = L.order(20, 7, true); assert.equal(s[0], 7); assert.equal(new Set(s).size, 20);
  assert.equal(L.step([0, 1, 2], 2, 1, 'off'), null);
  assert.equal(L.step([0, 1, 2], 2, 1, 'all'), 0);
  assert.equal(L.step([2, 0, 1], 2, 1, 'off'), 0);
  assert.equal(L.step([0, 1, 2], 0, -1, 'off'), null);
});
test('pretty title drops upload noise but never goes empty', () => {
  assert.equal(L.pretty('《小小的太陽 》孫露，好聽版，經典老歌翻唱，『超高无损音質』【動態歌詞Lyrics】.mp3'), '小小的太陽 · 孫露');
  assert.equal(L.pretty('[도깨비 OST Part 1] 찬열, 펀치 (CHANYEOL, PUNCH) - Stay With Me MV.mp3'), '찬열, 펀치 (CHANYEOL, PUNCH) - Stay With Me');
  assert.equal(L.pretty('《Remember our summer》抖音熱門歌曲 中英譯歌詞.mp3'), 'Remember our summer');
  assert.equal(L.pretty('《單身即地獄4》主題曲 - At Last (中文歌詞).mp3'), '單身即地獄4 · 主題曲 - At Last');
  assert.equal(L.pretty('【動態歌詞】.mp3'), '【動態歌詞】');
  assert.equal(L.pretty('晴天.mp3'), '晴天');
});
test('search matches every word, ignoring case and width', () => {
  assert.ok(L.matches('stay punch', '펀치 - Stay With Me', 'PUNCH.mp3'));
  assert.ok(L.matches('ＡＢＣ', 'abc'));
  assert.ok(L.matches('  ', 'anything'));
  assert.ok(!L.matches('孫露 晴天', '小小的太陽 · 孫露'));
});
test('lyrics search terms and picking the right result', () => {
  assert.equal(L.lyricsQuery('小小的太陽 · 孫露'), '小小的太陽 孫露');
  assert.equal(L.lyricsQuery('찬열, 펀치 (CHANYEOL, PUNCH) - Stay With Me'), '찬열, 펀치 Stay With Me');
  const hit = (trackName, duration, syncedLyrics, plainLyrics = 'p') => ({ trackName, duration, syncedLyrics, plainLyrics });
  assert.equal(L.pickLyrics([hit('別的歌', 100, '[00:01]x')], '晴天', 200), null, 'wrong song');
  assert.equal(L.pickLyrics([hit('晴天', 250, '[00:01]long'), hit('晴天', 201, '[00:01]right')], '晴天 周', 200), '[00:01]right');
  assert.equal(L.pickLyrics([hit('晴天', 250, '[00:01]long', '只有文字')], '晴天', 200), '只有文字', 'different length: no timing');
  assert.equal(L.pickLyrics([hit('晴天', 200, null, null)], '晴天', 200), null);
});
