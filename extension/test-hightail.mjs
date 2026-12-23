// 回归测试：Hightail 公开分享解析 —— 直接加载 extension/background.js 真实源码。
//
// 链路（2026-11-19 真机抓包确认）：
//   sessionInfo → spaces/url/<shareId> → files/<spaceId>/untagged → download/<versionId>
// 本文件对 background.js 里的 Hightail 函数做「原样抽取 + new Function 执行」，
// 保证对真实源码的改动能被行为断言抓到（而非测试副本自洽）。
//
// 运行： node --test extension/test-hightail.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const BG = fs.readFileSync(new URL('./background.js', import.meta.url), 'utf8');

const FN_NAMES = [
  'detectNetdiskPlatform',
  'extractHightailShareId',
  'isHightailDownloadUrl',
  'hightailShareIdFromDirectUrl',
  'hightailSpaceIdFromDirectUrl',
  'hightailShareIdFromSpaceId',
  'hightailVersionIdFromUrl',
  'pickHightailRealName',
  'handleHightailCapture',
  'ensureHightailAuthHeaders',
  'fetchHightailChildren',
  'resolveHightail',
  'fetchJson',
  'bytesToSize',
  'normalizeRelayBase',
  'getRelayBase',
  'wrapRelayUrl',
  'hightailFetchJson',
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
  for (; k < src.length; k++) {
    const c = src[k], p = src[k - 1];
    if (q.line) { if (c === '\n') q.line = false; continue; }
    if (q.block) { if (c === '/' && p === '*') q.block = false; continue; }
    if (q.str) { if (c === q.str && p !== '\\') q.str = null; continue; }
    if (q.tpl) { if (c === '`' && p !== '\\') q.tpl = 0; continue; }
    if (c === '/' && src[k + 1] === '/') { q.line = true; continue; }
    if (c === '/' && src[k + 1] === '*') { q.block = true; continue; }
    if (c === '"' || c === "'") { q.str = c; continue; }
    if (c === '`') { q.tpl = 1; continue; }
    if (c === '{') { depth++; seen = true; }
    else if (c === '}') { depth--; if (seen && depth === 0) return src.slice(start, k + 1); }
  }
  throw new Error('花括号未闭合：' + name);
}

function loadRealImpl() {
  const parts = [];
  for (const c of ['HIGHTAIL_API', 'HIGHTAIL_UA', 'HIGHTAIL_REFERER', 'HIGHTAIL_AUTH_RULE_ID', 'RELAY_BASE_KEY', 'LEGACY_DROPBOX_RELAY_KEY']) {
    const i = BG.indexOf('const ' + c + ' =') >= 0 ? BG.indexOf('const ' + c + ' =') : BG.indexOf('let ' + c + ' =');
    if (i < 0) throw new Error('background.js 中找不到常量：' + c);
    // 常量均为单行声明；UA 字符串内部含 ';'，不能用 indexOf(';') 截断
    const e = BG.indexOf('\n', i);
    parts.push(BG.slice(i, e < 0 ? BG.length : e));
  }
  for (const n of FN_NAMES) parts.push(extractFunction(BG, n));
  // handleHightailCapture 依赖的通用接管/通知是外部副作用，测试里用可替换的打桩实现。
  parts.push('async function handleGenericCapture(item, filename) {'
    + ' if (!globalThis.__captureStub) return { ok: true };'
    + ' return await globalThis.__captureStub(item, filename); }');
  parts.push('function notify(message) { if (globalThis.__notifyStub) globalThis.__notifyStub(message); }');
  parts.push('return {' + FN_NAMES.join(',') + '};');
  return new Function(parts.join('\n'))();
}
const IMPL = loadRealImpl();

// ------------------ fetch / chrome 替身 ------------------
function res(body, init = {}) {
  const status = init.status || 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init.statusText || '',
    url: init.url || '',
    headers: { get: (k) => (String(k).toLowerCase() === 'location' ? init.location || null : null) },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

let lastCalls = [];
function mockFetch(router) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    calls.push({ url: u, opts: opts || {} });
    const r = await router(u, opts || {});
    if (!r) throw new Error('未预期的请求：' + u);
    return r;
  };
  lastCalls = calls;
  return calls;
}

let dnrRules = [];
function mockChrome() {
  dnrRules = [];
  globalThis.chrome = {
    declarativeNetRequest: {
      updateSessionRules: async ({ addRules, removeRuleIds }) => {
        dnrRules = dnrRules.filter((r) => !(removeRuleIds || []).includes(r.id));
        dnrRules.push(...(addRules || []));
      },
    },
  };
}

function mockChromeWithStorage(values) {
  mockChrome();
  globalThis.chrome.storage = {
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
  };
}

const SHARE = 'tHUPrxIRuD';
const SHARE_URL = 'https://spaces.hightail.com/receive/' + SHARE;
const SPACE_ID = 'sp-f69db944-799f-4d0a-aadb-a558470c28d3';
const SESSION_ID = '30036f2419ec07fb16d1bfdcf90fa8e325e5b7f356ad4bd766a8e1f4a1f69cc7_s';

const sessionInfo = () => res({ sessionId: SESSION_ID, entitlements: {} });
const spaceInfo = () => res({ id: SPACE_ID, status: 'SEND', url: SHARE, privileges: ['SPACE_DOWNLOAD'] });
const oneFile = (over = {}) => Object.assign({
  name: 'CD708000008 Sb Hr Bell Jean_NIGHT AT THE THEATER_59.5x182 IN RPT_SENT.tif',
  size: 3162188564,
  fileId: 'fi-335b9858-3934-4574-85fc-65261f5d3d46',
  versionId: 'fv-7b61e904-539a-4231-836a-71e3128406d3',
  isDirectory: false,
  isDeleted: false,
}, over);
const listing = (children, over = {}) => res(Object.assign({ children, totalFileCount: String(children.length) }, over));

// 按 URL 片段路由的标准全链路
function standardRouter(childrenByParent) {
  return (u) => {
    if (u.includes('/auth/sessionInfo')) return sessionInfo();
    if (u.includes('/spaces/url/')) return spaceInfo();
    if (u.includes('/files/') && u.includes('/untagged')) return listing(childrenByParent[''] || []);
    if (u.includes('/spacetags/files/')) {
      const m = u.match(/\/spacetags\/files\/([^?]+)/);
      return listing(childrenByParent[decodeURIComponent(m ? m[1] : '')] || []);
    }
    return null;
  };
}

// ------------------ 平台识别 ------------------
test('[实源] detectNetdiskPlatform 精确识别 Hightail 官方域，不误伤相似域名', () => {
  assert.equal(IMPL.detectNetdiskPlatform(SHARE_URL), 'hightail');
  assert.equal(IMPL.detectNetdiskPlatform('https://SPACES.HIGHTAIL.COM/receive/abc'), 'hightail');
  assert.equal(IMPL.detectNetdiskPlatform('https://a.spaces.hightail.com/receive/abc'), 'hightail');
  // 变异拦截点：不能用宽松 includes('hightail')
  assert.equal(IMPL.detectNetdiskPlatform('https://spaces.hightail.com.evil.com/receive/abc'), null);
  assert.equal(IMPL.detectNetdiskPlatform('https://hightail.com/receive/abc'), null);
  assert.equal(IMPL.detectNetdiskPlatform('https://nothightail.com/x'), null);
  // 既有平台不被挤掉
  assert.equal(IMPL.detectNetdiskPlatform('https://pan.baidu.com/s/1a'), 'baidu');
  assert.equal(IMPL.detectNetdiskPlatform('https://we.tl/t-x'), 'wetransfer');
});

test('[实源] extractHightailShareId 覆盖正常/畸形输入且一律不抛异常', () => {
  assert.equal(IMPL.extractHightailShareId(SHARE_URL), SHARE);
  assert.equal(IMPL.extractHightailShareId('https://spaces.hightail.com/receive/' + SHARE + '/'), SHARE);
  assert.equal(IMPL.extractHightailShareId('https://spaces.hightail.com/receive/' + SHARE + '?utm=1'), SHARE);
  assert.equal(IMPL.extractHightailShareId('https://spaces.hightail.com/receive/' + SHARE + '#f'), SHARE);
  assert.equal(IMPL.extractHightailShareId('https://spaces.hightail.com/'), null);
  assert.equal(IMPL.extractHightailShareId('https://spaces.hightail.com/receive/'), null);
  assert.equal(IMPL.extractHightailShareId('https://spaces.hightail.com/files/' + SHARE), null);
  for (const bad of ['', 'not a url', null, undefined, 'javascript:alert(1)']) {
    assert.equal(IMPL.extractHightailShareId(bad), null, '畸形输入应返回 null：' + String(bad));
  }
});

// ------------------ 单文件分享（用户当前案例） ------------------
test('[实源] resolveHightail 单文件：走完四步链路并返回真实名/大小/Cookie 头', async () => {
  mockChrome();
  const calls = mockFetch(standardRouter({ '': [oneFile()] }));
  const out = await IMPL.resolveHightail(SHARE_URL, '');

  assert.equal(out.files.length, 1);
  const f = out.files[0];
  assert.equal(f.name, oneFile().name);
  assert.equal(f.size, '2.95 GB');
  assert.equal(f.url, 'https://download.spaces.hightail.com/api/v1/download/fv-7b61e904-539a-4231-836a-71e3128406d3?redirectOnError=%2Freceive%2FtHUPrxIRuD');
  assert.equal(f.headers.Cookie, 'sessionId=' + SESSION_ID);
  assert.equal(f.headers.Referer, 'https://spaces.hightail.com/');
  assert.ok(/Chrome\//.test(f.headers['User-Agent']));

  // 链路顺序：sessionInfo → spaces/url → files/untagged
  assert.equal(calls.length, 3);
  assert.ok(calls[0].url.includes('/auth/sessionInfo'));
  assert.ok(calls[1].url.includes('/spaces/url/tHUPrxIRuD?status=SEND'));
  assert.ok(calls[2].url.includes('/files/' + SPACE_ID + '/untagged'));
  assert.ok(calls[2].url.includes('spaceUrl=tHUPrxIRuD'));

  // DNR 注入规则覆盖 api.spaces.hightail.com
  assert.equal(dnrRules.length, 1);
  assert.equal(dnrRules[0].condition.urlFilter, '||api.spaces.hightail.com/');
  const hdrs = dnrRules[0].action.requestHeaders;
  assert.ok(hdrs.some((h) => h.header === 'Cookie' && h.value === 'sessionId=' + SESSION_ID));
});

// ------------------ 多文件 + 目录递归 + 分页 ------------------
test('[实源] resolveHightail 多文件：顶层 + 目录递归全部展开', async () => {
  mockChrome();
  const dirId = 'fi-dir-1';
  const nested = oneFile({ name: 'nested.tif', versionId: 'fv-nested', size: 2048 });
  const calls = mockFetch(standardRouter({
    '': [oneFile({ name: 'top.tif', versionId: 'fv-top', size: 1024 }), { fileId: dirId, isDirectory: true, name: 'folder' }],
    [dirId]: [nested],
  }));
  const out = await IMPL.resolveHightail(SHARE_URL, '');
  assert.equal(out.files.length, 2);
  assert.deepEqual(out.files.map((f) => f.name).sort(), ['nested.tif', 'top.tif']);
  assert.ok(calls.some((c) => c.url.includes('/spacetags/files/' + dirId)), '应请求目录子项端点');
});

test('[实源] resolveHightail 目录环不会死循环（seenDirs 去重）', async () => {
  mockChrome();
  const dirId = 'fi-loop';
  mockFetch(standardRouter({
    '': [{ fileId: dirId, isDirectory: true, name: 'loop' }],
    [dirId]: [{ fileId: dirId, isDirectory: true, name: 'loop' }, oneFile({ name: 'leaf.bin', versionId: 'fv-leaf' })],
  }));
  const out = await IMPL.resolveHightail(SHARE_URL, '');
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0].name, 'leaf.bin');
});

test('[实源] resolveHightail 超过一页时分批拉取', async () => {
  mockChrome();
  const page1 = Array.from({ length: 100 }, (_, i) => oneFile({ name: 'f' + i + '.bin', versionId: 'fv-' + i }));
  const page2 = [oneFile({ name: 'last.bin', versionId: 'fv-last' })];
  let page = 0;
  mockFetch((u) => {
    if (u.includes('/auth/sessionInfo')) return sessionInfo();
    if (u.includes('/spaces/url/')) return spaceInfo();
    if (u.includes('/files/') && u.includes('/untagged')) return listing(page++ === 0 ? page1 : page2);
    return null;
  });
  const out = await IMPL.resolveHightail(SHARE_URL, '');
  assert.equal(out.files.length, 101);
  assert.ok(out.files.some((f) => f.name === 'last.bin'));
});

// ------------------ 异常分支 ------------------
test('[实源] resolveHightail 非 Hightail 链接直接抛错，不发任何请求', async () => {
  mockChrome();
  const calls = mockFetch(() => null);
  await assert.rejects(() => IMPL.resolveHightail('https://pan.baidu.com/s/1a', ''), /无法从链接提取 Hightail 分享 ID/);
  assert.equal(calls.length, 0);
});

test('[实源] resolveHightail sessionInfo 失败时抛错且不继续后续链路', async () => {
  mockChrome();
  const calls = mockFetch((u) => (u.includes('/auth/sessionInfo') ? res('<html>err</html>', { status: 500 }) : null));
  await assert.rejects(() => IMPL.resolveHightail(SHARE_URL, ''), /建立会话失败/);
  assert.equal(calls.length, 1);
});

test('[实源] resolveHightail sessionInfo 缺 sessionId 时抛错', async () => {
  mockChrome();
  mockFetch((u) => (u.includes('/auth/sessionInfo') ? res({ entitlements: {} }) : null));
  await assert.rejects(() => IMPL.resolveHightail(SHARE_URL, ''), /未返回 sessionId/);
});

test('[实源] resolveHightail 分享失效（无 space id）时抛明确错误', async () => {
  mockChrome();
  mockFetch((u) => {
    if (u.includes('/auth/sessionInfo')) return sessionInfo();
    if (u.includes('/spaces/url/')) return res({ status: 'EXPIRED' });
    return null;
  });
  await assert.rejects(() => IMPL.resolveHightail(SHARE_URL, ''), /未返回 space id/);
});

test('[实源] resolveHightail 空分享 / 全部条目无 versionId 时抛错', async () => {
  mockChrome();
  for (const children of [[], [oneFile({ versionId: '' })], [oneFile({ isDeleted: true })], [oneFile({ gone: true })]]) {
    mockFetch(standardRouter({ '': children }));
    await assert.rejects(() => IMPL.resolveHightail(SHARE_URL, ''), /没有可下载文件/);
  }
});

test('[实源] ensureHightailAuthHeaders 在无 chrome/DNR 时静默降级不抛', async () => {
  const saved = globalThis.chrome;
  delete globalThis.chrome;
  try {
    await IMPL.ensureHightailAuthHeaders(SESSION_ID);
  } finally {
    globalThis.chrome = saved;
  }
});

// ------------------ 网页 DOWNLOAD 接管：从直链反查真名 ------------------
const DIRECT_URL = 'https://download.spaces.hightail.com/api/v1/download/'
  + 'fv-7b61e904-539a-4231-836a-71e3128406d3?redirectOnError=%2Freceive%2F' + SHARE;

test('[实源] isHightailDownloadUrl 精确匹配下载直链，不误伤 share/API/相似域', () => {
  assert.equal(IMPL.isHightailDownloadUrl(DIRECT_URL), true);
  assert.equal(IMPL.isHightailDownloadUrl('https://download.spaces.hightail.com/api/v1/download/abc'), true);
  // 变异拦截点：分享页、API 域、伪装域都不能命中，否则通用接管会被误伤
  assert.equal(IMPL.isHightailDownloadUrl(SHARE_URL), false);
  assert.equal(IMPL.isHightailDownloadUrl('https://api.spaces.hightail.com/api/v1/download/abc'), false);
  assert.equal(IMPL.isHightailDownloadUrl('https://download.spaces.hightail.com.evil.com/api/v1/download/abc'), false);
  assert.equal(IMPL.isHightailDownloadUrl('https://download.spaces.hightail.com/receive/abc'), false);
  for (const bad of ['', 'not a url', null, undefined]) {
    assert.equal(IMPL.isHightailDownloadUrl(bad), false, '畸形输入应为 false：' + String(bad));
  }
});

test('[实源] hightailShareIdFromDirectUrl 从 redirectOnError 反查 shareId', () => {
  assert.equal(IMPL.hightailShareIdFromDirectUrl(DIRECT_URL), SHARE);
  // redirectOnError 未编码形式也能处理
  const plain = 'https://download.spaces.hightail.com/api/v1/download/x?redirectOnError=/receive/' + SHARE;
  assert.equal(IMPL.hightailShareIdFromDirectUrl(plain), SHARE);
  // 无 redirectOnError / 非 receive 路径 → null
  assert.equal(IMPL.hightailShareIdFromDirectUrl('https://download.spaces.hightail.com/api/v1/download/x'), null);
  assert.equal(IMPL.hightailShareIdFromDirectUrl('https://download.spaces.hightail.com/api/v1/download/x?redirectOnError=%2Ffoo%2Fbar'), null);
  for (const bad of ['', 'not a url', null, undefined]) {
    assert.equal(IMPL.hightailShareIdFromDirectUrl(bad), null);
  }
});

test('[实源] hightailVersionIdFromUrl 提取 versionId 用于真名匹配', () => {
  assert.equal(IMPL.hightailVersionIdFromUrl(DIRECT_URL), 'fv-7b61e904-539a-4231-836a-71e3128406d3');
  assert.equal(IMPL.hightailVersionIdFromUrl('https://download.spaces.hightail.com/api/v1/download/abc/'), 'abc');
  assert.equal(IMPL.hightailVersionIdFromUrl(SHARE_URL), null);
  for (const bad of ['', 'not a url', null, undefined]) {
    assert.equal(IMPL.hightailVersionIdFromUrl(bad), null);
  }
});

test('[实源] pickHightailRealName 按 versionId 匹配带后缀真名（用户当前案例）', () => {
  const files = [
    { name: 'AUG 27 - SLEEK ZEBRA LG - 1TW812.5H IN RPT.tif', url: 'https://download.spaces.hightail.com/api/v1/download/fv-zebra' },
    { name: 'Screenshot 2026-11-23 at 1.57.16 PM.png', url: DIRECT_URL },
  ];
  // 用第二条（截图文件）的 versionId 应精确拿到带 .png 后缀的真名
  assert.equal(
    IMPL.pickHightailRealName(files, 'fv-7b61e904-539a-4231-836a-71e3128406d3'),
    'Screenshot 2026-11-23 at 1.57.16 PM.png'
  );
  // 第一条：.tif 后缀真名
  assert.equal(IMPL.pickHightailRealName(files, 'fv-zebra'), 'AUG 27 - SLEEK ZEBRA LG - 1TW812.5H IN RPT.tif');
  // 未匹配 / 畸形输入 → 空串（触发放弃接管兜底）
  assert.equal(IMPL.pickHightailRealName(files, 'fv-unknown'), '');
  assert.equal(IMPL.pickHightailRealName([], 'fv-zebra'), '');
  assert.equal(IMPL.pickHightailRealName(files, ''), '');
  assert.equal(IMPL.pickHightailRealName(null, 'fv-zebra'), '');
  // 畸形 url 条目不抛异常
  assert.equal(IMPL.pickHightailRealName([{ name: 'x.bin', url: 'bad' }], 'bad'), '');
});

// ------------------ 2026-12-18 修复：单文件 DOWNLOAD 真实链路 ------------------
// 真实浏览器（Playwright 打开分享页点 DOWNLOAD）抓到的 item.url：单文件下载直链的
// redirectOnError 是 /download-error?...spaceId=sp-xxx（URL 编码），**没有** /receive/<shareId>。
const REAL_SINGLE_URL = 'https://download.spaces.hightail.com/api/v1/download/'
  + 'fv-f73b0de5-2ed3-4035-a3df-2ade30a9d995'
  + '?redirectOnError=%2Fdownload-error%3FspaceId%3Dsp-9d51d800-80c7-42a0-b49f-7c8b551f91f5'
  + '%26fileId%3Dfi-89dd15ce-664a-4425-a4d7-819c3ef9dfc0'
  + '%26versionId%3Dfv-f73b0de5-2ed3-4035-a3df-2ade30a9d995';
const REAL_SPACE_ID = 'sp-9d51d800-80c7-42a0-b49f-7c8b551f91f5';
const REAL_SHARE = '6aVSqkBf40';
function resetCaptureStubs() {
  globalThis.__captureStub = undefined;
  globalThis.__notifyStub = undefined;
}

test('[实源] hightailSpaceIdFromDirectUrl 从真实 /download-error redirectOnError 提取 spaceId', () => {
  // 变异拦截点：上一轮只认 /receive/，所以这条真实 URL 反查失败 → 放弃接管
  assert.equal(IMPL.hightailShareIdFromDirectUrl(REAL_SINGLE_URL), null, '前提：/download-error 形态确实拿不到 shareId');
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl(REAL_SINGLE_URL), REAL_SPACE_ID);
  // 未编码形态也支持
  const plain = 'https://download.spaces.hightail.com/api/v1/download/x'
    + '?redirectOnError=/download-error?spaceId=' + REAL_SPACE_ID + '&fileId=fi-x&versionId=fv-x';
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl(plain), REAL_SPACE_ID);
  // /receive/ 形态不应被当成 spaceId（DOWNLOAD ALL 走旧路径）
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl(DIRECT_URL), null);
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl('https://download.spaces.hightail.com/api/v1/download/x?redirectOnError=%2Freceive%2Fabc'), null);
  // 畸形：非 download-error 路径 / 无 spaceId / 非法前缀 / 非 URL 一律 null
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl('https://download.spaces.hightail.com/api/v1/download/x?redirectOnError=%2Ffoo%3FspaceId%3Dsp-x'), null);
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl('https://download.spaces.hightail.com/api/v1/download/x?redirectOnError=%2Fdownload-error%3FfileId%3Dfi-x'), null);
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl('https://download.spaces.hightail.com/api/v1/download/x?redirectOnError=%2Fdownload-error%3FspaceId%3Dnotsp'), null);
  for (const bad of ['', 'not a url', null, undefined]) {
    assert.equal(IMPL.hightailSpaceIdFromDirectUrl(bad), null);
  }
});

test('[实源] hightailShareIdFromSpaceId 走 spaces/<spaceId> 反查 shareId 并注入 DNR Cookie', async () => {
  mockChrome();
  const calls = mockFetch((u) => {
    if (u.includes('/auth/sessionInfo')) return sessionInfo();
    if (u.includes('/spaces/' + REAL_SPACE_ID)) return res({ url: REAL_SHARE, id: REAL_SPACE_ID, status: 'SEND' });
    return null;
  });
  const share = await IMPL.hightailShareIdFromSpaceId(REAL_SPACE_ID);
  assert.equal(share, REAL_SHARE);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('/auth/sessionInfo'));
  assert.ok(calls[1].url.includes('/spaces/' + REAL_SPACE_ID));
  assert.equal(dnrRules.length, 1, '应注入 Cookie/Referer 会话规则');
  // 空 spaceId 直接返回 null（调用方据此放弃接管），不抛异常也不发请求
  assert.equal(await IMPL.hightailShareIdFromSpaceId(''), null);
  // sessionInfo 失败时抛错，交给调用方兜底
  mockFetch((u) => (u.includes('/auth/sessionInfo') ? res('<html>err</html>', { status: 500 }) : null));
  await assert.rejects(() => IMPL.hightailShareIdFromSpaceId(REAL_SPACE_ID), /建立会话失败/);
});

test('[实源] handleHightailCapture 单文件 DOWNLOAD：spaceId→shareId→resolveHightail→带真名接管', async () => {
  mockChrome();
  const seen = [];
  globalThis.__captureStub = async (item, filename) => { seen.push({ item, filename }); return { ok: true }; };
  globalThis.__notifyStub = () => {};
  const twoFiles = [
    oneFile({ name: 'AUG 27 - SLEEK ZEBRA LG - 11WX12.5H IN RPT.tif', versionId: 'fv-f73b0de5-2ed3-4035-a3df-2ade30a9d995' }),
    oneFile({
      name: 'Screenshot 2026-11-23 at 1.57.16 PM.png',
      versionId: 'fv-94952a98-9193-4454-89fd-f2e5930368a8',
      fileId: 'fi-e9e61091-477c-4e04-8219-46de23879606',
      size: 3448319,
    }),
  ];
  mockFetch((u) => {
    if (u.includes('/auth/sessionInfo')) return sessionInfo();
    if (u.includes('/spaces/') && !u.includes('/spaces/url/') && !u.includes('/spacetags/') && u.includes(REAL_SPACE_ID)) {
      return res({ id: REAL_SPACE_ID, url: REAL_SHARE, status: 'SEND' });
    }
    if (u.includes('/spaces/url/')) return res({ id: SPACE_ID, status: 'SEND', url: SHARE });
    if (u.includes('/files/') && u.includes('/untagged')) return listing(twoFiles);
    return null;
  });
  const out = await IMPL.handleHightailCapture({ url: REAL_SINGLE_URL, filename: 'fv-f73b0de5-2ed3-4035-a3df-2ade30a9d995' });
  assert.equal(out.ok, true);
  assert.equal(seen.length, 1, '成功反查真名后应走通用接管');
  assert.equal(seen[0].filename, 'AUG 27 - SLEEK ZEBRA LG - 11WX12.5H IN RPT.tif', '应下发带后缀真名而非 versionId');
  assert.ok(lastCalls.some((c) => c.url.includes('/spaces/' + REAL_SPACE_ID)), '应请求 spaces/<spaceId> 反查 shareId');
  assert.ok(lastCalls.some((c) => c.url.includes('/spaces/url/' + REAL_SHARE)), '反查到 shareId 后应复用 resolveHightail');
});

test('[实源] DOWNLOAD ALL 真实 URL（path 是 spaceId）安全降级，不误判不崩溃', async () => {
  mockChrome();
  resetCaptureStubs();
  let captured = 0;
  globalThis.__captureStub = async () => { captured++; return { ok: true }; };
  mockFetch(standardRouter({ '': [oneFile()] }));
  // 真实 DOWNLOAD ALL：path 段是 spaceId，versionIdFromUrl 会拿到 'sp-...'，
  // 该值匹配不到任何文件 versionId → pickHightailRealName 返回空 → 放弃接管。
  const allUrl = 'https://download.spaces.hightail.com/api/v1/download/' + SPACE_ID
    + '?downloadFile=true&redirectOnError=%2Freceive%2F' + SHARE;
  assert.equal(IMPL.isHightailDownloadUrl(allUrl), true, 'DOWNLOAD ALL 应命中 Hightail 分支');
  assert.equal(IMPL.hightailShareIdFromDirectUrl(allUrl), SHARE, 'DOWNLOAD ALL 走 /receive/ 反查');
  assert.equal(IMPL.hightailSpaceIdFromDirectUrl(allUrl), null, 'DOWNLOAD ALL 不触发 spaceId 反查');
  const out = await IMPL.handleHightailCapture({ url: allUrl, filename: SPACE_ID });
  assert.equal(out.ok, false, '匹配不到单文件真名应放弃接管');
  assert.equal(captured, 0, '绝不误下发 spaceId 当文件名');
});

test('[实源] handleHightailCapture /receive/ 旧路径（DOWNLOAD ALL）不回归', async () => {
  mockChrome();
  resetCaptureStubs();
  const seen = [];
  globalThis.__captureStub = async (item, filename) => { seen.push(filename); return { ok: true }; };
  mockFetch(standardRouter({ '': [oneFile()] }));
  // path 末段 versionId 与 files[].versionId 一致，走 /receive/ 反查即可
  const out = await IMPL.handleHightailCapture({ url: DIRECT_URL, filename: 'fv-7b61e904-539a-4231-836a-71e3128406d3' });
  assert.equal(out.ok, true);
  assert.equal(seen[0], oneFile().name);
  assert.ok(lastCalls.some((c) => c.url.includes('/spaces/url/' + SHARE)), '旧路径直接反查 shareId，不请求 spaces/<spaceId>');
  assert.ok(!lastCalls.some((c) => c.url.match(/\/spaces\/sp-/)), '旧路径不应触发 spaceId 反查');
});

test('[实源] handleHightailCapture 单文件反查失败时安全降级，不下发不崩溃', async () => {
  mockChrome();
  let notified = '';
  globalThis.__notifyStub = (m) => { notified = m; };
  let captured = 0;
  globalThis.__captureStub = async () => { captured++; return { ok: true }; };
  mockFetch((u) => {
    if (u.includes('/auth/sessionInfo')) return sessionInfo();
    if (u.includes('/spaces/')) return res('<html>err</html>', { status: 500 });
    return null;
  });
  const out = await IMPL.handleHightailCapture({ url: REAL_SINGLE_URL, filename: 'fv-x' });
  assert.equal(out.ok, false);
  assert.equal(captured, 0, '解析失败绝不能下发/取消浏览器下载');
  assert.ok(notified.includes('保留浏览器下载'), '应提示用户已保留浏览器下载');
});

test('[实源] handleHightailCapture 无法反查 shareId/spaceId 时直接放弃', async () => {
  mockChrome();
  globalThis.__captureStub = async () => { throw new Error('不应被调用'); };
  const out = await IMPL.handleHightailCapture({ url: 'https://download.spaces.hightail.com/api/v1/download/fv-x', filename: 'fv-x' });
  assert.deepEqual({ ok: out.ok, abandoned: out.abandoned }, { ok: false, abandoned: true });
});

// ------------------ 可选：Cloudflare Worker 中转（relay_base） ------------------
const RELAY = 'https://relay.example.com/';

test('[实源] resolveHightail 配置中转：API 全部走 relay（带 X-Relay-Cookie/Referer），下载地址也包进 relay', async () => {
  mockChromeWithStorage({ relay_base: RELAY });
  const calls = mockFetch((u) => {
    const pu = new URL(u);
    assert.equal(pu.origin + pu.pathname, 'https://relay.example.com/');
    const target = pu.searchParams.get('url') || '';
    if (target.includes('/auth/sessionInfo')) return sessionInfo();
    if (target.includes('/spaces/url/')) return spaceInfo();
    if (target.includes('/files/') && target.includes('/untagged')) return listing([oneFile()]);
    return null;
  });
  const out = await IMPL.resolveHightail(SHARE_URL, '');
  mockChrome();

  assert.equal(calls.length, 3);
  // 第一个请求 sessionInfo 不带 Cookie；后续都带 X-Relay-Cookie = sessionId=<id>
  assert.equal(calls[0].opts.headers['X-Relay-Cookie'], undefined);
  assert.equal(calls[1].opts.headers['X-Relay-Cookie'], 'sessionId=' + SESSION_ID);
  assert.equal(calls[2].opts.headers['X-Relay-Cookie'], 'sessionId=' + SESSION_ID);
  for (const c of calls) {
    assert.equal(c.opts.headers['X-Relay-Referer'], 'https://spaces.hightail.com/');
  }
  const targets = calls.map((c) => new URL(c.url).searchParams.get('url'));
  assert.ok(targets[0].includes('/auth/sessionInfo'));
  assert.equal(targets[1], 'https://api.spaces.hightail.com/api/v1/spaces/url/' + SHARE + '?status=SEND');
  assert.ok(targets[2].includes('/files/' + SPACE_ID + '/untagged'));

  const f = out.files[0];
  assert.equal(f.name, oneFile().name);
  const fu = new URL(f.url);
  assert.equal(fu.origin + fu.pathname, 'https://relay.example.com/');
  assert.equal(fu.searchParams.get('url'), DIRECT_URL, '下载入口应包进 relay（Worker 再 302 到 S3）');
  assert.equal(f.headers.Cookie, 'sessionId=' + SESSION_ID, '回传 App 的 Cookie 头保持不变');
  assert.equal(f.headers.Referer, 'https://spaces.hightail.com/');
});

test('[实源] hightailShareIdFromSpaceId 配置中转：反查请求也走 relay 并带 Cookie', async () => {
  mockChromeWithStorage({ relay_base: RELAY });
  const calls = mockFetch((u) => {
    const pu = new URL(u);
    const target = pu.searchParams.get('url') || '';
    if (target.includes('/auth/sessionInfo')) return sessionInfo();
    if (target.includes('/spaces/')) return res({ url: SHARE });
    return null;
  });
  const shareId = await IMPL.hightailShareIdFromSpaceId(SPACE_ID);
  mockChrome();
  assert.equal(shareId, SHARE);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.headers['X-Relay-Cookie'], 'sessionId=' + SESSION_ID);
  assert.equal(new URL(calls[1].url).searchParams.get('url'),
    'https://api.spaces.hightail.com/api/v1/spaces/' + SPACE_ID);
});

// ------------------ 变异守卫：源码关键片段必须存在 ------------------
test('[实源] 源码关键契约防变异', () => {
  assert.ok(BG.includes("case 'hightail': return await resolveHightail(req.url, req.pwd);"), 'dispatcher 必须挂载 hightail');
  assert.ok(BG.includes("h === 'spaces.hightail.com' || h.endsWith('.spaces.hightail.com')"), '平台识别必须精确匹配');
  assert.ok(BG.includes('https://download.spaces.hightail.com/api/v1/download/'), '下载直链基址不可改');
  assert.ok(BG.includes("'Cookie': 'sessionId=' + sessionId"), '回传 App 的 Cookie 头不可丢');
  assert.ok(BG.includes('if (isHightailDownloadUrl(item.url))'), 'onCreated 必须挂载 Hightail 接管分支');
  assert.ok(BG.includes('handleHightailCapture(item).catch('), 'Hightail 接管异常必须保留浏览器下载兜底');
  // 2026-12-18 修复变异守卫：两条 shareId 反查路径都必须存在
  assert.ok(BG.includes('function hightailSpaceIdFromDirectUrl(url)'), '必须有 /download-error spaceId 反查纯函数');
  assert.ok(BG.includes('async function hightailShareIdFromSpaceId(spaceId)'), '必须有 spaces/<spaceId> 反查函数');
  assert.ok(BG.includes('if (!shareId) {\n    const spaceId = hightailSpaceIdFromDirectUrl(item.url);'), 'handleHightailCapture 必须在旧路径失败时回退 spaceId 路径');
  assert.ok(BG.includes('hightailFetchJson(HIGHTAIL_API + \'/v1/spaces/url/\''), 'spaces/url 必须走 hightailFetchJson（支持中转）');
  assert.ok(BG.includes('X-Relay-Cookie'), '中转请求必须用 X-Relay-Cookie 注入 sessionId');
  assert.ok(BG.includes('const direct = wrapRelayUrl(directRaw, relay);'), '下载入口必须支持包进 relay');
});
