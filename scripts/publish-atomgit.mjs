#!/usr/bin/env node
// GitHub Actions 构建完成后，把 Release 同步到 AtomGit（走 AtomGit REST API v5）。
// 设计要点（实测结论，勿凭官方文档想当然）：
//   1) 认证真正可用的是 `PRIVATE-TOKEN` header；`Authorization: Bearer` 亦可；
//      `Authorization: token` 会 401，文档里的 `access_token` query 仅作兜底候选。
//      依次尝试并打印实际命中方式；token 绝不进 argv/日志/GITHUB_ENV。
//   2) scope 必须 api, read_user, read_repository, write_repository，少勾会 403。
//   3) 查重用 GET /releases/tags/:tag，失败回退 GET /releases/:tag（官方写法）。
//   4) Release 无数字 id，一律用 tag 寻址。创建/更新共用同一份全量 body（PATCH 不接受部分字段）。
//   5) 附件两步法：先 GET upload_url 拿 OBS 地址+headers，再 PUT 文件字节。
//   6) ⚠️ 同名附件覆盖无效（PUT 成功但下载仍为旧字节）→ 必须先 DELETE 再上传。
//      type==='source' 的自动源码包没有 id、不可删，跳过。
// 纯函数部分零网络，便于 node --test 单测与变异守卫。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DEFAULT_API = 'https://api.atomgit.com/api/v5';
const DEFAULT_WEB = 'https://atomgit.com';
const REQUIRED_SCOPES = ['api', 'read_user', 'read_repository', 'write_repository'];

// ---------- 纯函数（零网络） ----------

// 认证候选顺序即实测命中概率顺序；打印时只显示 describeCandidate 的脱敏描述。
export function buildAuthCandidates(token) {
  const t = String(token ?? '');
  return [
    { kind: 'header', name: 'PRIVATE-TOKEN', value: t },
    { kind: 'query', name: 'access_token', value: t },
    { kind: 'header', name: 'Authorization', value: `Bearer ${t}` },
  ];
}

// 创建/更新共用同一全量 body：PATCH 传部分字段会 PARAMETER_ERROR must not be blank。
export function buildReleaseBody({ tag, name, body, targetCommitish, releaseStatus = 'latest' }) {
  const result = {
    tag_name: tag,
    name: name || String(tag ?? ''),
    body: body || `Release ${tag}`,
    release_status: releaseStatus,
  };
  if (targetCommitish) result.target_commitish = targetCommitish;
  return result;
}

export function buildAssetDownloadUrl({ web, repo, tag, fileName }) {
  const w = String(web || DEFAULT_WEB).replace(/\/+$/, '');
  const r = String(repo ?? '').replace(/^\/+|\/+$/g, '');
  const t = String(tag ?? '');
  const f = encodeURIComponent(String(fileName ?? ''));
  return `${w}/${r}/releases/download/${t}/${f}`;
}

// 自动生成的源码包 type==='source'，没有 attach_file id，不可删也不要动。
export function findAssetByName(assets, fileName) {
  if (!Array.isArray(assets)) return null;
  return assets.find((a) => a && a.type !== 'source' && a.name === fileName) || null;
}

// desiredFiles: [{ file: 本地路径, name: 附件名 }]，也允许传字符串路径（name 取 basename）。
// 同名非 source → replace（带 assetId，CLI 会先 DELETE）；否则 create。
export function planAssetActions(existingAssets, desiredFiles) {
  return (Array.isArray(desiredFiles) ? desiredFiles : []).map((entry) => {
    const file = typeof entry === 'string' ? entry : (entry && entry.file) || '';
    const name = typeof entry === 'string'
      ? path.basename(entry)
      : (entry && entry.name) || path.basename(file);
    const existing = findAssetByName(existingAssets, name);
    return existing
      ? { file, name, action: 'replace', assetId: existing.id }
      : { file, name, action: 'create' };
  });
}

export function classifyApiError(status, body) {
  const s = Number(status);
  let detail = '';
  try {
    if (typeof body === 'string') detail = body;
    else if (body && typeof body === 'object') detail = body.message || body.error || body.msg || JSON.stringify(body);
  } catch { detail = ''; }
  detail = String(detail).replace(/\s+/g, ' ').slice(0, 300).trim();
  const tail = detail ? `；服务端：${detail}` : '';
  if (s === 401) return { retryable: false, message: `401 认证失败（当前方式无效，继续尝试下一候选）${tail}` };
  if (s === 403) return {
    retryable: false,
    message: `403 令牌有效但无权限，请确认 PAT 勾选全部 scope: ${REQUIRED_SCOPES.join(', ')}${tail}`,
  };
  if (s === 404) return { retryable: false, message: `404 资源不存在（tag / 附件 / 接口路径错误）${tail}` };
  if (s === 429) return { retryable: true, message: `429 请求限流，稍后重跑即可${tail}` };
  if (s >= 500) return { retryable: true, message: `${s} 服务端错误，稍后重跑即可${tail}` };
  return { retryable: false, message: `${status || '?'} 请求失败${tail}` };
}

// required='1' 时缺 token 必须 fail（返回 false）；否则 warning 跳过（返回 true）。
export function shouldSkipPublish({ token, required }) {
  if (token && String(token).trim()) return false;
  return String(required ?? '') !== '1';
}

// latest.atomgit.json 上传后统一注册为 latest.json（保持镜像端下载名与 GitHub 一致）。
export function latestAssetName(filePath) {
  return path.basename(String(filePath || '')).replace(/\.atomgit\.json$/i, '.json') || 'latest.json';
}

// ---------- CLI（非纯函数部分，仅在直接执行时运行） ----------

function readArg(argv, name) {
  const flag = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return '';
}

// PowerShell 不展开通配符，CLI 自己用 readdirSync 解析（不引入 npm 依赖）。
function resolveFilePattern(pattern) {
  if (!pattern || !/[*?]/.test(pattern)) return pattern;
  const dir = path.dirname(pattern);
  if (!fs.existsSync(dir)) return '';
  const base = path.basename(pattern);
  const escaped = base.split(/([*?])/).map((s) =>
    s === '*' ? '.*' : s === '?' ? '.' : s.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  ).join('');
  const re = new RegExp(`^${escaped}$`);
  const matches = fs.readdirSync(dir).filter((n) => re.test(n)).sort();
  if (matches.length > 1) console.log(`[atomgit] 通配符命中多个文件，取最后一个：${matches.join(', ')}`);
  return matches.length ? path.join(dir, matches[matches.length - 1]) : '';
}

async function readTokenFromStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function describeCandidate(c) {
  if (c.kind === 'query') return `query ${c.name}`;
  if (c.name === 'Authorization') return 'header Authorization(Bearer)';
  return `header ${c.name}`;
}

function applyAuth(url, headers, cand) {
  const h = { ...(headers || {}) };
  let u = url;
  if (cand.kind === 'header') {
    h[cand.name] = cand.value;
  } else {
    const sep = u.includes('?') ? '&' : '?';
    u = `${u}${sep}${encodeURIComponent(cand.name)}=${encodeURIComponent(cand.value)}`;
  }
  return { url: u, headers: h };
}

function makeError(message, exitCode = 1) {
  const e = new Error(message);
  e.exitCode = exitCode;
  return e;
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return {}; }
}

// 消费 planAssetActions 的计划并执行 HTTP。http 客户端可注入，便于零网络端到端单测。
//   apiFetch：已应用认证协商（PRIVATE-TOKEN 等）的 API 客户端，承担 DELETE + upload_url GET；
//   rawFetch：裸 fetch，承担 OBS PUT 与 sha256 下载回验（不能带 AtomGit 认证头）。
// 关键防线：action==='replace' 必须先 DELETE 同名旧附件，否则 PUT 返回成功但下载仍是旧字节。
// 这里的错误文案/步骤编号与旧的内联循环逐字一致，不改变退出码契约。
export async function syncReleaseAssets({
  apiFetch,
  rawFetch,
  api,
  web,
  repo,
  tag,
  actions,
  verifySha256 = true,
  readFile = (p) => fs.readFileSync(p),
  onStep = () => {},
}) {
  const results = [];
  const tagSegment = encodeURIComponent(tag);
  const releaseBase = `${api}/repos/${repo}/releases`;

  for (let i = 0; i < actions.length; i++) {
    const item = actions[i];
    const step = 3 + i;
    onStep(step, `${item.action === 'replace' ? '替换' : '新增'}附件`, item.name);

    const failApi = async (res, action, target) => {
      let text = '';
      try { text = await res.text(); } catch { /* ignore */ }
      const cls = classifyApiError(res.status, text);
      throw makeError(`step ${step} ${action} ${target} 失败：HTTP ${res.status} ${cls.message}`);
    };

    if (item.action === 'replace') {
      const delUrl = `${releaseBase}/${tagSegment}/attach_files/${encodeURIComponent(String(item.assetId))}`;
      const delRes = await apiFetch(delUrl, { method: 'DELETE' });
      if (!delRes.ok) await failApi(delRes, `删除同名旧附件(${item.assetId})`, item.name);
    }

    const uploadUrlRes = await apiFetch(
      `${releaseBase}/${tagSegment}/upload_url?file_name=${encodeURIComponent(item.name)}`);
    if (!uploadUrlRes.ok) await failApi(uploadUrlRes, '获取 upload_url', item.name);
    const payload = await readJson(uploadUrlRes);
    const upload = payload.data && (payload.data.url || payload.data.headers) ? payload.data : payload;
    if (!upload || !upload.url || !upload.headers) {
      throw makeError(`step ${step} upload_url 响应缺少 url/headers：${item.name}`);
    }

    const bytes = readFile(item.file);
    const putRes = await rawFetch(upload.url, {
      method: 'PUT', headers: upload.headers, body: bytes,
    });
    if (!putRes.ok) {
      let text = '';
      try { text = await putRes.text(); } catch { /* ignore */ }
      const cls = classifyApiError(putRes.status, text);
      throw makeError(`step ${step} PUT 上传附件 ${item.name} 失败：HTTP ${putRes.status} ${cls.message}`);
    }

    if (verifySha256) {
      const dlUrl = buildAssetDownloadUrl({ web, repo, tag, fileName: item.name });
      const dlRes = await rawFetch(dlUrl);
      if (!dlRes.ok) {
        const cls = classifyApiError(dlRes.status, '');
        throw makeError(`step ${step} 下载回验 ${item.name} 失败：HTTP ${dlRes.status} ${cls.message}`);
      }
      const downloaded = Buffer.from(await dlRes.arrayBuffer());
      const expected = crypto.createHash('sha256').update(bytes).digest('hex');
      const actual = crypto.createHash('sha256').update(downloaded).digest('hex');
      if (actual !== expected) {
        throw makeError(`step ${step} sha256 回验不一致：${item.name} 期望 ${expected}，实际 ${actual}` +
          '（疑为同名旧附件覆盖未生效，重跑会强制 DELETE 后重传）');
      }
    }
    results.push(item);
  }
  return results;
}

// 模块级状态：失败时由顶层 catch 打印「已完成步骤 + 缺失文件清单 + 幂等重跑提示」。
const state = { step: 0, total: 6, completed: [], missing: [], token: '' };

async function main() {
  const argv = process.argv.slice(2);
  const env = process.env;
  const opts = {
    repo: readArg(argv, 'repo') || env.ATOMGIT_REPO || '',
    tag: readArg(argv, 'tag') || env.TAG || '',
    exe: resolveFilePattern(readArg(argv, 'exe')),
    sig: resolveFilePattern(readArg(argv, 'sig')),
    latestJson: resolveFilePattern(readArg(argv, 'latest-json')),
    api: String(env.ATOMGIT_API || DEFAULT_API).replace(/\/+$/, ''),
    web: String(env.ATOMGIT_WEB || DEFAULT_WEB).replace(/\/+$/, ''),
    required: env.ATOMGIT_REQUIRED || '',
    verifySha256: env.ATOMGIT_VERIFY_SHA256 !== '0',
    dryRun: argv.includes('--dry-run'),
  };

  // token 只来自 env 或 stdin，绝不读 argv。
  let token = env.ATOMGIT_TOKEN || '';
  if (!token && argv.includes('--token-stdin')) token = await readTokenFromStdin();
  token = token.trim();
  state.token = token;

  const desired = [
    opts.exe && { file: opts.exe, name: path.basename(opts.exe) },
    opts.sig && { file: opts.sig, name: path.basename(opts.sig) },
    opts.latestJson && { file: opts.latestJson, name: latestAssetName(opts.latestJson) },
  ].filter(Boolean);
  state.missing = desired.map((d) => d.name);

  const logStep = (n, action, target) => console.log(`[atomgit] step ${n}/${state.total} ${action} ${target}`);

  if (opts.dryRun) {
    console.log('[atomgit] dry-run（不联网、不写远端）');
    console.log(`[atomgit] repo=${opts.repo} tag=${opts.tag} api=${opts.api} web=${opts.web}`);
    console.log(`[atomgit] 认证候选顺序：${buildAuthCandidates('***').map(describeCandidate).join(' → ')}`);
    console.log(`[atomgit] release body=${JSON.stringify(buildReleaseBody({
      tag: opts.tag, name: opts.tag, body: `Release ${opts.tag}`, releaseStatus: 'latest',
    }))}`);
    console.log(`[atomgit] 附件计划=${JSON.stringify(planAssetActions([], desired))}`);
    console.log(`[atomgit] 下载 URL=${desired.map((d) => buildAssetDownloadUrl({
      web: opts.web, repo: opts.repo, tag: opts.tag, fileName: d.name,
    })).join('\n[atomgit]            ')}`);
    return;
  }

  // 参数/文件缺失 → exit 2
  const missingArgs = [];
  if (!opts.repo) missingArgs.push('--repo / ATOMGIT_REPO');
  if (!opts.tag) missingArgs.push('--tag / TAG');
  if (!opts.exe || !fs.existsSync(opts.exe)) missingArgs.push(`--exe（${opts.exe || '未解析到文件'}）`);
  if (!opts.sig || !fs.existsSync(opts.sig)) missingArgs.push(`--sig（${opts.sig || '未解析到文件'}）`);
  if (!opts.latestJson || !fs.existsSync(opts.latestJson)) missingArgs.push(`--latest-json（${opts.latestJson || '未解析到文件'}）`);
  if (missingArgs.length) {
    throw makeError(`参数/文件缺失：${missingArgs.join('、')}`, 2);
  }

  if (shouldSkipPublish({ token, required: opts.required })) {
    console.log('[atomgit] warning：未提供 ATOMGIT_TOKEN 且 ATOMGIT_REQUIRED!=1，跳过 AtomGit 同步（exit 0）。');
    return;
  }
  if (!token && String(opts.required) === '1') {
    throw makeError('ATOMGIT_REQUIRED=1 但缺少 ATOMGIT_TOKEN（可用 --token-stdin 从标准输入提供）', 1);
  }

  let active = null;
  let loggedAuth = false;
  async function apiFetch(url, init = {}) {
    const candidates = buildAuthCandidates(token);
    const ordered = active ? [active, ...candidates.filter((c) => c !== active)] : candidates;
    let last = null;
    for (const cand of ordered) {
      const applied = applyAuth(url, init.headers, cand);
      let res;
      try {
        res = await fetch(applied.url, { ...init, headers: applied.headers });
      } catch (e) {
        last = e;
        continue;
      }
      if (res.status === 401) {
        last = makeError(classifyApiError(401, '').message + `（方式：${describeCandidate(cand)}）`);
        last.status = 401;
        continue;
      }
      // 403 = token 有效但 scope 不足，换候选无意义，交给上层报 scope 清单。
      active = cand;
      if (!loggedAuth) {
        console.log(`[atomgit] 认证命中：${describeCandidate(cand)}`);
        loggedAuth = true;
      }
      return res;
    }
    throw last || makeError('所有认证候选均失败');
  }

  async function assertOk(res, action, target) {
    if (res.ok) return;
    let text = '';
    try { text = await res.text(); } catch { /* ignore */ }
    const cls = classifyApiError(res.status, text);
    throw makeError(`step ${state.step} ${action} ${target} 失败：HTTP ${res.status} ${cls.message}`);
  }

  const tagSegment = encodeURIComponent(opts.tag);
  const releaseUrl = `${opts.api}/repos/${opts.repo}/releases`;
  const byTagUrl = `${releaseUrl}/tags/${tagSegment}`;
  const byTagFallbackUrl = `${releaseUrl}/${tagSegment}`;

  // step 1：查重（两条路径都试）
  state.step = 1;
  logStep(1, '查询已有 Release', opts.tag);
  let existing = null;
  let assets = [];
  let res = await apiFetch(byTagUrl);
  if (res.status === 200) {
    existing = await readJson(res);
    assets = existing.assets || [];
  } else if (res.status === 404) {
    res = await apiFetch(byTagFallbackUrl);
    if (res.status === 200) {
      existing = await readJson(res);
      assets = existing.assets || [];
    } else if (res.status !== 404) {
      await assertOk(res, '回退查询 Release', byTagFallbackUrl);
    }
  } else {
    await assertOk(res, '查询 Release', byTagUrl);
  }
  state.completed.push(`1 查询(${existing ? '已存在' : '不存在'})`);

  // step 2：创建 / 更新，共用同一全量 body
  state.step = 2;
  const fullBody = buildReleaseBody({
    tag: opts.tag, name: opts.tag, body: `Release ${opts.tag}`, releaseStatus: 'latest',
  });
  logStep(2, existing ? '更新 Release(全量 PATCH)' : '创建 Release(POST)', opts.tag);
  res = await apiFetch(existing ? byTagFallbackUrl : releaseUrl, {
    method: existing ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fullBody),
  });
  await assertOk(res, existing ? '更新 Release' : '创建 Release', opts.tag);
  state.completed.push(`2 ${existing ? '更新' : '创建'}Release`);

  // step 3~5：逐个附件（先删同名旧件 → 取 upload_url → PUT → sha256 回验）
  // 执行逻辑抽到 syncReleaseAssets，可注入 http 客户端做零网络端到端断言。
  const uploaded = await syncReleaseAssets({
    apiFetch,
    rawFetch: fetch,
    api: opts.api,
    web: opts.web,
    repo: opts.repo,
    tag: opts.tag,
    actions: planAssetActions(assets, desired),
    verifySha256: opts.verifySha256,
    onStep: (n, action, target) => { state.step = n; logStep(n, action, target); },
  });
  for (const item of uploaded) {
    state.missing = state.missing.filter((n) => n !== item.name);
    state.completed.push(`3-5 上传${item.name}`);
  }

  // step 6：兜底再 PATCH 一次 release_status='latest'（POST 不会自动标记最新发行版）
  state.step = 6;
  logStep(6, '标记最新发行版(latest)', opts.tag);
  res = await apiFetch(byTagFallbackUrl, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fullBody),
  });
  await assertOk(res, '标记 latest', opts.tag);
  state.completed.push('6 标记latest');

  console.log(`[atomgit] 完成：${state.completed.join(' → ')}`);
  console.log(`[atomgit] Release 地址：${opts.web}/${opts.repo}/releases/tag/${tagSegment}`);
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    await main();
  } catch (err) {
    const msg = String((err && err.message) || err || '未知错误');
    const sanitized = state.token ? msg.split(state.token).join('***') : msg;
    console.error(`[atomgit] 失败：${sanitized}`);
    console.error(`[atomgit] 已完成步骤：${state.completed.join(' → ') || '(无)'}`);
    console.error(`[atomgit] 缺失文件清单：${state.missing.join(', ') || '(无)'}`);
    console.error('[atomgit] 修复后重跑同一命令即可幂等补齐：会删除同名旧附件并重传，不会重复建 Release。');
    process.exit(err && err.exitCode === 2 ? 2 : 1);
  }
}
