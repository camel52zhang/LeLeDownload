// AtomGit 同步发布纯函数回归测试（node --test scripts/test-atomgit-publish.mjs）
// 全部零网络：只 import 纯函数；任何用例都不得真的请求 AtomGit API。
// 命名含「变异守卫」的用例专门针对已知踩坑，实现被改坏时必须变红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAuthCandidates,
  buildReleaseBody,
  buildAssetDownloadUrl,
  findAssetByName,
  planAssetActions,
  classifyApiError,
  shouldSkipPublish,
  latestAssetName,
  syncReleaseAssets,
} from './publish-atomgit.mjs';

const TOKEN = 'pat_SECRET_should_never_leak';

test('变异守卫：认证候选顺序必须是 PRIVATE-TOKEN → access_token → Bearer', () => {
  const c = buildAuthCandidates(TOKEN);
  assert.equal(c.length, 3);
  assert.deepEqual(c.map((x) => `${x.kind}:${x.name || ''}`), [
    'header:PRIVATE-TOKEN',
    'query:access_token',
    'header:Authorization',
  ]);
  // 每个候选都必须携带可用值，否则「多候选」只是空壳。
  assert.ok(c.every((x) => typeof x.value === 'string' && x.value.length > 0));
});

test('变异守卫：Authorization 必须是 Bearer（token 形式实测 401），且不得重复出现于候选', () => {
  const c = buildAuthCandidates(TOKEN);
  const auth = c.find((x) => x.name === 'Authorization');
  assert.ok(auth, '必须有 Authorization Bearer 候选');
  assert.match(auth.value, /^Bearer /);
  assert.equal(auth.value, `Bearer ${TOKEN}`);
  assert.equal(c.filter((x) => x.name === 'Authorization').length, 1, '不能混入 Authorization: token');
});

test('变异守卫：release body 必须是全量字段且 release_status=latest（改成 pre 必红）', () => {
  const b = buildReleaseBody({ tag: 'v26.12.1402', name: 'v26.12.1402', body: 'Release v26.12.1402', releaseStatus: 'latest' });
  assert.deepEqual(Object.keys(b).sort(), ['body', 'name', 'release_status', 'tag_name']);
  assert.equal(b.tag_name, 'v26.12.1402');
  assert.equal(b.name, 'v26.12.1402');
  assert.equal(b.body, 'Release v26.12.1402');
  assert.equal(b.release_status, 'latest', 'POST 后不会自动标记最新发行版，必须显式 latest');
  assert.notEqual(b.release_status, 'pre');
});

test('变异守卫：release body 字段名必须是 snake_case（tag_name/release_status 用驼峰必红）', () => {
  const b = buildReleaseBody({ tag: 'v1', name: 'n', body: 'b', releaseStatus: 'latest' });
  assert.ok('tag_name' in b, '缺 tag_name（误写 tagName）会导致找不到 Release');
  assert.ok('release_status' in b, '缺 release_status（误写 releaseStatus）会导致不标记 latest');
  assert.ok(!('tagName' in b) && !('releaseStatus' in b));
  assert.ok(!('id' in b), 'Release 没有数字 id，不要臆造字段');
});

test('buildReleaseBody：target_commitish 可选，未传不出现、传入则原样带上', () => {
  const a = buildReleaseBody({ tag: 'v1', name: 'n', body: 'b', releaseStatus: 'latest' });
  assert.ok(!('target_commitish' in a));
  const b = buildReleaseBody({ tag: 'v1', name: 'n', body: 'b', targetCommitish: 'main', releaseStatus: 'latest' });
  assert.equal(b.target_commitish, 'main');
});

test('buildReleaseBody：创建与更新必须是同一份全量 body（字节级一致）', () => {
  const args = { tag: 'v26.12.1402', name: 'v26.12.1402', body: 'Release v26.12.1402', releaseStatus: 'latest' };
  assert.equal(JSON.stringify(buildReleaseBody(args)), JSON.stringify(buildReleaseBody(args)),
    'PATCH 只接受全量 body，部分字段会 PARAMETER_ERROR must not be blank');
});

test('变异守卫：buildAssetDownloadUrl 必须指向 atomgit.com 且路径完整（base 拼错必红）', () => {
  const url = buildAssetDownloadUrl({
    web: 'https://atomgit.com', repo: 'sinat_33394822/LeLeDownload', tag: 'v26.12.1402',
    fileName: 'LeLeDownload_v26.12.1402_x64-setup.exe',
  });
  assert.equal(url,
    'https://atomgit.com/sinat_33394822/LeLeDownload/releases/download/v26.12.1402/LeLeDownload_v26.12.1402_x64-setup.exe');
  assert.ok(url.startsWith('https://atomgit.com/'), '不能回退到 github.com 或 gitcode.com');
  assert.ok(url.includes('/releases/download/'));
});

test('buildAssetDownloadUrl：去掉 web 尾斜杠并编码文件名', () => {
  const url = buildAssetDownloadUrl({
    web: 'https://atomgit.com///', repo: '/sinat_33394822/LeLeDownload/', tag: 'v1', fileName: 'a b.json',
  });
  assert.equal(url, 'https://atomgit.com/sinat_33394822/LeLeDownload/releases/download/v1/a%20b.json');
  assert.ok(!url.includes('//releases'), '尾斜杠未清理会出现双斜杠');
});

test('findAssetByName：命中同名普通附件返回原对象，非数组/不存在返回 null', () => {
  const asset = { id: 42, name: 'a.exe', type: 'attachment' };
  assert.equal(findAssetByName([{ name: 'other' }, asset], 'a.exe'), asset);
  assert.equal(findAssetByName(null, 'x'), null);
  assert.equal(findAssetByName([], 'x'), null);
  assert.equal(findAssetByName([{ name: 'y' }], 'x'), null);
});

test('变异守卫：findAssetByName 必须跳过 type=source（自动源码包无 id 不可删）', () => {
  const source = { name: 'Source code (zip)', type: 'source' };
  assert.equal(findAssetByName([source], 'Source code (zip)'), null);
  const real = { id: 7, name: 'a.exe', type: 'attachment' };
  assert.equal(findAssetByName([source, real], 'a.exe'), real);
});

test('变异守卫：planAssetActions 同名非 source 必须 replace 且带 assetId（删掉 DELETE 步骤的根因必红）', () => {
  const assets = [{ id: 99, name: 'a.exe', type: 'attachment' }];
  const plan = planAssetActions(assets, [{ file: '/tmp/a.exe', name: 'a.exe' }]);
  assert.deepEqual(plan, [{ file: '/tmp/a.exe', name: 'a.exe', action: 'replace', assetId: 99 }]);
  assert.equal(plan[0].action, 'replace', '同名必须先 DELETE 再 PUT，否则覆盖无效（下载仍为旧字节）');
  assert.equal(plan[0].assetId, 99, '没有 assetId 就无法调用 DELETE attach_files/:id');
});

test('planAssetActions：不存在同名 → create 且无 assetId', () => {
  const plan = planAssetActions([], [{ file: '/tmp/new.exe', name: 'new.exe' }]);
  assert.deepEqual(plan, [{ file: '/tmp/new.exe', name: 'new.exe', action: 'create' }]);
  assert.ok(!('assetId' in plan[0]));
});

test('变异守卫：同名附件是 source 时仍去删必红（应视为 create）', () => {
  const assets = [{ name: 'Source code (zip)', type: 'source' }];
  const plan = planAssetActions(assets, [{ file: '/tmp/a.exe', name: 'Source code (zip)' }]);
  assert.equal(plan[0].action, 'create');
  assert.ok(!('assetId' in plan[0]), 'source 无 id，不能生成 DELETE 动作');
});

test('planAssetActions：保留 exe / sig / latest.json 的传入顺序，支持字符串入参', () => {
  const plan = planAssetActions([], [
    { file: '/tmp/a.exe', name: 'a.exe' },
    { file: '/tmp/a.exe.sig', name: 'a.exe.sig' },
    '/tmp/latest.atomgit.json',
  ]);
  assert.deepEqual(plan.map((p) => p.name), ['a.exe', 'a.exe.sig', 'latest.atomgit.json']);
  assert.equal(plan[2].file, '/tmp/latest.atomgit.json');
  assert.equal(latestAssetName('/tmp/latest.atomgit.json'), 'latest.json',
    '镜像端附件统一注册为 latest.json');
  assert.equal(latestAssetName('/tmp/latest.json'), 'latest.json');
});

test('变异守卫：403 必须提示全部 4 个 scope（scope 缺失被误判为通过必红）', () => {
  const r = classifyApiError(403, { message: 'PARAMETER_ERROR' });
  assert.equal(r.retryable, false, '403 是权限不足，换认证候选无意义');
  for (const s of ['api', 'read_user', 'read_repository', 'write_repository']) {
    assert.ok(r.message.includes(s), `403 提示漏了 scope ${s}`);
  }
});

test('classifyApiError：401/404 不可重试，429/5xx 可重试，且带上服务端脱敏信息', () => {
  assert.equal(classifyApiError(401, 'bad token').retryable, false);
  assert.equal(classifyApiError(404, 'not found').retryable, false);
  assert.equal(classifyApiError(429, 'rate limit').retryable, true);
  assert.equal(classifyApiError(500, 'oops').retryable, true);
  assert.equal(classifyApiError(503, '').retryable, true);
  assert.match(classifyApiError(404, { message: 'not found' }).message, /not found/);
  assert.ok(classifyApiError(500, 'x'.repeat(1000)).message.length < 500, '错误信息必须截断，避免刷屏');
});

test('shouldSkipPublish：缺 token 时按 ATOMGIT_REQUIRED 决定跳过还是失败', () => {
  assert.equal(shouldSkipPublish({ token: '', required: '0' }), true, '默认 warning 跳过 exit 0');
  assert.equal(shouldSkipPublish({ token: '', required: '' }), true);
  assert.equal(shouldSkipPublish({ token: '', required: '1' }), false, 'required=1 缺 token 必须 fail');
  assert.equal(shouldSkipPublish({ token: TOKEN, required: '1' }), false, '有 token 永不跳过');
  assert.equal(shouldSkipPublish({ token: '   ', required: '0' }), true, '空白 token 视同缺失');
});

test('零网络守卫：所有纯函数调用都不触发 fetch', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('network call in pure function'); };
  try {
    buildAuthCandidates(TOKEN);
    buildReleaseBody({ tag: 'v1', name: 'n', body: 'b', releaseStatus: 'latest' });
    buildAssetDownloadUrl({ web: 'https://atomgit.com', repo: 'o/r', tag: 'v1', fileName: 'a.exe' });
    findAssetByName([], 'a.exe');
    planAssetActions([], [{ file: 'a.exe', name: 'a.exe' }]);
    classifyApiError(403, '');
    shouldSkipPublish({ token: '', required: '0' });
    assert.equal(called, false, '纯函数不得联网');
  } finally {
    globalThis.fetch = original;
  }
});

// ---- 编排端到端（注入 mock http，零网络）----
// 只测 planAssetActions 的产出挡不住「main() 里真正执行 DELETE 的代码被整段删掉」的变异。
// 下面直接驱动 main() 调用的同一个 syncReleaseAssets，保护「计划真的被执行」。
const API = 'https://api.atomgit.com/api/v5';
const WEB = 'https://atomgit.com';
const REPO = 'sinat_33394822/LeLeDownload';
const TAG = 'v26.12.1402';

function mockResponse({ status = 200, json, text = '', bytes } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (json !== undefined ? JSON.stringify(json) : String(text)),
    arrayBuffer: async () => {
      const b = bytes !== undefined ? bytes : Buffer.from(String(text));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
}

function makeMockHttp({ fileContent = 'shared-bytes', deleteStatus = 200, deleteText = '', putStatus = 200 } = {}) {
  const calls = [];
  const apiFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url, source: 'api' });
    if (method === 'DELETE') return mockResponse({ status: deleteStatus, text: deleteText });
    if (url.includes('/upload_url')) {
      return mockResponse({ json: {
        url: 'https://obs.example.com/upload',
        headers: { 'Content-Type': 'application/octet-stream', 'x-obs-acl': 'public-read' },
      } });
    }
    throw new Error(`unexpected API call: ${method} ${url}`);
  };
  const rawFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url, source: 'raw' });
    if (method === 'PUT') return mockResponse({ status: putStatus, text: 'OK' });
    // sha256 回验下载：默认回传上传时的同一字节，让校验通过。
    return mockResponse({ status: 200, bytes: Buffer.from(fileContent) });
  };
  return { apiFetch, rawFetch, calls };
}

function syncOpts(http, actions, extra = {}) {
  return {
    ...http,
    api: API, web: WEB, repo: REPO, tag: TAG, actions,
    verifySha256: true,
    readFile: () => Buffer.from('shared-bytes'),
    ...extra,
  };
}

test('变异守卫(编排)：replace 必须精确 DELETE 旧附件，且顺序在 upload_url GET 与 PUT 之前', async () => {
  const actions = planAssetActions(
    [{ id: 99, name: 'a.exe', type: 'attachment' }],
    [{ file: '/tmp/a.exe', name: 'a.exe' }],
  );
  const http = makeMockHttp();
  const results = await syncReleaseAssets(syncOpts(http, actions));
  const expectedDelete = `${API}/repos/${REPO}/releases/${TAG}/attach_files/99`;
  assert.deepEqual(results, actions);
  assert.ok(http.calls.some((c) => c.method === 'DELETE' && c.url === expectedDelete),
    `必须精确 DELETE ${expectedDelete}，实际调用：${JSON.stringify(http.calls)}`);
  const methods = http.calls.map((c) => `${c.method} ${c.url}`);
  assert.equal(methods[0], `DELETE ${expectedDelete}`, 'DELETE 必须是该附件的第一个 HTTP 调用');
  assert.match(methods[1], /\/upload_url\?file_name=a\.exe$/, '第二个调用必须是 upload_url GET');
  assert.equal(methods[2], 'PUT https://obs.example.com/upload', '第三个调用必须是 OBS PUT');
  assert.equal(methods[3], `GET ${WEB}/${REPO}/releases/download/${TAG}/a.exe`, '第四个是 sha256 回验下载');
  assert.equal(http.calls.length, 4, '不应有多余 HTTP 调用');
});

test('变异守卫(编排)：create 场景全程不发 DELETE，三个附件照常上传', async () => {
  const actions = planAssetActions([], [
    { file: '/tmp/a.exe', name: 'a.exe' },
    { file: '/tmp/a.exe.sig', name: 'a.exe.sig' },
    { file: '/tmp/latest.atomgit.json', name: 'latest.json' },
  ]);
  const http = makeMockHttp();
  const results = await syncReleaseAssets(syncOpts(http, actions));
  assert.equal(results.length, 3);
  assert.equal(http.calls.filter((c) => c.method === 'DELETE').length, 0, 'create 不应发 DELETE');
  assert.equal(http.calls.filter((c) => c.method === 'PUT').length, 3, '三个附件都要上传');
  assert.deepEqual(http.calls.map((c) => c.method),
    ['GET', 'PUT', 'GET', 'GET', 'PUT', 'GET', 'GET', 'PUT', 'GET']);
});

test('变异守卫(编排)：同名 source 附件既不 DELETE 也不上传旧源码包', async () => {
  const actions = planAssetActions(
    [{ name: 'a.exe', type: 'source' }],
    [{ file: '/tmp/a.exe', name: 'a.exe' }],
  );
  assert.equal(actions[0].action, 'create', 'source 不能被识别为 replace');
  const http = makeMockHttp();
  await syncReleaseAssets(syncOpts(http, actions));
  assert.equal(http.calls.filter((c) => c.method === 'DELETE').length, 0, 'source 无 id，绝不能 DELETE');
  assert.ok(!http.calls.some((c) => c.url.includes('undefined')), '不能把 undefined 当 assetId 拼进 URL');
  assert.equal(http.calls.filter((c) => c.method === 'PUT').length, 1, '本地文件仍作为 create 上传');
});

test('变异守卫(编排)：DELETE 非 2xx 必须中止该附件上传并按既有错误策略上报', async () => {
  const actions = planAssetActions(
    [{ id: 77, name: 'a.exe', type: 'attachment' }],
    [{ file: '/tmp/a.exe', name: 'a.exe' }],
  );
  const http = makeMockHttp({ deleteStatus: 403, deleteText: '{"message":"no scope"}' });
  await assert.rejects(
    () => syncReleaseAssets(syncOpts(http, actions)),
    (err) => {
      assert.match(err.message, /^step 3 删除同名旧附件\(77\) a\.exe 失败：HTTP 403/);
      assert.match(err.message, /scope/, '403 必须带 scope 清单');
      assert.match(err.message, /no scope/, '必须带服务端脱敏信息');
      return true;
    },
  );
  assert.deepEqual(http.calls.map((c) => c.method), ['DELETE'],
    'DELETE 失败后不得继续 upload_url GET / PUT / 下载回验');
});

test('零网络守卫(编排)：syncReleaseAssets 只走注入的 http，不碰全局 fetch', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('global fetch must not be used'); };
  try {
    const actions = planAssetActions(
      [{ id: 1, name: 'a.exe', type: 'attachment' }],
      [{ file: '/tmp/a.exe', name: 'a.exe' }],
    );
    const http = makeMockHttp();
    const results = await syncReleaseAssets(syncOpts(http, actions));
    assert.equal(results.length, 1);
    assert.equal(http.calls.length, 4);
  } finally {
    globalThis.fetch = original;
  }
});
