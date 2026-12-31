/* 墨阅 · 应用逻辑 */
(function () {
  'use strict';

  var Core = window.ReaderCore;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* ==================== 常量 / 设置 ==================== */

  var LS_KEY = 'moyue.settings.v2';
  var DEFAULTS = { fontSize: 19, lineHeight: 1.9, font: 'system', theme: 'paper', pageMode: 'slide', keepAwake: false };
  var FONTS = {
    system: '-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif',
    song: '"Songti SC","STSong","SimSun",Georgia,serif',
    kai: '"Kaiti SC","STKaiti","KaiTi","Kaiti TC",serif'
  };
  var THEME_COLORS = { paper: '#F7F4EA', sepia: '#EFE1C6', green: '#CCE0CC', blue: '#DDE7F0', night: '#121316' };
  var PALETTE = [
    ['#4B7A5F', '#2B4A3A'], ['#8A5A44', '#4E2F22'], ['#5A6E9C', '#2F3B5C'],
    ['#A8743A', '#5E3D1A'], ['#6B5B95', '#3A2E58'], ['#3E7C8C', '#1F4450'],
    ['#9C4F5C', '#5A2833'], ['#6E7F4E', '#3A4527'], ['#8C6A3F', '#4F3A1F'],
    ['#4F6D7A', '#283B45']
  ];

  var settings = Object.assign({}, DEFAULTS);
  try { Object.assign(settings, JSON.parse(localStorage.getItem(LS_KEY) || '{}')); } catch (e) { /* ignore */ }

  /* ==================== 运行时状态 ==================== */

  var db = null;
  var shelf = [];              // 书架元数据列表
  var S = {
    book: null, chapters: [], charsBefore: [], totalChars: 1,
    chapterIndex: 0, page: 0, pages: 1, pageW: 320, gap: 34,
    ready: false, barsOpen: false, turning: false, wakeLock: null,
    chapterRatio: 0
  };

  /* ==================== 基础工具 ==================== */

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function nextFrame() { return new Promise(function (r) { requestAnimationFrame(function () { r(); }); }); }
  function doubleFrame() { return nextFrame().then(nextFrame); }
  function uid(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  var toastTimer = null;
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2300);
  }

  /* ==================== IndexedDB ==================== */

  function openDB() {
    return new Promise(function (resolve, reject) {
      var r = indexedDB.open('moyue-db', 1);
      r.onupgradeneeded = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('content')) d.createObjectStore('content', { keyPath: 'id' });
      };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
  }
  function idbReq(r) {
    return new Promise(function (resolve, reject) {
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
  }
  function dbGet(store, key) { return idbReq(db.transaction(store, 'readonly').objectStore(store).get(key)); }
  function dbPut(store, val) { return idbReq(db.transaction(store, 'readwrite').objectStore(store).put(val)); }
  function dbDel(store, key) { return idbReq(db.transaction(store, 'readwrite').objectStore(store).delete(key)); }
  function dbAll(store) { return idbReq(db.transaction(store, 'readonly').objectStore(store).getAll()); }

  /* ==================== 设置应用 ==================== */

  function saveSettings() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
    applySettings();
  }

  function applySettings() {
    var root = document.documentElement;
    root.dataset.theme = settings.theme;
    root.style.setProperty('--fs', settings.fontSize + 'px');
    root.style.setProperty('--lh', String(settings.lineHeight));
    root.style.setProperty('--reader-font', FONTS[settings.font] || FONTS.system);
    var meta = $('#meta-theme-color');
    if (meta) meta.setAttribute('content', THEME_COLORS[settings.theme] || '#F7F4EA');

    var fsVal = $('#fs-val'); if (fsVal) fsVal.textContent = String(settings.fontSize);
    var lhRange = $('#lh-range'); if (lhRange) lhRange.value = settings.lineHeight;
    var lhVal = $('#lh-val'); if (lhVal) lhVal.textContent = Number(settings.lineHeight).toFixed(1);
    $$('#font-seg button').forEach(function (b) { b.classList.toggle('on', b.dataset.v === settings.font); });
    $$('#theme-row button').forEach(function (b) { b.classList.toggle('on', b.dataset.v === settings.theme); });
    $$('#mode-seg button').forEach(function (b) { b.classList.toggle('on', b.dataset.v === settings.pageMode); });
    var wake = $('#wake-toggle'); if (wake) wake.checked = !!settings.keepAwake;

    var reader = $('#reader');
    reader.classList.toggle('reading-scroll', settings.pageMode === 'scroll');
    reader.classList.toggle('reading-paged', settings.pageMode !== 'scroll');
  }

  /* ==================== 书架 ==================== */

  function paletteFor(str) {
    var h = 0;
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  function coverChar(title) {
    var t = String(title || '').replace(/^[《「『【\[（(]+/, '').trim();
    return t ? Array.from(t)[0] : '书';
  }

  function fmtChars(n) {
    if (n >= 10000) return (n / 10000).toFixed(1) + ' 万字';
    return (n || 0) + ' 字';
  }

  function refreshShelf() {
    return dbAll('meta').then(function (metas) {
      shelf = metas.sort(function (a, b) { return (b.lastReadAt || b.createdAt) - (a.lastReadAt || a.createdAt); });
      renderShelf();
    });
  }

  function renderShelf() {
    var grid = $('#shelf-grid');
    var empty = $('#shelf-empty');
    var sub = $('#shelf-sub');
    grid.replaceChildren();

    if (!shelf.length) {
      empty.classList.remove('hidden');
      sub.textContent = '把想读的文字，收进自己的书架';
      return;
    }
    empty.classList.add('hidden');

    var totalChars = 0;
    shelf.forEach(function (m) { totalChars += m.chars || 0; });
    sub.textContent = '共 ' + shelf.length + ' 本 · ' + fmtChars(totalChars);

    shelf.forEach(function (meta) {
      var pal = paletteFor(meta.title || meta.id);
      var card = document.createElement('div');
      card.className = 'card';
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');

      var cover = document.createElement('div');
      cover.className = 'cover';
      cover.style.background = 'linear-gradient(155deg,' + pal[0] + ',' + pal[1] + ')';
      var ct = document.createElement('span');
      ct.className = 'cover-t';
      ct.textContent = coverChar(meta.title);
      cover.appendChild(ct);
      var pct = meta.progress && meta.progress.percent ? meta.progress.percent : 0;
      if (pct > 0.005) {
        var bar = document.createElement('i');
        bar.className = 'cover-bar';
        bar.style.width = Math.max(4, Math.min(100, Math.round(pct * 100))) + '%';
        cover.appendChild(bar);
      }

      var title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = meta.title || '未命名';

      var info = document.createElement('div');
      info.className = 'card-sub';
      var bits = [];
      if (meta.type === 'web') bits.push('网页');
      if (pct > 0.005) bits.push('已读 ' + Math.round(pct * 100) + '%');
      else bits.push(fmtChars(meta.chars || 0));
      if (meta.author) bits.push(meta.author);
      info.textContent = bits.join(' · ');

      card.append(cover, title, info);

      // 长按 → 操作面板；点击 → 打开
      var pressTimer = null, pressStart = null, longPressed = false;
      function cancelPress() { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } pressStart = null; }

      card.addEventListener('touchstart', function (e) {
        if (e.touches.length !== 1) return;
        var t = e.touches[0];
        pressStart = { x: t.clientX, y: t.clientY };
        longPressed = false;
        cancelPress();
        pressStart = { x: t.clientX, y: t.clientY };
        pressTimer = setTimeout(function () {
          pressTimer = null;
          if (navigator.vibrate) { try { navigator.vibrate(12); } catch (err) { /* ignore */ } }
          longPressed = true;
          openBookMenu(meta);
        }, 520);
      }, { passive: true });

      card.addEventListener('touchmove', function (e) {
        if (!pressStart) return;
        var t = e.touches[0];
        if (Math.abs(t.clientX - pressStart.x) > 10 || Math.abs(t.clientY - pressStart.y) > 10) cancelPress();
      }, { passive: true });

      card.addEventListener('touchend', function () { cancelPress(); });
      card.addEventListener('touchcancel', function () { cancelPress(); });

      card.addEventListener('contextmenu', function (e) { e.preventDefault(); openBookMenu(meta); });

      card.addEventListener('click', function (e) {
        if (longPressed) { longPressed = false; e.preventDefault(); e.stopPropagation(); return; }
        openBook(meta.id);
      });
      card.addEventListener('keydown', function (e) { if (e.key === 'Enter') openBook(meta.id); });

      grid.appendChild(card);
    });
  }

  function openBookMenu(meta) {
    openActionSheet({
      title: '《' + (meta.title || '未命名') + '》 · ' + (meta.chapterCount || 0) + ' 章 · ' + fmtChars(meta.chars || 0),
      items: [
        { label: '重命名', onClick: function () { return renameBook(meta); } },
        { label: '删除这本书', danger: true, onClick: function () { return confirmDeleteBook(meta); } }
      ]
    });
  }

  function renameBook(meta) {
    return askInput({ title: '重命名书籍', value: meta.title, confirmText: '保存' }).then(function (v) {
      if (v == null) return;
      var t = String(v).trim();
      if (!t) { toast('名称不能为空'); return; }
      meta.title = t.slice(0, 60);
      return dbPut('meta', meta).then(function () { toast('已重命名'); return refreshShelf(); });
    });
  }

  function confirmDeleteBook(meta) {
    return askConfirm({
      title: '删除《' + (meta.title || '未命名') + '》？',
      message: '会同时删除这本书的正文、阅读进度和书签，且无法恢复。',
      confirmText: '删除',
      danger: true
    }).then(function (ok) {
      if (!ok) return;
      return Promise.all([dbDel('meta', meta.id), dbDel('content', meta.id)]).then(function () {
        toast('已删除');
        return refreshShelf();
      });
    });
  }

  /* ==================== 导入 TXT ==================== */

  function importTxtFile(file) {
    return file.arrayBuffer().then(function (buf) {
      var text = Core.decodeBytes(buf);
      var parsed = Core.parseTxt(text, file.name || '未命名.txt');
      if (!parsed.chapters.length || parsed.chars < 5) throw new Error('文件内容为空');
      var meta = {
        id: uid('b'), type: 'txt', title: parsed.title, author: parsed.author || '',
        createdAt: Date.now(), lastReadAt: 0,
        chapterCount: parsed.chapters.length, chars: parsed.chars,
        progress: null, bookmarks: []
      };
      return dbPut('meta', meta).then(function () {
        return dbPut('content', { id: meta.id, chapters: parsed.chapters });
      }).then(function () { return meta; });
    }).catch(function (err) {
      throw new Error((file.name || '文件') + ' 导入失败：' + (err.message || err));
    });
  }

  function handleTxtFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var chain = Promise.resolve();
    var okCount = 0, lastTitle = '';
    files.forEach(function (f) {
      chain = chain.then(function () {
        return importTxtFile(f).then(function (meta) {
          okCount++; lastTitle = meta.title;
        }).catch(function (err) { toast(err.message || String(err)); });
      });
    });
    chain.then(function () {
      if (okCount === 1) toast('已导入《' + lastTitle + '》');
      else if (okCount > 1) toast('已导入 ' + okCount + ' 本书');
      return refreshShelf();
    });
  }

  /* ==================== 网页抓取 ==================== */

  function fetchWithTimeout(url, ms, init) {
    var ctrl = new AbortController();
    var t = setTimeout(function () { ctrl.abort(); }, ms || 14000);
    var opt = Object.assign({ signal: ctrl.signal, redirect: 'follow', credentials: 'omit' }, init || {});
    return fetch(url, opt).then(function (res) {
      clearTimeout(t);
      return res;
    }, function (err) {
      clearTimeout(t);
      throw err;
    });
  }

  function cleanTitle(raw, url) {
    var t = String(raw || '').replace(/\s+/g, ' ').trim();
    var short = t.replace(/\s*[-_|—–]\s*[^-_|—–]{2,24}$/, '').trim();
    if (short) t = short;
    t = t.replace(/(文章|正文|在线阅读|全文阅读|官网)$/, '').trim() || t;
    if (!t) t = Core.hostOf(url) || '网页文章';
    return t.slice(0, 60);
  }

  // 从 HTML 中提取正文（轻量 Readability：段落打分 + 链接密度惩罚）
  function extractArticle(html, url) {
    var doc = new DOMParser().parseFromString(html || '', 'text/html');
    var rawTitle = (doc.querySelector('meta[property="og:title"]') || {}).content ||
      (doc.querySelector('h1') && doc.querySelector('h1').textContent) || doc.title || '';
    var rawAuthor = (doc.querySelector('meta[name="author"]') || {}).content ||
      (doc.querySelector('meta[property="article:author"]') || {}).content || '';

    $$('script,style,noscript,iframe,svg,form,nav,header,footer,aside,button,select,input,textarea,link,canvas,video,audio,noframes,[role="navigation"],[aria-hidden="true"]', doc)
      .forEach(function (n) { n.remove(); });

    var badRe = /comment|share|footer|sidebar|related|recommend|advert|\bads?\b|toolbar|breadcrumb|pagination|pager|menu|copyright|subscribe|popup|modal|login|qrcode|reward|hot-?list|tag-?list/i;
    $$('div,section,ul,ol,aside', doc).forEach(function (n) {
      var c = (typeof n.className === 'string' ? n.className : '') + ' ' + (n.id || '');
      if (badRe.test(c) && (n.textContent || '').length < 5000) n.remove();
    });

    // 段落打分
    var scores = new Map();
    $$('p,pre,blockquote,li,td', doc).forEach(function (el) {
      var t = (el.textContent || '').trim();
      if (t.length < 20) return;
      var p = el.parentElement, depth = 0;
      while (p && depth < 3) {
        scores.set(p, (scores.get(p) || 0) + t.length / (depth + 1));
        p = p.parentElement; depth++;
      }
    });

    var best = null, bestScore = 0;
    scores.forEach(function (v, k) {
      var linkLen = 0;
      $$('a', k).forEach(function (a) { linkLen += (a.textContent || '').length; });
      var textLen = Math.max(1, (k.textContent || '').length);
      var adjusted = v * (1 - Math.min(0.9, linkLen / textLen));
      if (adjusted > bestScore) { bestScore = adjusted; best = k; }
    });
    if (!best || bestScore < 150) best = doc.body || doc.documentElement;

    // 收集块级文本（跳过嵌套重复：li > p 只取 li）
    var nodes = $$('h2,h3,p,li,blockquote,pre', best);
    var nodeSet = new Set(nodes);
    var blocks = [];
    var seenText = {};
    nodes.forEach(function (n) {
      var anc = n.parentElement;
      while (anc && anc !== best) {
        if (nodeSet.has(anc) && /^(LI|BLOCKQUOTE)$/.test(anc.tagName)) return;
        anc = anc.parentElement;
      }
      var tag = n.tagName;
      var text = Core.tidyCjkSpaces((n.textContent || '').replace(/\s+/g, ' ').trim());
      if (tag === 'H2' || tag === 'H3') {
        if (text.length >= 2 && text.length <= 40) blocks.push({ tag: 'H', text: text });
        return;
      }
      if (text.length < 2) return;
      if (seenText[text]) return;
      seenText[text] = 1;
      blocks.push({ tag: 'P', text: text });
    });

    // 兜底：从容器纯文本重建段落
    if (blocks.length < 2 || blocks.reduce(function (s, b) { return s + b.text.length; }, 0) < 60) {
      var plain = (best.innerText || best.textContent || '');
      plain = plain.replace(/\r\n?/g, '\n');
      var lines = plain.split(/\n+/).map(function (s) { return Core.tidyCjkSpaces(s.replace(/\s+/g, ' ').trim()); })
        .filter(function (s) { return s.length >= 12; });
      blocks = [];
      var seen2 = {};
      lines.forEach(function (s) { if (!seen2[s]) { seen2[s] = 1; blocks.push({ tag: 'P', text: s }); } });
    }

    // 按 H2/H3 分节（至少 2 个小节才分）
    var hCount = blocks.filter(function (b) { return b.tag === 'H'; }).length;
    var title = cleanTitle(rawTitle, url);
    var sections = [];
    if (hCount >= 2) {
      var cur = null;
      blocks.forEach(function (b) {
        if (b.tag === 'H') { cur = { title: b.text, paras: [] }; sections.push(cur); return; }
        if (!cur) { cur = { title: '正文', paras: [] }; sections.push(cur); }
        cur.paras.push(b.text);
      });
      sections = sections.filter(function (s) { return s.paras.join('').length >= 20 || sections.length === 1; });
    }
    if (!sections.length) {
      sections = [{ title: '正文', paras: blocks.filter(function (b) { return b.tag === 'P'; }).map(function (b) { return b.text; }) }];
      if (!sections[0].paras.length) sections[0].paras = blocks.map(function (b) { return b.text; });
    }

    var chapters = sections.map(function (s) { return { title: s.title, text: s.paras.join('\n') }; })
      .filter(function (c) { return c.text.trim().length > 0; });
    var chars = 0;
    chapters.forEach(function (c) { chars += c.text.length; });
    if (chars < 60) throw new Error('没有提取到正文');
    return { title: title, author: String(rawAuthor || '').trim().slice(0, 30), chapters: chapters, chars: chars };
  }

  // 解析 r.jina.ai 返回的 Markdown 阅读文本
  function parseReaderText(text, url) {
    if (/^\s*\{/.test(text)) {
      try {
        var j = JSON.parse(text);
        if (j && (j.error || j.code)) throw new Error('解析服务返回错误');
      } catch (e) { if (e.message === '解析服务返回错误') throw e; }
    }
    var title = '';
    var m = /^Title:\s*(.+)$/m.exec(text);
    if (m) title = m[1].trim();
    var body = text;
    var idx = text.indexOf('Markdown Content:');
    if (idx >= 0) body = text.slice(idx + 'Markdown Content:'.length);

    var lines = body.split(/\n+/).map(function (s) {
      return s
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, '')
        .replace(/[*_`~]{1,3}/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    }).map(function (s) { return Core.tidyCjkSpaces(s); }).filter(function (s) { return s.length >= 2; });

    var seen = {}, paras = [];
    lines.forEach(function (s) { if (!seen[s]) { seen[s] = 1; paras.push(s); } });
    if (!paras.length) throw new Error('没有提取到正文');
    var textOut = paras.join('\n');
    if (textOut.length < 60) throw new Error('没有提取到正文');
    return {
      title: cleanTitle(title, url), author: '',
      chapters: [{ title: '正文', text: textOut }], chars: textOut.length
    };
  }

  async function fetchArticle(url) {
    var enc = encodeURIComponent(url);
    var attempts = [
      {
        name: '内置通道', kind: 'html', url: '/api/fetch', timeout: 16000,
        init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url }) }
      },
      { name: '直接访问', kind: 'html', url: url, timeout: 8000 },
      { name: '代理通道 1', kind: 'html', url: 'https://api.allorigins.win/raw?url=' + enc, timeout: 12000 },
      { name: '阅读模式解析', kind: 'reader', url: 'https://r.jina.ai/' + url, timeout: 15000 },
      { name: '代理通道 2', kind: 'html', url: 'https://corsproxy.io/?url=' + enc, timeout: 12000 },
      { name: '代理通道 3', kind: 'html', url: 'https://api.codetabs.com/v1/proxy/?quest=' + enc, timeout: 12000 }
    ];
    var lastErr = null;
    var started = Date.now();

    for (var i = 0; i < attempts.length; i++) {
      if (Date.now() - started > 46000) break;
      var a = attempts[i];
      setUrlStatus('正在尝试 ' + a.name + '…');
      try {
        var res = await fetchWithTimeout(a.url, a.timeout || 14000, a.init);
        if (!res.ok) {
          var msg = 'HTTP ' + res.status;
          try {
            var j = await res.json();
            if (j && j.error) msg = j.error;
          } catch (e) { /* 非 JSON 响应 */ }
          throw new Error(msg);
        }
        var art;
        if (a.kind === 'reader') {
          var text = await res.text();
          art = parseReaderText(text, url);
        } else {
          var buf = await res.arrayBuffer();
          var html = Core.decodeHtmlBytes(buf, res.headers.get('content-type') || '');
          art = extractArticle(html, url);
        }
        if (!art || !art.chapters || !art.chapters.length || art.chars < 60) throw new Error('正文过短或解析失败');
        return art;
      } catch (err) {
        lastErr = err;
      }
    }
    var reason = (lastErr && lastErr.message) ? lastErr.message : '网络或站点限制';
    throw new Error('抓取失败：' + reason + '。可以换个链接再试，或把正文另存为 TXT 后导入。');
  }

  function setUrlStatus(msg, isErr) {
    var el = $('#url-status');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('err', !!isErr);
  }

  function importFromUrl(url) {
    return fetchArticle(url).then(function (art) {
      var meta = {
        id: uid('w'), type: 'web', title: art.title, author: art.author || '', sourceUrl: url,
        createdAt: Date.now(), lastReadAt: 0,
        chapterCount: art.chapters.length, chars: art.chars,
        progress: null, bookmarks: []
      };
      return dbPut('meta', meta).then(function () {
        return dbPut('content', { id: meta.id, chapters: art.chapters });
      }).then(function () { return meta; });
    });
  }

  /* ==================== 阅读引擎 ==================== */

  function computeCharIndex() {
    var total = 0;
    S.charsBefore = [];
    S.chapters.forEach(function (c, i) {
      S.charsBefore[i] = total;
      total += (c.text || '').length;
    });
    S.totalChars = Math.max(1, total);
  }

  function buildChapterDOM(chapter, idx) {
    var frag = document.createDocumentFragment();
    var h = document.createElement('h2');
    h.className = 'ch-title';
    h.textContent = chapter.title || ('第 ' + (idx + 1) + ' 章');
    frag.appendChild(h);

    var paras = String(chapter.text || '').split(/\n+/);
    for (var i = 0; i < paras.length; i++) {
      var t = paras[i].trim();
      if (!t) continue;
      var p = document.createElement('p');
      p.textContent = Core.tidyCjkSpaces ? Core.tidyCjkSpaces(t) : t;
      frag.appendChild(p);
    }
    if (idx < S.chapters.length - 1) {
      var end = document.createElement('div');
      end.className = 'chapter-end';
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = '下一章 ›';
      b.addEventListener('click', function (e) { e.stopPropagation(); gotoChapter(idx + 1, 0); });
      end.appendChild(b);
      frag.appendChild(end);
    }
    return frag;
  }

  function currentRatio() {
    if (settings.pageMode === 'scroll') {
      var c = $('#reader-content');
      var max = c.scrollHeight - c.clientHeight;
      return max > 0 ? clamp(c.scrollTop / max, 0, 1) : 0;
    }
    return S.pages > 1 ? clamp(S.page / (S.pages - 1), 0, 1) : 0;
  }

  function currentPercent() {
    if (!S.chapters.length) return 0;
    var ch = S.chapters[S.chapterIndex] || { text: '' };
    var len = Math.max(1, (ch.text || '').length);
    var before = S.charsBefore[S.chapterIndex] || 0;
    return clamp((before + currentRatio() * len) / S.totalChars, 0, 1);
  }

  function updateProgressUI() {
    if (!S.ready || !S.book) return;
    var pct = currentPercent();
    var slider = $('#page-slider');
    var label = $('#progress-text');
    if (!slider || !label) return;
    if (settings.pageMode === 'scroll') {
      var r = currentRatio();
      slider.max = 1000;
      slider.value = Math.round(r * 1000);
      label.textContent = '第 ' + (S.chapterIndex + 1) + '/' + S.chapters.length + ' 章 · 本章 ' +
        Math.round(r * 100) + '% · 全书 ' + (pct * 100).toFixed(1) + '%';
    } else {
      slider.max = Math.max(0, S.pages - 1);
      slider.value = S.page;
      label.textContent = '第 ' + (S.page + 1) + '/' + S.pages + ' 页 · 全书 ' + (pct * 100).toFixed(1) + '%';
    }
  }

  // 根据容器尺寸重排当前章节：ratio 为本章内的相对位置(0~1)
  function layoutFrom(ratio) {
    var vp = $('#viewport'), content = $('#reader-content');
    var cs = getComputedStyle(vp);
    S.pageW = Math.max(140, Math.round(vp.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)));
    S.gap = Math.max(26, Math.round(S.pageW * 0.11));
    var rootStyle = document.documentElement.style;
    rootStyle.setProperty('--pw', S.pageW + 'px');
    rootStyle.setProperty('--gap', S.gap + 'px');

    if (settings.pageMode === 'scroll') {
      S.pages = 1; S.page = 0;
      var maxScroll = content.scrollHeight - content.clientHeight;
      content.scrollTop = Math.max(0, ratio) * Math.max(0, maxScroll);
      S.chapterRatio = ratio;
    } else {
      content.style.transition = 'none';
      content.style.transform = 'translate3d(0,0,0)';
      var sw = content.scrollWidth;
      S.pages = Math.max(1, Math.round((sw + S.gap) / (S.pageW + S.gap)));
      S.page = clamp(Math.round(ratio * (S.pages - 1)), 0, S.pages - 1);
      content.style.transform = 'translate3d(' + (-S.page * (S.pageW + S.gap)) + 'px,0,0)';
      S.chapterRatio = S.pages > 1 ? S.page / (S.pages - 1) : 0;
    }
    updateProgressUI();
  }

  function renderChapter(idx, ratio) {
    S.chapterIndex = clamp(idx, 0, S.chapters.length - 1);
    S.chapterRatio = clamp(ratio || 0, 0, 1);
    var content = $('#reader-content');
    content.style.transition = 'none';
    content.style.transform = 'translate3d(0,0,0)';
    content.scrollTop = 0;
    content.replaceChildren(buildChapterDOM(S.chapters[S.chapterIndex], S.chapterIndex));
    return doubleFrame().then(function () {
      layoutFrom(S.chapterRatio);
      saveProgressDebounced();
      updateProgressUI();
    });
  }

  function gotoChapter(idx, ratio) {
    if (idx < 0 || idx >= S.chapters.length) return Promise.resolve();
    S.turning = true;
    return renderChapter(idx, ratio || 0).then(function () {
      S.turning = false;
    });
  }

  function setPage(p, animate) {
    var content = $('#reader-content');
    var mode = settings.pageMode;
    p = clamp(p, 0, S.pages - 1);
    S.page = p;
    var x = -p * (S.pageW + S.gap);
    var transform = 'translate3d(' + x + 'px,0,0)';

    if (!animate || mode === 'none') {
      content.style.transition = 'none';
      content.style.transform = transform;
    } else if (mode === 'fade') {
      var vp = $('#viewport');
      S.turning = true;
      vp.style.transition = 'opacity .09s linear';
      vp.style.opacity = '0';
      setTimeout(function () {
        content.style.transition = 'none';
        content.style.transform = transform;
        vp.style.opacity = '1';
        setTimeout(function () { S.turning = false; vp.style.transition = ''; }, 130);
      }, 95);
    } else {
      S.turning = true;
      content.style.transition = 'transform .27s cubic-bezier(.22,.75,.3,1)';
      content.style.transform = transform;
      setTimeout(function () { S.turning = false; }, 280);
    }
    updateProgressUI();
    saveProgressDebounced();
  }

  function turn(dir) {
    if (!S.ready) return;
    if (settings.pageMode === 'scroll') {
      var c = $('#reader-content');
      c.scrollBy({ top: dir * c.clientHeight * 0.85, behavior: 'smooth' });
      return;
    }
    if (S.turning) return;
    var target = S.page + dir;
    if (target < 0) {
      if (S.chapterIndex > 0) { S.turning = true; gotoChapter(S.chapterIndex - 1, 1); }
      return;
    }
    if (target > S.pages - 1) {
      if (S.chapterIndex < S.chapters.length - 1) { S.turning = true; gotoChapter(S.chapterIndex + 1, 0); }
      else if (dir > 0) toast('已经是最后一章了');
      return;
    }
    setPage(target, true);
  }

  // 改字号/行距/字体/翻页模式后，保持章节内相对位置重排
  function relayoutKeepRatio() {
    if (!S.ready || !S.book) return;
    var ratio = currentRatio();
    doubleFrame().then(function () { layoutFrom(ratio); updateProgressUI(); saveProgressDebounced(); });
  }

  /* ---------- 进度持久化 ---------- */

  var saveTimer = null;
  function saveProgressDebounced() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveProgress, 450);
  }

  function saveProgress() {
    if (!S.book || !S.chapters.length) return;
    var ratio = currentRatio();
    S.book.progress = {
      chapterIndex: S.chapterIndex, ratio: ratio,
      percent: currentPercent(), updatedAt: Date.now()
    };
    S.book.lastReadAt = Date.now();
    dbPut('meta', S.book).catch(function () { /* ignore */ });
    syncStar();
  }

  function syncStar() {
    var star = $('#btn-bookmark-add');
    if (!star || !S.book) return;
    var r = currentRatio();
    var bms = S.book.bookmarks || [];
    var hit = bms.some(function (b) { return b.chapterIndex === S.chapterIndex && Math.abs(b.ratio - r) < 0.02; });
    star.textContent = hit ? '★' : '☆';
    star.classList.toggle('on', hit);
  }

  /* ---------- 打开 / 关闭书 ---------- */

  function openBook(id) {
    return Promise.all([dbGet('meta', id), dbGet('content', id)]).then(function (res) {
      var meta = res[0], content = res[1];
      if (!meta || !content || !content.chapters || !content.chapters.length) {
        toast('这本书的数据不完整，请重新导入');
        return;
      }
      S.book = meta;
      S.chapters = content.chapters;
      computeCharIndex();
      var p = meta.progress || { chapterIndex: 0, ratio: 0 };
      S.chapterIndex = clamp(p.chapterIndex | 0, 0, S.chapters.length - 1);
      S.turning = false;

      $('#reader-title').textContent = meta.title || '';
      $('#shelf').classList.add('hidden');
      $('#reader').classList.remove('hidden');
      $('#reader').setAttribute('aria-hidden', 'false');
      setBars(false);

      S.ready = false;
      return renderChapter(S.chapterIndex, p.ratio || 0).then(function () {
        S.ready = true;
        updateProgressUI();
        syncStar();
        saveProgressDebounced();
        if (settings.keepAwake) acquireWakeLock();
      });
    }).catch(function (err) {
      toast('打开失败：' + (err && err.message ? err.message : err));
    });
  }

  function closeReader() {
    if (!S.book) return;
    clearTimeout(saveTimer);
    saveProgress();
    releaseWakeLock();
    S.ready = false;
    S.book = null;
    S.chapters = [];
    $('#reader').classList.add('hidden');
    $('#reader').setAttribute('aria-hidden', 'true');
    $('#reader-content').replaceChildren();
    closeSheets();
    $('#shelf').classList.remove('hidden');
    refreshShelf();
  }

  function setBars(open) {
    S.barsOpen = !!open;
    $('#reader').classList.toggle('bars-open', S.barsOpen);
  }

  /* ==================== 屏幕常亮 ==================== */

  function acquireWakeLock() {
    if (!('wakeLock' in navigator)) { toast('当前浏览器不支持屏幕常亮'); return Promise.resolve(false); }
    if (S.wakeLock) return Promise.resolve(true);
    return navigator.wakeLock.request('screen').then(function (lock) {
      S.wakeLock = lock;
      lock.addEventListener('release', function () { S.wakeLock = null; });
      return true;
    }).catch(function () {
      S.wakeLock = null;
      return false;
    });
  }

  function releaseWakeLock() {
    if (S.wakeLock) {
      try { S.wakeLock.release(); } catch (e) { /* ignore */ }
      S.wakeLock = null;
    }
  }

  /* ==================== 书签 ==================== */

  function addBookmark() {
    if (!S.book || !S.ready) return;
    var ch = S.chapters[S.chapterIndex] || { text: '', title: '' };
    var r = currentRatio();
    var off = Math.floor(r * (ch.text || '').length);
    var excerpt = (ch.text || '').slice(off, off + 56).replace(/\s+/g, ' ').trim() || ch.title || '';
    S.book.bookmarks = S.book.bookmarks || [];
    var dup = S.book.bookmarks.some(function (b) {
      return b.chapterIndex === S.chapterIndex && Math.abs(b.ratio - r) < 0.02;
    });
    if (dup) { toast('这个位置已经有书签了'); return; }
    S.book.bookmarks.unshift({
      id: uid('m'), chapterIndex: S.chapterIndex, ratio: r,
      chapterTitle: ch.title || '', excerpt: excerpt, createdAt: Date.now()
    });
    dbPut('meta', S.book).catch(function () { /* ignore */ });
    syncStar();
    toast('已添加书签');
  }

  function fmtTime(ts) {
    var d = new Date(ts);
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function openMarks() {
    if (!S.book) return;
    closeSheets();
    var list = $('#marks-list');
    list.replaceChildren();
    var bms = S.book.bookmarks || [];
    $('#marks-count').textContent = bms.length ? ('共 ' + bms.length + ' 个') : '';
    if (!bms.length) {
      var tip = document.createElement('div');
      tip.className = 'empty-tip';
      tip.textContent = '还没有书签。\n阅读时点右上角的 ☆ 就能把当前位置记下来。';
      tip.style.whiteSpace = 'pre-line';
      list.appendChild(tip);
    }
    bms.forEach(function (b) {
      var row = document.createElement('div');
      row.className = 'mark';
      var main = document.createElement('button');
      main.type = 'button';
      main.className = 'mark-main';
      var t = document.createElement('div');
      t.className = 'mark-t';
      t.textContent = (b.chapterTitle || ('第 ' + (b.chapterIndex + 1) + ' 章')) + ' · ' + Math.round((b.ratio || 0) * 100) + '% · ' + fmtTime(b.createdAt);
      var x = document.createElement('div');
      x.className = 'mark-x';
      x.textContent = b.excerpt || '（无摘要）';
      main.append(t, x);
      main.addEventListener('click', function () {
        closeSheets();
        if (!S.ready) return;
        gotoChapter(b.chapterIndex, b.ratio || 0);
      });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'mark-del';
      del.textContent = '删除';
      del.addEventListener('click', function () {
        S.book.bookmarks = (S.book.bookmarks || []).filter(function (m) { return m.id !== b.id; });
        dbPut('meta', S.book).catch(function () { /* ignore */ });
        syncStar();
        openMarks();
      });
      row.append(main, del);
      list.appendChild(row);
    });
    $('#marks-sheet').classList.remove('hidden');
  }

  /* ==================== 目录 ==================== */

  function openToc() {
    if (!S.book) return;
    closeSheets();
    var list = $('#toc-list');
    list.replaceChildren();
    $('#toc-count').textContent = '共 ' + S.chapters.length + ' 章';
    var frag = document.createDocumentFragment();
    S.chapters.forEach(function (c, i) {
      var li = document.createElement('li');
      if (i === S.chapterIndex) li.className = 'cur';
      var idx = document.createElement('span');
      idx.className = 'idx';
      idx.textContent = String(i + 1);
      var tt = document.createElement('span');
      tt.className = 'tt';
      tt.textContent = c.title || ('第 ' + (i + 1) + ' 章');
      li.append(idx, tt);
      li.addEventListener('click', function () {
        closeSheets();
        if (!S.ready) return;
        gotoChapter(i, 0);
      });
      frag.appendChild(li);
    });
    list.appendChild(frag);
    $('#toc-sheet').classList.remove('hidden');
    var cur = list.querySelector('.cur');
    if (cur) setTimeout(function () { cur.scrollIntoView({ block: 'center' }); }, 40);
  }

  /* ==================== 面板 / 对话框 ==================== */

  function closeSheets() {
    var root = $('#sheet-root');
    if (root) root.replaceChildren();
    ['#settings-sheet', '#toc-sheet', '#marks-sheet', '#url-sheet'].forEach(function (s) {
      var el = $(s);
      if (el) el.classList.add('hidden');
    });
  }

  function openActionSheet(opts) {
    closeSheets();
    var wrap = document.createElement('div');
    wrap.className = 'sheet-wrap';
    var sheet = document.createElement('div');
    sheet.className = 'sheet';
    var grip = document.createElement('div');
    grip.className = 'sheet-grip';
    sheet.appendChild(grip);

    if (opts.title) {
      var t = document.createElement('div');
      t.className = 'act-title';
      t.textContent = opts.title;
      sheet.appendChild(t);
    }
    (opts.items || []).forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'act' + (it.danger ? ' danger' : '');
      b.textContent = it.label;
      b.addEventListener('click', function () {
        closeSheets();
        try {
          var ret = it.onClick && it.onClick();
          if (ret && ret.catch) ret.catch(function (e) { toast(e.message || String(e)); });
        } catch (e) { toast(e.message || String(e)); }
      });
      sheet.appendChild(b);
    });
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'act cancel';
    cancel.textContent = '取消';
    cancel.addEventListener('click', closeSheets);
    sheet.appendChild(cancel);

    wrap.appendChild(sheet);
    wrap.addEventListener('click', function (e) { if (e.target === wrap) closeSheets(); });
    $('#sheet-root').appendChild(wrap);
  }

  function askInput(opts) {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'sheet-wrap';
      var sheet = document.createElement('div');
      sheet.className = 'sheet';
      var grip = document.createElement('div'); grip.className = 'sheet-grip';
      var title = document.createElement('div'); title.className = 'dlg-title'; title.textContent = opts.title || '';
      var input = document.createElement('input');
      input.className = 'dlg-input'; input.type = 'text'; input.value = opts.value || '';
      input.placeholder = opts.placeholder || ''; input.maxLength = 80;
      input.setAttribute('autocomplete', 'off');
      var actions = document.createElement('div'); actions.className = 'dlg-actions';
      var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn-g'; cancel.textContent = '取消';
      var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'btn-p'; ok.textContent = opts.confirmText || '确定';
      actions.append(cancel, ok);
      sheet.append(grip, title, input, actions);
      wrap.appendChild(sheet);

      var done = false;
      function finish(v) {
        if (done) return;
        done = true;
        wrap.remove();
        resolve(v);
      }
      cancel.addEventListener('click', function () { finish(null); });
      ok.addEventListener('click', function () { finish(input.value); });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); finish(input.value); } });
      wrap.addEventListener('click', function (e) { if (e.target === wrap) finish(null); });
      $('#sheet-root').appendChild(wrap);
      setTimeout(function () { try { input.focus(); input.select(); } catch (e) { /* ignore */ } }, 200);
    });
  }

  function askConfirm(opts) {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'sheet-wrap';
      var sheet = document.createElement('div');
      sheet.className = 'sheet';
      var grip = document.createElement('div'); grip.className = 'sheet-grip';
      var title = document.createElement('div'); title.className = 'dlg-title'; title.textContent = opts.title || '';
      var msg = document.createElement('div'); msg.className = 'dlg-msg'; msg.textContent = opts.message || '';
      var actions = document.createElement('div'); actions.className = 'dlg-actions';
      var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn-g'; cancel.textContent = '取消';
      var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'btn-p' + (opts.danger ? ' danger' : ''); ok.textContent = opts.confirmText || '确定';
      actions.append(cancel, ok);
      sheet.append(grip, title, msg, actions);
      wrap.appendChild(sheet);

      var done = false;
      function finish(v) { if (done) return; done = true; wrap.remove(); resolve(v); }
      cancel.addEventListener('click', function () { finish(false); });
      ok.addEventListener('click', function () { finish(true); });
      wrap.addEventListener('click', function (e) { if (e.target === wrap) finish(false); });
      $('#sheet-root').appendChild(wrap);
    });
  }

  /* ==================== 设置面板交互 ==================== */

  function openSettings() {
    closeSheets();
    $('#settings-sheet').classList.remove('hidden');
  }

  function changeFontSize(delta) {
    var v = clamp(settings.fontSize + delta, 14, 34);
    if (v === settings.fontSize) return;
    settings.fontSize = v;
    saveSettings();
    relayoutKeepRatio();
  }

  function setPageMode(mode) {
    if (mode === settings.pageMode) return;
    var ratio = (S.ready && S.book) ? currentRatio() : 0;
    var old = settings.pageMode;
    settings.pageMode = mode;
    saveSettings();
    if (!S.ready || !S.book) return;

    var content = $('#reader-content');
    content.style.transition = 'none';
    if (old === 'scroll') content.scrollTop = 0;
    content.style.transform = 'translate3d(0,0,0)';
    S.pages = 1; S.page = 0;
    updateProgressUI();
    doubleFrame().then(function () {
      layoutFrom(ratio);
      updateProgressUI();
      saveProgressDebounced();
    });
  }

  function resetSettings() {
    var ratio = (S.ready && S.book) ? currentRatio() : 0;
    var hadWake = !!settings.keepAwake;
    settings = Object.assign({}, DEFAULTS);
    saveSettings();
    if (hadWake && S.wakeLock) releaseWakeLock();
    if (S.ready && S.book) {
      var content = $('#reader-content');
      content.style.transition = 'none';
      content.scrollTop = 0;
      content.style.transform = 'translate3d(0,0,0)';
      S.pages = 1; S.page = 0;
      doubleFrame().then(function () {
        layoutFrom(ratio);
        updateProgressUI();
        saveProgressDebounced();
      });
    }
    toast('已恢复默认设置');
  }

  /* ==================== 事件绑定 ==================== */

  function bindEvents() {
    // ---- 书架 ----
    var fileInput = $('#file-input');
    function pickTxt() { fileInput.click(); }
    $('#btn-add-txt').addEventListener('click', pickTxt);
    $('#btn-add-txt-empty').addEventListener('click', pickTxt);
    fileInput.addEventListener('change', function (e) {
      var files = Array.prototype.slice.call(e.target.files || []);
      e.target.value = '';
      handleTxtFiles(files);
    });

    function openUrlSheet() {
      closeSheets();
      $('#url-input').value = '';
      setUrlStatus('');
      $('#url-sheet').classList.remove('hidden');
      var btn = $('#url-go'); btn.disabled = false;
      setTimeout(function () { try { $('#url-input').focus(); } catch (e) { /* ignore */ } }, 260);
    }
    $('#btn-add-url').addEventListener('click', openUrlSheet);
    $('#btn-add-url-empty').addEventListener('click', openUrlSheet);

    $('#url-go').addEventListener('click', function () {
      var raw = $('#url-input').value.trim();
      if (!raw) { setUrlStatus('请先粘贴一个网页链接', true); return; }
      var url;
      try { url = Core.normalizeUrl(raw); } catch (err) { setUrlStatus(err.message || '链接格式不正确', true); return; }
      var btn = $('#url-go');
      btn.disabled = true;
      importFromUrl(url).then(function (meta) {
        setUrlStatus('抓取成功，正在打开…');
        closeSheets();
        return refreshShelf().then(function () { return openBook(meta.id); });
      }).catch(function (err) {
        setUrlStatus(err.message || '抓取失败', true);
      }).then(function () { btn.disabled = false; });
    });
    $('#url-input').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); $('#url-go').click(); }
    });

    // ---- 静态面板：点遮罩关闭 ----
    ['#settings-sheet', '#toc-sheet', '#marks-sheet', '#url-sheet'].forEach(function (sel) {
      var el = $(sel);
      el.addEventListener('click', function (e) { if (e.target === el) closeSheets(); });
      $$('[data-close]', el).forEach(function (b) { b.addEventListener('click', closeSheets); });
    });

    // ---- 阅读器顶栏 / 底栏 ----
    $('#btn-back').addEventListener('click', closeReader);
    $('#btn-bookmark-add').addEventListener('click', addBookmark);
    $('#btn-prev-ch').addEventListener('click', function () { gotoChapter(S.chapterIndex - 1, 0); });
    $('#btn-next-ch').addEventListener('click', function () { gotoChapter(S.chapterIndex + 1, 0); });
    $('#btn-toc').addEventListener('click', openToc);
    $('#btn-marks').addEventListener('click', openMarks);
    $('#btn-settings').addEventListener('click', openSettings);

    $('#page-slider').addEventListener('input', function (e) {
      if (!S.ready || !S.book) return;
      var v = Number(e.target.value);
      if (settings.pageMode === 'scroll') {
        var c = $('#reader-content');
        var max = c.scrollHeight - c.clientHeight;
        c.scrollTop = (v / 1000) * Math.max(0, max);
        updateProgressUI();
        saveProgressDebounced();
      } else {
        setPage(v, false);
      }
    });

    // ---- 内容滚动监听（滚动模式） ----
    var scrollTick = false;
    $('#reader-content').addEventListener('scroll', function () {
      if (!S.ready || settings.pageMode !== 'scroll') return;
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(function () {
        scrollTick = false;
        updateProgressUI();
        saveProgressDebounced();
      });
    }, { passive: true });

    // ---- 点按 / 滑动翻页 ----
    var lastSwipeAt = 0;
    var lastTouchEndAt = 0;

    $('#viewport').addEventListener('click', function (e) {
      if (!S.ready || S.turning) return;
      if (e.target.closest && e.target.closest('button, a, input')) return;
      if (Date.now() - lastSwipeAt < 400) return;
      if (settings.pageMode === 'scroll') {
        setBars(!S.barsOpen);
        return;
      }
      var rect = $('#viewport').getBoundingClientRect();
      var x = (e.clientX - rect.left) / rect.width;
      if (x < 0.30) turn(-1);
      else if (x > 0.70) turn(1);
      else setBars(!S.barsOpen);
    });

    var tStart = null;
    var vpEl = $('#viewport');
    vpEl.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1) { tStart = null; return; }
      var t = e.touches[0];
      tStart = { x: t.clientX, y: t.clientY, time: Date.now() };
    }, { passive: true });

    vpEl.addEventListener('touchmove', function (e) {
      if (tStart && settings.pageMode !== 'scroll' && e.touches.length === 1) {
        var t = e.touches[0];
        var dx = t.clientX - tStart.x, dy = t.clientY - tStart.y;
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4 && e.cancelable) e.preventDefault();
      }
    }, { passive: false });

    vpEl.addEventListener('touchend', function (e) {
      if (!tStart) return;
      var t = e.changedTouches[0];
      var dx = t.clientX - tStart.x, dy = t.clientY - tStart.y;
      var dt = Date.now() - tStart.time;
      tStart = null;
      lastTouchEndAt = Date.now();
      if (!S.ready || settings.pageMode === 'scroll') return;
      if (dt < 650 && Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        lastSwipeAt = Date.now();
        turn(dx < 0 ? 1 : -1);
      }
    }, { passive: true });

    vpEl.addEventListener('touchcancel', function () { tStart = null; }, { passive: true });

    // ---- 设置面板 ----
    $('#fs-dec').addEventListener('click', function () { changeFontSize(-1); });
    $('#fs-inc').addEventListener('click', function () { changeFontSize(1); });
    $('#lh-range').addEventListener('input', function (e) {
      settings.lineHeight = Math.round(parseFloat(e.target.value) * 10) / 10;
      saveSettings();
      relayoutKeepRatio();
    });
    $('#font-seg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-v]');
      if (!b || b.dataset.v === settings.font) return;
      settings.font = b.dataset.v;
      saveSettings();
      if (S.book && S.ready) relayoutKeepRatio();
    });
    $('#theme-row').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-v]');
      if (!b) return;
      settings.theme = b.dataset.v;
      saveSettings();
    });
    $('#mode-seg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-v]');
      if (!b) return;
      setPageMode(b.dataset.v);
    });
    $('#wake-toggle').addEventListener('change', function (e) {
      var on = !!e.target.checked;
      if (on) {
        acquireWakeLock().then(function (ok) {
          if (!ok) {
            settings.keepAwake = false;
            saveSettings();
            toast('此设备或浏览器不支持屏幕常亮');
          } else {
            settings.keepAwake = true;
            saveSettings();
            toast('阅读时屏幕将保持常亮');
          }
        });
      } else {
        settings.keepAwake = false;
        releaseWakeLock();
        saveSettings();
      }
    });
    $('#btn-reset-settings').addEventListener('click', resetSettings);

    // ---- 键盘（桌面调试用） ----
    document.addEventListener('keydown', function (e) {
      if ($('#sheet-root').children.length || $$('.sheet-wrap:not(.hidden)').length) {
        if (e.key === 'Escape') closeSheets();
        return;
      }
      if ($('#reader').classList.contains('hidden') || !S.ready) return;
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); turn(1); }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); turn(-1); }
      else if (e.key === 'Escape') closeReader();
    });

    // ---- 尺寸变化 / 旋转屏幕 ----
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (S.ready && S.book) relayoutKeepRatio();
      }, 160);
    });
    window.addEventListener('orientationchange', function () {
      setTimeout(function () { if (S.ready && S.book) relayoutKeepRatio(); }, 320);
    });

    // ---- 回到前台重新申请常亮 ----
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && settings.keepAwake && S.book) acquireWakeLock();
    });

    // ---- 离开前保存 ----
    window.addEventListener('pagehide', function () { if (S.book) saveProgress(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && S.book) saveProgress();
    });

    // ---- 禁止双指缩放 / 手势缩放（双击缩放交给 CSS touch-action: manipulation，避免误伤连续点击按钮） ----
    document.addEventListener('gesturestart', function (e) { e.preventDefault(); });
    document.addEventListener('dblclick', function (e) { e.preventDefault(); }, { passive: false });
  }

  /* ==================== 启动 ==================== */

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
    navigator.serviceWorker.register('./sw.js').catch(function () { /* ignore */ });
  }

  function boot() {
    applySettings();
    bindEvents();
    openDB().then(function (d) {
      db = d;
      return refreshShelf();
    }).catch(function (err) {
      toast('本地存储不可用：请关闭无痕浏览模式后重试');
    }).then(function () {
      registerSW();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // 调试入口（控制台可用）
  window.__moyue = { S: S, settings: settings, extractArticle: extractArticle, parseReaderText: parseReaderText };
})();
