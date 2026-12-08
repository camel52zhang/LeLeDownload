// 回归测试：扩展侧「这个 URL 是否已经下载过」去重（extension/background.js）
//
// 背景（2026-12-08 用户实测）：升级后浏览器恢复上次会话，把 11 月早已下过的一批文件
// 重新发起下载，downloads.onCreated 逐一接管后 App 又下了一遍，磁盘上出现同大小副本
// （F26103W142_..._REJECTED.pdf → _001.pdf、Far East Summer 2027_001.pdf → _002.pdf）。
// 现在 handleGenericCapture 在下发 App 之前先问 GET /downloaded?url=...，App 明确说
// 「下过且文件还在、大小还对得上」才取消浏览器下载、不发新任务。
//
// 本文件的两条硬约束（改坏必红）：
//   1) skip:true → cancel + erase + 通知「已跳过」，且**不得**向 App 下发；
//   2) fail-open → 网络错误/超时/非 200/JSON 不合法/非严格 true，一律按「没下过」继续接管，
//      绝不能因为去重查询失败而挡掉正常下载。
//
// 断言直接作用于 background.js 的**生产代码真身**（extractFunctionSource + new Function），
// 不是照抄一份镜像——改坏 background.js 必红。
//
// 运行： node --test extension/test-dedup-oncreated.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const BG_PATH = new URL('./background.js', import.meta.url);

function extractFunctionSource(src, name) {
  let start = src.indexOf('function ' + name + '(');
  if (start === -1) return null;
  // 目标函数是 async 时必须把 `async ` 一起带走，否则 new Function 里出现裸 await
  // → SyntaxError（'await is only valid in async functions'）。
  if (start >= 6 && src.slice(start - 6, start) === 'async ') {
    start -= 6;
  }
  const braceStart = src.indexOf('{', start);
  if (braceStart === -1) return null;
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

function bgSource() {
  return readFileSync(BG_PATH, 'utf8');
}

// 生产代码真身：isAlreadyDownloaded 依赖 APP_BASE 与超时常量，用同名字面量注入。
function loadRealIsAlreadyDownloaded() {
  const src = bgSource();
  const fnSrc = extractFunctionSource(src, 'isAlreadyDownloaded');
  assert.ok(fnSrc, 'background.js 应定义 isAlreadyDownloaded');
  const factory = new Function(
    "const APP_BASE = 'http://127.0.0.1:45678';\n" +
      'const ALREADY_DOWNLOADED_TIMEOUT_MS = 800;\n' +
      fnSrc +
      '\nreturn isAlreadyDownloaded;'
  );
  const fn = factory();
  assert.equal(typeof fn, 'function', 'isAlreadyDownloaded 应可求值');
  return fn;
}

// 生产代码真身：handleGenericCapture 的依赖全部以参数注入（与真实词法作用域同名）。
function loadRealHandleGenericCapture() {
  const src = bgSource();
  const fnSrc = extractFunctionSource(src, 'handleGenericCapture');
  assert.ok(fnSrc, 'background.js 应定义 handleGenericCapture');
  const factory = new Function(
    'planGenericCapture',
    'sendToLeleDownload',
    'notify',
    'chrome',
    'isAlreadyDownloaded',
    fnSrc + '\nreturn handleGenericCapture;'
  );
  return (deps) =>
    factory(
      deps.planGenericCapture,
      deps.sendToLeleDownload,
      deps.notify,
      deps.chrome,
      deps.isAlreadyDownloaded
    );
}

// ---------------------------------------------------------------------------
// fetch 打桩
// ---------------------------------------------------------------------------
function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: url, opts: opts });
    return handler(url, opts, calls.length);
  };
  return calls;
}

function jsonResponse(body, ok = true, status = 200) {
  return {
    ok: ok,
    status: status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

const ITEM = {
  id: 4242,
  url: 'https://example.com/files/F26103W142_REJECTED.pdf',
  referrer: 'https://example.com/list',
  filename: 'F26103W142_REJECTED.pdf'
};

// ---------------------------------------------------------------------------
// 1) isAlreadyDownloaded：正常命中 / 未命中
// ---------------------------------------------------------------------------

test('skip:true 时应判定为已下载过', async () => {
  const calls = installFetch(() => jsonResponse({ skip: true }));
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(ITEM.url), true);
  assert.equal(calls.length, 1);
  // 端点与参数：url 必须百分号编码（真实 URL 含 ? & # 时不能破坏 query）
  assert.ok(
    calls[0].url.startsWith('http://127.0.0.1:45678/downloaded?url='),
    '应请求 /downloaded?url=，实际: ' + calls[0].url
  );
  assert.equal(
    calls[0].url,
    'http://127.0.0.1:45678/downloaded?url=' + encodeURIComponent(ITEM.url)
  );
  assert.equal(calls[0].opts.method, 'GET');
  assert.ok(calls[0].opts.signal, '必须带 AbortSignal 以支持超时');
});

test('skip:false 时应判定为未下载过', async () => {
  installFetch(() => jsonResponse({ skip: false }));
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(ITEM.url), false);
});

// 含 ? & # 的 URL 也必须完整编码后送达（否则 App 端 query_param 解不出原 URL）
test('含 ? & # 的 URL 应完整编码后请求', async () => {
  const weird = 'https://example.com/dl?f=a.zip&t=1#frag';
  const calls = installFetch(() => jsonResponse({ skip: false }));
  const fn = loadRealIsAlreadyDownloaded();
  await fn(weird);
  assert.equal(calls[0].url, 'http://127.0.0.1:45678/downloaded?url=' + encodeURIComponent(weird));
});

// ---------------------------------------------------------------------------
// 2) fail-open：任何异常都返回 false（不阻断正常下载）
// ---------------------------------------------------------------------------

test('fetch 抛错（App 未运行）时应 fail-open 返回 false', async () => {
  installFetch(() => {
    throw new Error('ECONNREFUSED');
  });
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(ITEM.url), false);
});

test('超时/中断（AbortError）时应 fail-open 返回 false', async () => {
  installFetch(() => {
    // 模拟 800ms 后 abort 的效果：直接以 AbortError 拒绝（不挂真实定时器，
    // 避免定时器跨测试泄漏导致 runner 收尾抖动）
    const e = new Error('The user aborted a request.');
    e.name = 'AbortError';
    return Promise.reject(e);
  });
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(ITEM.url), false);
});

test('非 200 响应应 fail-open 返回 false', async () => {
  installFetch(() => jsonResponse({ skip: true }, false, 500));
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(ITEM.url), false);
});

test('JSON 不合法时应 fail-open 返回 false', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    }
  });
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(ITEM.url), false);
});

test('skip 非严格 true（字符串/数字/缺字段）时不得判定为已下载', async () => {
  for (const body of [{ skip: 'true' }, { skip: 1 }, {}, null, { ok: true }]) {
    installFetch(() => jsonResponse(body));
    const fn = loadRealIsAlreadyDownloaded();
    assert.equal(await fn(ITEM.url), false, '非法响应体不应触发去重: ' + JSON.stringify(body));
  }
});

test('url 为空时不应发请求，直接返回 false', async () => {
  const calls = installFetch(() => jsonResponse({ skip: true }));
  const fn = loadRealIsAlreadyDownloaded();
  assert.equal(await fn(''), false);
  assert.equal(await fn(undefined), false);
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// 3) handleGenericCapture 集成：去重命中 → cancel + erase + 通知，且不下发 App
// ---------------------------------------------------------------------------

function makeDeps(overrides) {
  const state = { sent: [], cancelled: [], erased: [], notified: [], planned: 0 };
  const deps = {
    planGenericCapture: async () => {
      state.planned++;
      return { send: true, headers: { 'User-Agent': 'Mozilla/5.0' } };
    },
    sendToLeleDownload: async (url, headers, filename) => {
      state.sent.push({ url, headers, filename });
      return { ok: true };
    },
    notify: (msg) => state.notified.push(msg),
    chrome: {
      downloads: {
        cancel: (id) => state.cancelled.push(id),
        erase: (o) => state.erased.push(o.id)
      }
    },
    isAlreadyDownloaded: async () => false
  };
  Object.assign(deps, overrides || {});
  return { deps, state };
}

test('已下载过：应取消并擦除浏览器下载、通知「已跳过」，且不向 App 下发', async () => {
  const { deps, state } = makeDeps({ isAlreadyDownloaded: async () => true });
  const handle = loadRealHandleGenericCapture()(deps);

  const res = await handle(ITEM, ITEM.filename);

  assert.deepEqual(state.cancelled, [ITEM.id], '必须取消浏览器下载（否则用户会同时拿到浏览器副本）');
  assert.deepEqual(state.erased, [ITEM.id], '必须从下载列表擦除');
  assert.equal(state.sent.length, 0, '去重命中时绝不能向 App 下发新任务');
  assert.equal(state.planned, 0, '去重命中时不必组装请求头（少一次 cookie 读取）');
  assert.equal(state.notified.length, 1);
  assert.ok(state.notified[0].includes('已跳过'), '应通知用户已跳过: ' + state.notified[0]);
  assert.ok(state.notified[0].includes(ITEM.filename), '通知应带文件名便于核对');
  assert.equal(res.ok, true);
  assert.equal(res.deduped, true);
});

test('未下载过：应按原逻辑下发 App，成功后才 cancel/erase', async () => {
  const { deps, state } = makeDeps({ isAlreadyDownloaded: async () => false });
  const handle = loadRealHandleGenericCapture()(deps);

  const res = await handle(ITEM, ITEM.filename);

  assert.equal(state.sent.length, 1, '正常路径必须下发一次');
  assert.equal(state.sent[0].url, ITEM.url);
  assert.equal(state.sent[0].filename, ITEM.filename);
  assert.deepEqual(state.cancelled, [ITEM.id]);
  assert.deepEqual(state.erased, [ITEM.id]);
  assert.ok(state.notified[0].includes('已接管'));
  assert.equal(res.ok, true);
  assert.equal(res.deduped, undefined, '正常接管不应带 deduped 标记');
});

test('未下载过 + App 拒收：保持浏览器原生下载（兜底不变）', async () => {
  const sent = [];
  const { deps, state } = makeDeps({
    isAlreadyDownloaded: async () => false,
    sendToLeleDownload: async (url, headers, filename) => {
      sent.push({ url, headers, filename });
      return { ok: false, msg: 'create_failed' };
    }
  });
  const handle = loadRealHandleGenericCapture()(deps);

  await handle(ITEM, ITEM.filename);

  assert.equal(sent.length, 1, 'App 拒收前仍应尝试下发一次');
  assert.deepEqual(state.cancelled, [], 'App 未接收不得 cancel');
  assert.deepEqual(state.erased, [], 'App 未接收不得 erase');
});

test('放弃接管（plan.send=false）时仍不下发、不动浏览器下载', async () => {
  const { deps, state } = makeDeps({
    isAlreadyDownloaded: async () => false,
    planGenericCapture: async () => ({ send: false })
  });
  const handle = loadRealHandleGenericCapture()(deps);

  const res = await handle(ITEM, ITEM.filename);

  assert.equal(state.sent.length, 0);
  assert.deepEqual(state.cancelled, []);
  assert.deepEqual(state.erased, []);
  assert.equal(res.abandoned, true);
});

// ---------------------------------------------------------------------------
// 4) 源码级不变量（防漂移）
// ---------------------------------------------------------------------------

test('background.js 不变量：去重前置在 planGenericCapture 之前且 fail-open 超时 800ms', () => {
  const src = bgSource();

  // 超时常量：800ms（查询是纯优化，不能让用户等）
  assert.ok(
    src.includes('const ALREADY_DOWNLOADED_TIMEOUT_MS = 800;'),
    'ALREADY_DOWNLOADED_TIMEOUT_MS 应为 800'
  );

  // 端点：只读 GET /downloaded?url= + 百分号编码
  assert.ok(src.includes("APP_BASE + '/downloaded?url=' + encodeURIComponent(url)"),
    '应按 encodeURIComponent 编码请求 /downloaded');

  // 严格判定：只认 skip === true
  assert.ok(src.includes('j.skip === true'), '只认严格的 skip === true');

  // 顺序：去重必须在 planGenericCapture 之前（否则 cookie 白读一遍才发现要跳过）
  const fnSrc = extractFunctionSource(src, 'handleGenericCapture');
  const dedupPos = fnSrc.indexOf('isAlreadyDownloaded(item.url)');
  const planPos = fnSrc.indexOf('planGenericCapture(item)');
  assert.ok(dedupPos > 0, 'handleGenericCapture 开头应做去重查询');
  assert.ok(planPos > dedupPos, '去重查询必须在 planGenericCapture 之前');

  // 去重命中路径必须 cancel + erase（否则浏览器那份会留下来）
  assert.ok(fnSrc.includes('chrome.downloads.cancel(item.id)'), '去重命中需 cancel');
  assert.ok(fnSrc.includes('chrome.downloads.erase({ id: item.id })'), '去重命中需 erase');

  // 既有语义不得被顺手改掉
  assert.ok(src.includes('function shouldSkipAutoCapture(url)'), 'shouldSkipAutoCapture 应保留');
  assert.ok(src.includes('const wetransferCooldownMap'), 'WeTransfer 冷却去重应保留');
});
