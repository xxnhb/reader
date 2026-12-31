/* 墨阅 · 一体化服务：静态站点托管 + 同源网页抓取通道 /api/fetch
 * 仅使用 Node 内置模块，无第三方依赖。
 * 启动：PORT=3000 node server.js
 */
'use strict';

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');
var dns = require('dns').promises;
var zlib = require('zlib');

var ROOT = __dirname;
var PORT = Number(process.env.PORT || 3000);
var HOST = '0.0.0.0';
var MAX_BYTES = 5 * 1024 * 1024;
var FETCH_TIMEOUT = 13000;
var MAX_REDIRECTS = 5;
var UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

var MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

/* ---------------- SSRF 防护 ---------------- */

function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip.indexOf(':') >= 0) {
    var v6 = ip.toLowerCase();
    if (v6 === '::1' || v6 === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(v6)) return true;      // fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(v6)) return true;       // fe80::/10
    var mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  var p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(isNaN)) return true;
  var a = p[0], b = p[1];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function assertPublicHost(hostname) {
  var host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return Promise.reject(new Error('主机名为空'));
  if (host === 'localhost' || /\.(local|internal|localhost|lan)$/.test(host)) {
    return Promise.reject(new Error('不允许访问内网地址'));
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.indexOf(':') >= 0) {
    return isPrivateIp(host) ? Promise.reject(new Error('不允许访问内网地址')) : Promise.resolve();
  }
  return dns.lookup(host, { all: true }).then(function (addrs) {
    for (var i = 0; i < addrs.length; i++) {
      if (isPrivateIp(addrs[i].address)) throw new Error('不允许访问内网地址');
    }
  }).catch(function (err) {
    if (err && /不允许/.test(err.message)) throw err;
    throw new Error('域名解析失败');
  });
}

/* ---------------- 抓取 ---------------- */

function requestOnce(urlObj, timeout) {
  return new Promise(function (resolve, reject) {
    var lib = urlObj.protocol === 'https:' ? https : http;
    var req = lib.request({
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        'Accept-Encoding': 'gzip, deflate, br'
      },
      timeout: timeout
    }, function (res) {
      var chunks = [];
      var size = 0;
      res.on('data', function (c) {
        size += c.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error('页面过大'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', function () {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on('error', reject);
    });
    req.on('timeout', function () { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    req.end();
  });
}

function decompress(res) {
  var enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
  var buf = res.body;
  try {
    if (enc === 'gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') {
      try { return zlib.inflateSync(buf); } catch (e) { return zlib.inflateRawSync(buf); }
    }
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
  } catch (e) { /* 解压失败则原样返回 */ }
  return buf;
}

async function fetchPage(target, depth) {
  var u;
  try { u = new URL(target); } catch (e) { throw new Error('链接格式不正确'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http / https 链接');
  await assertPublicHost(u.hostname);
  var res = await requestOnce(u, FETCH_TIMEOUT);

  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    if (depth >= MAX_REDIRECTS) throw new Error('重定向次数过多');
    var next = new URL(res.headers.location, u).href;
    return fetchPage(next, depth + 1);
  }
  if (res.status < 200 || res.status >= 300) throw new Error('目标站点返回 HTTP ' + res.status);
  return { body: decompress(res), contentType: String(res.headers['content-type'] || 'text/html'), finalUrl: u.href };
}

/* ---------------- HTTP 服务 ---------------- */

function sendJson(res, status, obj) {
  var data = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

function readJsonBody(req, limit) {
  return new Promise(function (resolve, reject) {
    var chunks = [], size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      var raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function handleFetch(req, res, target) {
  target = String(target || '').trim();
  if (!target) { sendJson(res, 400, { error: '缺少 url 参数' }); return; }
  fetchPage(target, 0).then(function (r) {
    res.writeHead(200, {
      'Content-Type': r.contentType,
      'Content-Length': r.body.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(r.body);
  }).catch(function (err) {
    sendJson(res, 502, { error: (err && err.message) || '抓取失败' });
  });
}

function serveStatic(req, res, pathname) {
  var rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  var file = path.normalize(path.join(ROOT, rel));
  if (file.indexOf(ROOT) !== 0 || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  var ext = path.extname(file).toLowerCase();
  var stat = fs.statSync(file);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
  });
  fs.createReadStream(file).pipe(res);
}

var server = http.createServer(function (req, res) {
  var qIndex = req.url.indexOf('?');
  var pathname = qIndex >= 0 ? req.url.slice(0, qIndex) : req.url;
  var query = new URLSearchParams(qIndex >= 0 ? req.url.slice(qIndex + 1) : '');

  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === 'GET' && pathname === '/api/fetch') {
    handleFetch(req, res, query.get('url'));
    return;
  }
  // POST 通道：URL 走请求体，避免被网关 WAF 的 URL 参数规则拦截
  if (req.method === 'POST' && pathname === '/api/fetch') {
    readJsonBody(req, 8192).then(function (body) {
      handleFetch(req, res, body && body.url);
    }).catch(function (err) {
      sendJson(res, 400, { error: (err && err.message) || '请求格式不正确' });
    });
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, pathname);
    return;
  }
  res.writeHead(405); res.end();
});

server.listen(PORT, HOST, function () {
  console.log('moyue server listening on http://' + HOST + ':' + PORT);
});
