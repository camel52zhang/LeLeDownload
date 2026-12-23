// 回归测试：Dropbox 公开分享解析 —— 直接加载 extension/background.js 真实源码。
//
// 2026-12 实测链路：
//   dl=0 → 200 text/html 分享页（直接下载只能得到 HTML）
//   dl=1 → 302 → dl.dropboxusercontent.com/cd/0/inline/... → 302 → uc*.dl.dropboxusercontent.com/.../file?dl=1
//        → 200/206，Content-Disposition 带真实文件名（含空格原名），Content-Range 带总大小
// 因此解析 = 把 dl 改写为 1 + 1 字节 Range GET 探测元信息（HEAD 会走 /cd/0/get/... 链路且
// 可能 chunked+gzip 无 Content-Length，不可靠）；直链返回改写后的 dl=1 地址。
//
// 对 background.js 的 Dropbox 函数做「原样抽取 + new Function 执行」，保证真实源码改动被抓到。
//
// 运行： node --test extension/test-dropbox.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const BG = fs.readFileSync(new URL('./background.js', import.meta.url), 'utf8');

const FN_NAMES = [
  'detectNetdiskPlatform',
  'buildDropboxDirectUrl',
  'parseDropboxFilename',
  'dropboxNameFromUrl',
  'parseDropboxSize',
  'normalizeRelayBase',
  'getRelayBase',
  'wrapRelayUrl',
  'probeDropboxMeta',
  'resolveDropbox',
  'isDropboxDownloadUrl',
  'dropboxSharePageFromUrl',
  'findDropboxSharePage',
  'resolveDropboxDownloadName',
  'handleDropboxCapture',
  'bytesToSize',
];

// ------------------ 工具：从源码切出 function NAME(...) {...} ------------------
function extractFunction(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('background.js 中找不到函数：' + name);
  const pre = src.slice(Math.max(0, i - 8), i);
  const isAsync = /(^|\s)async\s+$/.test(pre);
  const start = isAsync ? i - 'async '.length : i;
  let depth = 0, seen = false;
  let k = src.indexOf('{', i);
  const q = { str: null, tpl: 0, line: false, block: false };
  // 上一个有效字符（用于区分正则字面量 / 除法：`)`、标识符、`]` 之后是除法，其余视为正则可起始）
  let prevSig = '(';
  const canStartRegex = (ch) => ch === '' || !/[A-Za-z0-9_$)\]]/.test(ch);
  for (; k < src.length; k++) {
    const c = src[k], p = src[k - 1];
    if (q.line) { if (c === '\n') q.line = false; continue; }
    if (q.block) { if (c === '/' && p === '*') q.block = false; continue; }
    if (q.str) { if (c === q.str && p !== '\\') { q.str = null; prevSig = 'x'; } continue; }
    if (q.tpl) { if (c === '`' && p !== '\\') { q.tpl = 0; prevSig = 'x'; } continue; }
    if (c === '/' && src[k + 1] === '/') { q.line = true; continue; }
    if (c === '/' && src[k + 1] === '*') { q.block = true; continue; }
    if (c === '/' && canStartRegex(prevSig)) {
      // 正则字面量：跳过整个 /.../flags，避免其中的引号/括号干扰字符串与花括号计数
      k++;
      let inClass = false;
      for (; k < src.length; k++) {
        const rc = src[k];
        if (rc === '\\') { k++; continue; }
        if (rc === '[') { inClass = true; continue; }
        if (rc === ']') { inClass = false; continue; }
        if (rc === '/' && !inClass) break;
      }
      prevSig = 'x';
      continue;
    }
    if (c === '"' || c === "'") { q.str = c; continue; }
    if (c === '`') { q.tpl = 1; continue; }
    if (c === '{') { depth++; seen = true; prevSig = '{'; }
    else if (c === '}') { depth--; prevSig = '}'; if (seen && depth === 0) return src.slice(start, k + 1); }
    else if (!/\s/.test(c)) prevSig = c;
  }
  throw new Error('花括号未闭合：' + name);
}

function loadRealImpl() {
  const parts = [];
  for (const c of ['DROPBOX_SHARE_PATH_RE', 'RELAY_BASE_KEY', 'LEGACY_DROPBOX_RELAY_KEY']) {
    const i = BG.indexOf('const ' + c + ' =');
    if (i < 0) throw new Error('background.js 中找不到常量：' + c);
    const e = BG.indexOf('\n', i);
    parts.push(BG.slice(i, e < 0 ? BG.length : e));
  }
  for (const n of FN_NAMES) parts.push(extractFunction(BG, n));
  // handleDropboxCapture 依赖的通用接管在测试里用可替换桩记录参数（item, filename, options）
  parts.push('async function handleGenericCapture(item, filename, options) {'
    + ' if (globalThis.__captureStub) return await globalThis.__captureStub(item, filename, options);'
    + ' return { ok: true }; }');
  parts.push('return {' + FN_NAMES.join(',') + '};');
  return new Function(parts.join('\n'))();
}
const IMPL = loadRealImpl();

// ------------------ fetch 替身 ------------------
function mkRes(status, headers = {}, body = null) {
  const map = Object.create(null);
  for (const [k, v] of Object.entries(headers)) map[k.toLowerCase()] = v;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => map[String(k).toLowerCase()] ?? null },
    body: body,
  };
}

let lastCalls = [];
function mockFetch(router) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    const o = opts || {};
    calls.push({ url: u, opts: o });
    const r = await router(u, o);
    if (!r) throw new Error('未预期的请求：' + u + ' ' + (o.method || 'GET'));
    return r;
  };
  lastCalls = calls;
  return calls;
}

const REAL_URL = 'https://www.dropbox.com/scl/fi/p8sq75jbx1xeuirp1002z/PLEATED-CUPS-CORSET.ai?rlkey=ep7jfyu63v7cdazi162ey52di&st=ltj0t6dv&dl=0';
const REAL_DIRECT = 'https://www.dropbox.com/scl/fi/p8sq75jbx1xeuirp1002z/PLEATED-CUPS-CORSET.ai?rlkey=ep7jfyu63v7cdazi162ey52di&st=ltj0t6dv&dl=1';
const REAL_CD = 'attachment; filename="PLEATED CUPS CORSET.ai"; filename*=UTF-8\'\'PLEATED%20CUPS%20CORSET.ai';
const REAL_SIZE = 44405379;

// ------------------ 平台识别 ------------------
test('Dropbox 分享链接识别为 dropbox', () => {
  assert.equal(IMPL.detectNetdiskPlatform(REAL_URL), 'dropbox');
  assert.equal(IMPL.detectNetdiskPlatform('https://dropbox.com/s/abc/file.zip'), 'dropbox');
  assert.equal(IMPL.detectNetdiskPlatform('https://www.dropbox.com/scl/fo/abc/folder?dl=0'), 'dropbox');
});

test('非 Dropbox 主机不得误判', () => {
  // 302 后的文件 CDN 不是可粘贴的分享链接
  assert.equal(IMPL.detectNetdiskPlatform('https://uc123.dl.dropboxusercontent.com/cd/0/file?dl=1'), null);
  // 相似域名不能命中
  assert.equal(IMPL.detectNetdiskPlatform('https://dropbox.com.evil.com/s/abc'), null);
  assert.equal(IMPL.detectNetdiskPlatform('https://notdropbox.com/s/abc'), null);
});

// ------------------ dl 改写 ------------------
test('buildDropboxDirectUrl 把 dl=0 改写为 dl=1 且保留 rlkey/st', () => {
  const u = new URL(IMPL.buildDropboxDirectUrl(REAL_URL));
  assert.equal(u.searchParams.get('dl'), '1');
  assert.equal(u.searchParams.get('rlkey'), 'ep7jfyu63v7cdazi162ey52di');
  assert.equal(u.searchParams.get('st'), 'ltj0t6dv');
  assert.equal(u.pathname, '/scl/fi/p8sq75jbx1xeuirp1002z/PLEATED-CUPS-CORSET.ai');
});

test('buildDropboxDirectUrl 缺失 dl 时追加 dl=1；dl=2 也改为 1', () => {
  const noDl = new URL(IMPL.buildDropboxDirectUrl('https://www.dropbox.com/s/abc/file.zip?rlkey=k1'));
  assert.equal(noDl.searchParams.get('dl'), '1');
  const d2 = new URL(IMPL.buildDropboxDirectUrl('https://www.dropbox.com/s/abc/file.zip?dl=2'));
  assert.equal(d2.searchParams.get('dl'), '1');
});

test('buildDropboxDirectUrl 拒绝非 Dropbox 地址与非分享路径', () => {
  assert.throws(() => IMPL.buildDropboxDirectUrl('https://pan.baidu.com/s/1abc'), /不是 Dropbox 链接/);
  assert.throws(() => IMPL.buildDropboxDirectUrl('https://www.dropbox.com/home'), /无法识别的 Dropbox 分享链接/);
  assert.throws(() => IMPL.buildDropboxDirectUrl('not a url'), /不是有效的 URL/);
});

// ------------------ 文件名 / 大小解析 ------------------
test('parseDropboxFilename 优先取 RFC5987 filename*，还原空格原名', () => {
  assert.equal(IMPL.parseDropboxFilename(REAL_CD), 'PLEATED CUPS CORSET.ai');
});

test('parseDropboxFilename 回退普通 filename，并过滤 unspecified 占位名', () => {
  assert.equal(IMPL.parseDropboxFilename('attachment; filename="a b.zip"'), 'a b.zip');
  assert.equal(IMPL.parseDropboxFilename('attachment; filename=unspecified'), '');
  assert.equal(IMPL.parseDropboxFilename(''), '');
  assert.equal(IMPL.parseDropboxFilename(null), '');
});

test('parseDropboxFilename 非法百分号编码时回退普通 filename', () => {
  const cd = 'attachment; filename="fallback.zip"; filename*=UTF-8\'\'%E0%A4%A';
  assert.equal(IMPL.parseDropboxFilename(cd), 'fallback.zip');
});

test('dropboxNameFromUrl 兜底：路径末段解码；文件夹分享补 .zip', () => {
  assert.equal(IMPL.dropboxNameFromUrl(REAL_URL), 'PLEATED-CUPS-CORSET.ai');
  assert.equal(
    IMPL.dropboxNameFromUrl('https://www.dropbox.com/scl/fi/x/%E6%8A%A5%E5%91%8A.pdf?rlkey=1&dl=0'),
    '报告.pdf'
  );
  assert.equal(
    IMPL.dropboxNameFromUrl('https://www.dropbox.com/scl/fo/abc/h789/MyFolder?dl=0'),
    'MyFolder.zip'
  );
  assert.equal(
    IMPL.dropboxNameFromUrl('https://www.dropbox.com/scl/fo/abc/h789/MyFolder.zip?dl=0'),
    'MyFolder.zip'
  );
});

test('parseDropboxSize 优先 Content-Range 总大小，其次 Content-Length', () => {
  assert.equal(IMPL.parseDropboxSize('bytes 0-0/44405379', '1'), REAL_SIZE);
  assert.equal(IMPL.parseDropboxSize('', '44405379'), REAL_SIZE);
  assert.equal(IMPL.parseDropboxSize('', ''), 0);
  assert.equal(IMPL.parseDropboxSize('bytes 0-0/*', 'x'), 0);
});

// ------------------ resolveDropbox 全链路 ------------------
test('resolveDropbox 用 1 字节 Range GET 探测：返回 dl=1 直链、真实名与单位化大小', async () => {
  let cancelled = false;
  const calls = mockFetch((u, o) => {
    assert.equal(o.method, 'GET');
    assert.equal(o.redirect, 'follow');
    assert.equal(o.headers.Range, 'bytes=0-0');
    return mkRes(
      206,
      {
        'content-range': 'bytes 0-0/' + REAL_SIZE,
        'content-length': '1',
        'content-disposition': REAL_CD,
        'content-type': 'application/binary',
      },
      { cancel: async () => { cancelled = true; } }
    );
  });
  const out = await IMPL.resolveDropbox(REAL_URL, '');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, REAL_DIRECT);
  assert.equal(cancelled, true, '探测必须取消 1 字节响应体，避免把文件拉下来');
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0].name, 'PLEATED CUPS CORSET.ai');
  assert.equal(out.files[0].size, '42.35 MB');
  assert.equal(out.files[0].url, REAL_DIRECT);
  assert.equal(out.files[0].headers.Referer, 'https://www.dropbox.com/');
});

test('resolveDropbox 响应体已为空（body=null）时不报错', async () => {
  mockFetch(() => mkRes(206, {
    'content-range': 'bytes 0-0/' + REAL_SIZE,
    'content-disposition': REAL_CD,
  }, null));
  const out = await IMPL.resolveDropbox(REAL_URL, '');
  assert.equal(out.files[0].name, 'PLEATED CUPS CORSET.ai');
  assert.equal(out.files[0].size, '42.35 MB');
});

test('resolveDropbox 无 Content-Disposition 时用路径名兜底', async () => {
  mockFetch(() => mkRes(200, { 'content-type': 'application/json' }));
  const out = await IMPL.resolveDropbox(REAL_URL, '');
  assert.equal(out.files[0].name, 'PLEATED-CUPS-CORSET.ai');
  assert.equal(out.files[0].size, '');
});

test('resolveDropbox 404/410 报分享不存在或已删除', async () => {
  mockFetch(() => mkRes(404, {}));
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /分享不存在或已被删除/);
  mockFetch(() => mkRes(410, {}));
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /分享不存在或已被删除/);
});

test('resolveDropbox 401/403 报无权访问或已失效', async () => {
  mockFetch(() => mkRes(403, {}));
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /无权访问或链接已失效/);
  mockFetch(() => mkRes(401, {}));
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /无权访问或链接已失效/);
});

test('resolveDropbox 200 但返回 HTML 页面时明确报错（避免下到 HTML）', async () => {
  mockFetch(() => mkRes(200, { 'content-type': 'text/html; charset=utf-8' }));
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /返回的是网页而不是文件/);
});

test('resolveDropbox 网络异常包装为人话错误', async () => {
  mockFetch(() => { throw new Error('Failed to fetch'); });
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /Dropbox 解析失败（探测下载地址时出错）/);
});

test('resolveDropbox 连接超时（AbortError）给出需开启代理的可操作提示', async () => {
  mockFetch(() => { const e = new Error('signal is aborted without reason'); e.name = 'AbortError'; throw e; });
  await assert.rejects(() => IMPL.resolveDropbox(REAL_URL, ''), /连接超时.*无法直连 Dropbox.*代理/);
});

// ------------------ 网页点下载接管（onCreated） ------------------
const CDN_URL = 'https://uc2c01f0a509403bdbffa04d2249.dl.dropboxusercontent.com/cd/0/get/DOX0/file?_download_id=22137213543080606119252743849015765';

function setChrome(v) {
  if (v === undefined) delete globalThis.chrome;
  else globalThis.chrome = v;
}
function captureStub() {
  const box = { calls: [] };
  globalThis.__captureStub = async (item, filename, options) => {
    box.calls.push({ item, filename, options });
    return { ok: true };
  };
  return box;
}

test('isDropboxDownloadUrl 识别 CDN 直链与 dropbox.com 分享链，不误伤相似域', () => {
  assert.equal(IMPL.isDropboxDownloadUrl(CDN_URL), true);
  assert.equal(IMPL.isDropboxDownloadUrl(REAL_DIRECT), true);
  assert.equal(IMPL.isDropboxDownloadUrl('https://dl.dropbox.com/s/abc/file.zip'), true);
  assert.equal(IMPL.isDropboxDownloadUrl('https://example.com/file'), false);
  assert.equal(IMPL.isDropboxDownloadUrl('https://dropbox.com.evil.com/file'), false);
  assert.equal(IMPL.isDropboxDownloadUrl('https://notdropboxusercontent.com/file'), false);
  assert.equal(IMPL.isDropboxDownloadUrl(''), false);
});

test('dropboxSharePageFromUrl 只接受 dropbox.com 分享页路径，不接受 CDN 链', () => {
  assert.equal(IMPL.dropboxSharePageFromUrl(REAL_URL), REAL_URL);
  assert.equal(IMPL.dropboxSharePageFromUrl(REAL_DIRECT), REAL_DIRECT);
  assert.equal(IMPL.dropboxSharePageFromUrl('https://www.dropbox.com/home'), '');
  assert.equal(IMPL.dropboxSharePageFromUrl(CDN_URL), '');
  assert.equal(IMPL.dropboxSharePageFromUrl('https://example.com/scl/fi/x/a.ai'), '');
  assert.equal(IMPL.dropboxSharePageFromUrl(''), '');
});

test('handleDropboxCapture 首选：从 item.referrer 取分享页，走 resolveDropbox 拿 dl=1 直链+真名', async () => {
  setChrome(undefined);
  const calls = mockFetch((u) => {
    // 应探测改写后的 dl=1 分享直链，而不是 CDN 临时链
    assert.equal(u, REAL_DIRECT);
    return mkRes(206, {
      'content-range': 'bytes 0-0/' + REAL_SIZE,
      'content-disposition': REAL_CD,
      'content-type': 'application/binary',
    }, { cancel: async () => {} });
  });
  const box = captureStub();
  const out = await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file', referrer: REAL_URL });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].item.url, REAL_DIRECT, '下发给 App 的应是 dl=1 直链，而非 CDN 临时链');
  assert.equal(box.calls[0].filename, 'PLEATED CUPS CORSET.ai');
  assert.equal(box.calls[0].options.headers.Referer, 'https://www.dropbox.com/');
});

test('handleDropboxCapture：item.referrer 缺失时从已打开的 Dropbox 标签页取分享页', async () => {
  setChrome({
    runtime: {},
    tabs: {
      query: (_q, cb) => cb([
        { url: 'https://www.dropbox.com/home' },
        { url: REAL_URL },
      ]),
    },
  });
  mockFetch((u) => mkRes(206, {
    'content-range': 'bytes 0-0/' + REAL_SIZE,
    'content-disposition': REAL_CD,
    'content-type': 'application/binary',
  }, { cancel: async () => {} }));
  const box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  setChrome(undefined);
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].item.url, REAL_DIRECT);
  assert.equal(box.calls[0].filename, 'PLEATED CUPS CORSET.ai');
});

test('handleDropboxCapture：分享页探测失败时仍用 dl=1 直链 + 路径兜底名', async () => {
  setChrome(undefined);
  mockFetch(() => mkRes(403, {}));
  const box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file', referrer: REAL_URL });
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].item.url, REAL_DIRECT);
  assert.equal(box.calls[0].filename, 'PLEATED-CUPS-CORSET.ai');
  assert.equal(box.calls[0].options.headers.Referer, 'https://www.dropbox.com/');
});

test('handleDropboxCapture 回退 CDN：普通 GET（不带 Range）拿真名，且跳过浏览器头', async () => {
  setChrome(undefined);
  const calls = mockFetch((u, o) => {
    assert.equal(u, CDN_URL);
    assert.equal(o.method, 'GET');
    assert.equal(o.headers, undefined, 'CDN 链不能带 Range：实测带 Range 会被 403');
    return mkRes(200, {
      'content-disposition': REAL_CD,
      'content-type': 'application/binary',
      'content-length': String(REAL_SIZE),
    }, { cancel: async () => {} });
  });
  const box = captureStub();
  const out = await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(box.calls.length, 1);
  assert.equal(box.calls[0].item.url, CDN_URL);
  assert.equal(box.calls[0].filename, 'PLEATED CUPS CORSET.ai');
  assert.equal(box.calls[0].options.skipBrowserHeaders, true, '不能下发浏览器 Cookie/Referer/UA（会被 Dropbox CDN 403）');
});

test('handleDropboxCapture 回退 CDN：收到 filename=unspecified 视为无真名，不传占位名 file', async () => {
  setChrome(undefined);
  mockFetch((u, o) => {
    if (o.method === 'GET') return mkRes(200, { 'content-disposition': 'attachment; filename=unspecified' }, { cancel: async () => {} });
    return mkRes(200, { 'content-disposition': 'attachment; filename=unspecified' });
  });
  const box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  assert.equal(box.calls[0].filename, undefined);
  assert.equal(box.calls[0].options.skipBrowserHeaders, true);
});

test('handleDropboxCapture 回退 CDN：GET 失败时 HEAD 兜底仍能拿真名', async () => {
  setChrome(undefined);
  const calls = mockFetch((u, o) => {
    if (o.method === 'GET') return mkRes(403, {});
    if (o.method === 'HEAD') return mkRes(200, { 'content-disposition': REAL_CD });
    return null;
  });
  const box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  assert.equal(calls.length, 2);
  assert.equal(box.calls[0].filename, 'PLEATED CUPS CORSET.ai');
});

test('handleDropboxCapture 回退 CDN：探测全失败/网络异常也不崩溃、不传占位名', async () => {
  setChrome(undefined);
  mockFetch(() => mkRes(404, {}));
  let box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  assert.equal(box.calls[0].filename, undefined);

  mockFetch(() => { throw new Error('network down'); });
  box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  assert.equal(box.calls[0].filename, undefined);
  assert.equal(box.calls[0].options.skipBrowserHeaders, true);
});

// ------------------ 可选：Cloudflare Worker 自建中转 ------------------
const RELAY = 'https://relay.example.com/';
function setChromeStorage(values) {
  setChrome({
    storage: {
      local: {
        get: async (key) => {
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) {
            if (values && Object.prototype.hasOwnProperty.call(values, k)) out[k] = values[k];
          }
          return out;
        },
      },
    },
  });
}

test('normalizeRelayBase 只接受 https（或本机 http），拒绝非法值', () => {
  assert.equal(IMPL.normalizeRelayBase('https://relay.example.com/'), 'https://relay.example.com/');
  assert.equal(IMPL.normalizeRelayBase(' https://relay.example.com/?token=abc '), 'https://relay.example.com/?token=abc');
  assert.equal(IMPL.normalizeRelayBase('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/');
  assert.equal(IMPL.normalizeRelayBase('http://relay.example.com/'), '', '公网必须 https，防止明文');
  assert.equal(IMPL.normalizeRelayBase(''), '');
  assert.equal(IMPL.normalizeRelayBase('not a url'), '');
  assert.equal(IMPL.normalizeRelayBase(null), '');
});

test('wrapRelayUrl 编码原地址为 url 参数，并保留 relay 自带 token 参数', () => {
  const w = IMPL.wrapRelayUrl(REAL_DIRECT, RELAY);
  const u = new URL(w);
  assert.equal(u.origin + u.pathname, 'https://relay.example.com/');
  assert.equal(u.searchParams.get('url'), REAL_DIRECT, '原始地址必须完整编码进 url 参数');
  const wt = IMPL.wrapRelayUrl(REAL_DIRECT, 'https://relay.example.com/?token=secret');
  const ut = new URL(wt);
  assert.equal(ut.searchParams.get('token'), 'secret');
  assert.equal(ut.searchParams.get('url'), REAL_DIRECT);
  assert.equal(IMPL.wrapRelayUrl(REAL_DIRECT, ''), REAL_DIRECT, '未配置中转时原样返回');
});

test('getRelayBase 读取 relay_base，并兼容早期键名 dropbox_relay', async () => {
  setChromeStorage({ relay_base: 'https://relay.example.com/' });
  assert.equal(await IMPL.getRelayBase(), 'https://relay.example.com/');
  setChromeStorage({ dropbox_relay: 'https://old.example.com/' });
  assert.equal(await IMPL.getRelayBase(), 'https://old.example.com/');
  setChromeStorage({ relay_base: 'https://new.example.com/', dropbox_relay: 'https://old.example.com/' });
  assert.equal(await IMPL.getRelayBase(), 'https://new.example.com/', 'relay_base 优先');
  setChrome(undefined);
  assert.equal(await IMPL.getRelayBase(), '', '无 chrome/未配置时返回空');
});

test('resolveDropbox 配置中转后：探测与返回地址均走 relay（?url=dl=1），不带 Referer 头', async () => {
  setChromeStorage({ relay_base: RELAY });
  const calls = mockFetch((u) => {
    const pu = new URL(u);
    assert.equal(pu.origin + pu.pathname, 'https://relay.example.com/');
    assert.equal(pu.searchParams.get('url'), REAL_DIRECT);
    return mkRes(206, {
      'content-range': 'bytes 0-0/' + REAL_SIZE,
      'content-disposition': REAL_CD,
      'content-type': 'application/binary',
    }, { cancel: async () => {} });
  });
  const out = await IMPL.resolveDropbox(REAL_URL, '');
  setChrome(undefined);
  assert.equal(calls.length, 1);
  const f = out.files[0];
  assert.equal(f.name, 'PLEATED CUPS CORSET.ai');
  assert.equal(f.size, '42.35 MB');
  const fu = new URL(f.url);
  assert.equal(fu.origin + fu.pathname, 'https://relay.example.com/');
  assert.equal(fu.searchParams.get('url'), REAL_DIRECT, '交给 App 的下载地址也应走 relay');
  assert.deepEqual(f.headers, {}, '走 relay 时不带 Referer');
});

test('resolveDropbox 未配置中转：行为保持不变（直连 dl=1，带 Referer）', async () => {
  setChromeStorage({});
  mockFetch((u) => {
    assert.equal(u, REAL_DIRECT);
    return mkRes(206, { 'content-range': 'bytes 0-0/' + REAL_SIZE, 'content-disposition': REAL_CD }, { cancel: async () => {} });
  });
  const out = await IMPL.resolveDropbox(REAL_URL, '');
  setChrome(undefined);
  assert.equal(out.files[0].url, REAL_DIRECT);
  assert.equal(out.files[0].headers.Referer, 'https://www.dropbox.com/');
});

test('handleDropboxCapture 配置中转：分享页链路交给 App 的是 relay 地址', async () => {
  setChromeStorage({ relay_base: RELAY });
  mockFetch((u) => {
    const pu = new URL(u);
    assert.equal(pu.searchParams.get('url'), REAL_DIRECT);
    return mkRes(206, { 'content-range': 'bytes 0-0/' + REAL_SIZE, 'content-disposition': REAL_CD }, { cancel: async () => {} });
  });
  const box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file', referrer: REAL_URL });
  setChrome(undefined);
  const capUrl = new URL(box.calls[0].item.url);
  assert.equal(capUrl.origin + capUrl.pathname, 'https://relay.example.com/');
  assert.equal(capUrl.searchParams.get('url'), REAL_DIRECT);
  assert.equal(box.calls[0].filename, 'PLEATED CUPS CORSET.ai');
});

test('handleDropboxCapture 配置中转：CDN 回退探测与下发也包进 relay', async () => {
  setChromeStorage({ relay_base: RELAY });
  mockFetch((u, o) => {
    const pu = new URL(u);
    assert.equal(pu.origin + pu.pathname, 'https://relay.example.com/');
    assert.equal(pu.searchParams.get('url'), CDN_URL);
    assert.equal(o.method, 'GET');
    return mkRes(200, { 'content-disposition': REAL_CD }, { cancel: async () => {} });
  });
  const box = captureStub();
  await IMPL.handleDropboxCapture({ url: CDN_URL, filename: 'file' });
  setChrome(undefined);
  const capUrl = new URL(box.calls[0].item.url);
  assert.equal(capUrl.origin + capUrl.pathname, 'https://relay.example.com/');
  assert.equal(capUrl.searchParams.get('url'), CDN_URL);
  assert.equal(box.calls[0].filename, 'PLEATED CUPS CORSET.ai');
  assert.equal(box.calls[0].options.skipBrowserHeaders, true);
});

// ------------------ 变异守卫：源码关键片段必须存在 ------------------
test('[实源] 源码关键契约防变异', () => {
  assert.ok(BG.includes("case 'dropbox': return await resolveDropbox(req.url, req.pwd);"), 'dispatcher 必须挂载 dropbox');
  assert.ok(BG.includes("if (h === 'dropbox.com' || h.endsWith('.dropbox.com')) return 'dropbox';"), '平台识别必须精确匹配 dropbox.com 及子域');
  assert.ok(BG.includes("u.searchParams.set('dl', '1')"), '必须把 dl 参数改写为 1');
  assert.ok(BG.includes("headers: { Range: 'bytes=0-0' }"), '探测必须用 1 字节 Range GET 拿总大小与真名');
  assert.ok(BG.includes('resp.body.cancel()'), '探测读完响应头必须取消响应体');
  assert.ok(BG.includes("if (meta.ctype.includes('text/html'))"), '必须拦截 200 text/html（分享页）');
  assert.ok(BG.includes('if (isDropboxDownloadUrl(item.url))'), 'onCreated 必须挂载 Dropbox 下载接管分支');
  assert.ok(BG.includes('handleDropboxCapture(item).catch('), 'Dropbox 接管异常必须兜底');
  assert.ok(BG.includes('resolveDropbox(sharePage, \'\')'), 'Dropbox 接管应优先用分享页走 resolveDropbox');
  assert.ok(BG.includes('{ skipBrowserHeaders: true }'), 'CDN 回退不得下发浏览器头（避免 403）');
  assert.ok(BG.includes('referrerPolicy: \'no-referrer\''), 'CDN 探测不得带 Referer（避免 403）');
  assert.ok(BG.includes("const RELAY_BASE_KEY = 'relay_base'"), '必须支持 relay_base 中转配置');
  assert.ok(BG.includes("const LEGACY_DROPBOX_RELAY_KEY = 'dropbox_relay'"), '必须兼容旧键名 dropbox_relay');
  assert.ok(BG.includes('u.searchParams.set(\'url\', String(url))'), '中转地址必须把原地址编码进 url 参数');
});
