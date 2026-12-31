/* 墨阅 · 核心解析（纯函数，无 DOM 依赖，可在浏览器与 Node 中共用） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ReaderCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 编码探测 / 解码 ---------------- */

  // 把 ArrayBuffer / Uint8Array 解码为字符串：BOM → UTF-16 启发式 → 严格 UTF-8 → GB18030 兜底
  function decodeBytes(buffer) {
    var u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (!u8 || u8.length === 0) return '';

    if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) {
      return new TextDecoder('utf-8').decode(u8.subarray(3));
    }
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(u8.subarray(2));
    }
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(u8.subarray(2));
    }

    // 无 BOM 的 UTF-16：ASCII 字符的高字节为 0
    var sampleLen = Math.min(u8.length, 4096);
    var zeros = 0;
    for (var i = 0; i < sampleLen; i++) if (u8[i] === 0) zeros++;
    if (sampleLen > 16 && zeros / sampleLen > 0.2) {
      try { return new TextDecoder('utf-16le').decode(u8); } catch (e) { /* ignore */ }
    }

    // 严格 UTF-8：遇到非法字节会抛错（GBK 中文文本基本都会失败）
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch (e) { /* 继续尝试 GB18030 */ }

    try { return new TextDecoder('gb18030').decode(u8); } catch (e) { /* ignore */ }
    return new TextDecoder('utf-8').decode(u8);
  }

  // 解码网页字节：优先响应头 charset，其次 HTML meta charset，最后走 decodeBytes 猜测
  function decodeHtmlBytes(buffer, contentType) {
    var u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    var charset = '';
    var m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
    if (m) charset = m[1];

    if (!charset) {
      var head = '';
      var n = Math.min(u8.length, 2048);
      for (var i = 0; i < n; i++) head += String.fromCharCode(u8[i]);
      m = /charset\s*=\s*["']?([\w-]+)/i.exec(head);
      if (m) charset = m[1];
    }

    charset = (charset || '').toLowerCase().trim();
    if (charset && charset !== 'utf-8' && charset !== 'utf8') {
      try { return new TextDecoder(charset).decode(u8); } catch (e) { /* 回退 */ }
    }
    return decodeBytes(u8);
  }

  /* ---------------- 文本工具 ---------------- */

  function cleanText(t) {
    return String(t == null ? '' : t)
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/\u3000/g, ' ')
      .replace(/^[ \t]+/gm, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 章节标题行判定（要求关键词后有分隔符或直接结束，避免「第三节课后，同学们都走了」这类误判）
  function isChapterHeading(line) {
    var s = String(line || '').trim();
    if (!s || s.length > 40) return false;
    var m = /^第\s*[0-9０-９零一二三四五六七八九十百千万两〇]{1,10}\s*[章节回卷集部篇话幕](.*)$/.exec(s);
    if (m) return /^(?:[\s:：、.．\-—·]|$)/.test(m[1]);
    if (/^(序章|序言|楔子|引子|引言|前言|后记|尾声|终章|番外篇?)(?:[\s:：、.．\-—·]|$)/.test(s)) return true;
    if (/^(Chapter|CHAPTER|Part|PART)\s+[0-9IVXLCM]+/i.test(s)) return true;
    return false;
  }

  function stripTitleNoise(name) {
    var orig = String(name || '').replace(/\.[^.\/\\]+$/, '').trim();
    var t = orig;
    if (!t) return '';
    var reBracket = /[（(【\[][^（）()【】\[\]]{0,10}(全本|完结|精校版?|精校|完整版|无删减|TXT|txt|全|完)[^（）()【】\[\]]{0,6}[）)】\]]\s*$/;
    var reBare = /\s*(全本|完结|精校版?|完整版|无删减|TXT|txt)\s*$/;
    for (var i = 0; i < 6; i++) {
      var n = t.replace(reBracket, '').replace(reBare, '').trim();
      if (n === t) break;
      t = n;
    }
    t = t.replace(/[_\-\s]+$/g, '').trim();
    return t || orig;
  }

  // 按长度切分长文本，优先在换行 / 句号处断开
  function splitTextBySize(text, size) {
    var parts = [];
    var rest = String(text || '');
    while (rest.length > size) {
      var window_ = rest.slice(0, size);
      var cut = -1;
      var nl = window_.lastIndexOf('\n');
      if (nl > size * 0.5) cut = nl + 1;
      if (cut < 0) {
        var dot = Math.max(window_.lastIndexOf('。'), window_.lastIndexOf('！'), window_.lastIndexOf('？'));
        if (dot > size * 0.5) cut = dot + 1;
      }
      if (cut < 0) cut = size;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut);
    }
    if (rest.trim()) parts.push(rest.trim());
    return parts.filter(function (x) { return x.length > 0; });
  }

  // 规整中英文混排空格：去掉紧贴中文/中文标点的空格，避免两端对齐时被拉出大片空隙
  // 例：「引入了全新的 API，叫做 React Hooks」→「引入了全新的API，叫做 React Hooks」
  var CJK = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef';
  var CJK_TRAIL = new RegExp('([' + CJK + '])[ \\t]+', 'g');
  var CJK_LEAD = new RegExp('[ \\t]+([' + CJK + '])', 'g');
  function tidyCjkSpaces(text) {
    return String(text == null ? '' : text).replace(CJK_TRAIL, '$1').replace(CJK_LEAD, '$1');
  }

  function splitLongChapters(chapters, maxLen) {    maxLen = maxLen || 12000;
    var out = [];
    chapters.forEach(function (ch) {
      var text = String(ch.text || '');
      if (text.length <= maxLen) { out.push({ title: ch.title, text: text }); return; }
      var parts = splitTextBySize(text, maxLen);
      parts.forEach(function (part, i) {
        out.push({ title: i === 0 ? ch.title : ch.title + '（续' + (i + 1) + '）', text: part });
      });
    });
    return out;
  }

  /* ---------------- TXT 解析 ---------------- */

  function parseTxt(raw, filename) {
    var source = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').replace(/\uFEFF/g, '');
    var lines = source.split('\n');
    var title = stripTitleNoise(filename || '');
    var author = '';

    // 书名：首行形如《书名》；作者：前 200 行里的「作者：xxx」
    var head = lines.slice(0, Math.min(lines.length, 200));
    for (var i = 0; i < head.length; i++) {
      var line = head[i].trim();
      if (!line) continue;
      var mTitle = /^《([^《》]{1,40})》/.exec(line);
      if (mTitle && !author) title = mTitle[1].trim();
      var mAuthor = /^作\s*者\s*[:：]\s*(.{1,30})$/.exec(line);
      if (mAuthor) { author = mAuthor[1].trim(); break; }
    }

    // 找出章节标题行
    var heads = [];
    for (var j = 0; j < lines.length; j++) {
      if (isChapterHeading(lines[j])) heads.push(j);
    }

    var chapters = [];
    if (heads.length >= 2 || (heads.length === 1 && lines.length > 20 && heads[0] < lines.length * 0.1)) {
      // 开头卷首（仅当内容足够长才保留）
      var pre = cleanText(lines.slice(0, heads[0]).join('\n'));
      if (pre.length > 80) chapters.push({ title: '卷首', text: pre });

      for (var k = 0; k < heads.length; k++) {
        var start = heads[k];
        var end = k + 1 < heads.length ? heads[k + 1] : lines.length;
        var chTitle = lines[start].trim().replace(/\s+/g, ' ').slice(0, 40);
        var body = cleanText(lines.slice(start + 1, end).join('\n'));
        if (!body) continue; // 例如「第一卷」后面紧接「第一章」的空标题
        chapters.push({ title: chTitle, text: body });
      }
    }

    // 没有可靠章节 → 按字数切分
    if (chapters.length < 2) {
      if (chapters.length === 1) {
        var first = chapters[0];
        if (first.title === '卷首') chapters = [{ title: '正文', text: first.text }];
      }
      if (chapters.length < 2) {
        var full = cleanText(chapters.length === 1 ? chapters[0].text : source);
        var parts = splitTextBySize(full, 6000);
        if (parts.length <= 1) {
          chapters = [{ title: '正文', text: full }];
        } else {
          chapters = parts.map(function (p, idx) { return { title: '第 ' + (idx + 1) + ' 节', text: p }; });
        }
      }
    }

    chapters = splitLongChapters(chapters, 12000);

    var chars = 0;
    chapters.forEach(function (c) { chars += c.text.length; });
    return { title: title || '未命名', author: author, chapters: chapters, chars: chars };
  }

  /* ---------------- 其他工具 ---------------- */

  function normalizeUrl(input) {
    var s = String(input || '').trim();
    if (!s) throw new Error('链接为空');
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = 'https://' + s.replace(/^\/+/, '');
    var u;
    try { u = new URL(s); } catch (e) { throw new Error('链接格式不正确'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http / https 链接');
    if (!u.hostname || u.hostname.indexOf('.') < 0) throw new Error('链接格式不正确');
    return u.href;
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  return {
    decodeBytes: decodeBytes,
    decodeHtmlBytes: decodeHtmlBytes,
    cleanText: cleanText,
    isChapterHeading: isChapterHeading,
    stripTitleNoise: stripTitleNoise,
    splitTextBySize: splitTextBySize,
    tidyCjkSpaces: tidyCjkSpaces,
    splitLongChapters: splitLongChapters,
    parseTxt: parseTxt,
    normalizeUrl: normalizeUrl,
    hostOf: hostOf
  };
});
