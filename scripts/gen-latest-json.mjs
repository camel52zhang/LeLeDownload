// CI 专用：构建后生成 latest.json 供 updater 检查更新。
// 版本来源（单一事实源，不再按当天日期推导）：
//   - display: src/version.ts 的 APP_VERSION（如 26.12.02 / 26.12.0202）
//   - semver:  src-tauri/tauri.conf.json 的 version（如 26.12.201 / 26.12.202）
// 由 GitHub Actions 在构建（tauri build + post-build）后调用。
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// 纯函数：从 semver（YY.M.(DD*100+seq)）反推显示串，用于一致性校验。
// patch = DD*100 + 当日序号；seq=1（首包）不带后缀，seq>=2 追加两位序号。
// 格式非法 / 无法反推时返回 ''。
export function displayFromSemver(semver) {
  const parts = String(semver).split('.');
  if (parts.length !== 3) return '';
  const [yy, mm, patchStr] = parts;
  const patch = parseInt(patchStr, 10);
  if (!/^\d{2}$/.test(yy)) return '';
  if (!Number.isInteger(patch) || patch < 100) return '';
  const d = Math.floor(patch / 100);
  const seq = patch % 100;
  if (d < 1 || d > 31 || seq < 1 || seq > 99) return '';
  const mi = parseInt(mm, 10);
  if (!Number.isInteger(mi) || mi < 1 || mi > 12) return '';
  const dd = String(d).padStart(2, '0');
  const mm2 = String(mi).padStart(2, '0');
  return `${yy}.${mm2}.${dd}` + (seq === 1 ? '' : String(seq).padStart(2, '0'));
}

// 纯函数：构造 latest.json 对象。
// version 必须是 semver（Tauri updater 用它做 semver.gt 比对）；
// exe 名必须用 display（同日多次出包靠显示串区分，如 v26.12.0202）。
// baseUrl 可选：默认 https://github.com/${repo}，保持既有输出字节不变；
// 传 https://atomgit.com/<owner>/<repo> 时只改 url，version/signature/pub_date 完全一致。
export function buildLatest({ semver, display, tag, repo, sig, now = new Date(), baseUrl }) {
  const exe = `LeLeDownload_v${display}_x64-setup.exe`;
  const downloadBase = String(baseUrl || `https://github.com/${repo}`).replace(/\/+$/, '');
  return {
    version: semver,
    notes: `Release ${tag}`,
    pub_date: now.toISOString(),
    platforms: {
      'windows-x86_64': {
        signature: sig,
        url: `${downloadBase}/releases/download/${tag}/${exe}`,
      },
    },
  };
}

// 纯函数：校验 tag 与版本戳 display 一致，拦截「本地忘 commit 版本戳就打 tag」导致的静默漂移。
// tag 为空或非 v 前缀（workflow_dispatch 手动触发时 GITHUB_REF_NAME 是分支名）→ 跳过校验。
export function assertTagMatchesDisplay(tag, display) {
  if (!tag || !tag.startsWith('v')) return;
  if (tag === `v${display}`) return;
  throw new Error(`tag=${tag} 与版本戳 display=${display} 不一致，是否在本地 commit 版本戳前就打了 tag？`);
}

// 纯函数：从两份文件文本里解析并交叉校验（display, semver）。
// 抽出来是为了让「一致性校验」本身可被单测直接执行 —— 只测纯函数 displayFromSemver
// 时，把 main() 里的 if 判断整段删掉单测依然全绿（历史盲区）。
// 入参为文本而非路径，便于测试注入；解析失败一律抛错。
export function resolveVersionPair({ versionTsText, tauriConfText }) {
  const m = String(versionTsText || '').match(/APP_VERSION\s*=\s*'([^']+)'/);
  const display = m ? m[1] : '';
  if (!display) {
    throw new Error('src/version.ts 未找到 APP_VERSION');
  }
  const semver = JSON.parse(String(tauriConfText || '{}')).version;
  if (!semver) {
    throw new Error('src-tauri/tauri.conf.json 未找到 version');
  }

  // 一致性校验：semver 反推的显示串必须与 version.ts 完全一致。
  // 否则 latest.json 的 version 会与实际包错配（历史上 26.12.2 vs 26.12.202 导致 updater 永不提示更新）。
  const expected = displayFromSemver(semver);
  if (expected !== display) {
    throw new Error(`版本错配：tauri.conf.json version=${semver} 反推 display=${expected || '(无法反推)'}，` +
      `但 src/version.ts display=${display}`);
  }
  return { display, semver };
}

// 纯函数：从 argv 里取 --name <value> / --name=<value>，不依赖外部解析库。
export function readCliArg(argv, name) {
  const flag = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return '';
}

function main() {
  // 显示串来自 src/version.ts（set-version.mjs 写入）；semver 来自 tauri.conf.json。
  const { display, semver } = resolveVersionPair({
    versionTsText: fs.readFileSync(path.join(root, 'src/version.ts'), 'utf8'),
    tauriConfText: fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'),
  });

  // tag 校验：拦截本地忘 commit 版本戳就打 tag 的静默漂移（tag 标 v26.12.0202 但 commit 里还是首包戳）。
  // 沿用外层 try/catch → exit(1)，让 CI 直接失败而非产出永不提示更新的包。
  assertTagMatchesDisplay(process.env.GITHUB_REF_NAME || '', display);

  const exe = `LeLeDownload_v${display}_x64-setup.exe`;
  const sigPath = path.join(root, 'src-tauri/target/release/bundle/nsis', `${exe}.sig`);
  const sig = fs.readFileSync(sigPath, 'utf8').trim();
  const refName = process.env.GITHUB_REF_NAME || '';
  const tag = refName.startsWith('v') ? refName : `v${display}`;
  const repo = process.env.GITHUB_REPOSITORY || 'OWNER/REPO';

  // 同一 now/sig/tag 复用到两个文件，保证只有 url 不同（字节级一致的其他字段）。
  const now = new Date();
  const latest = buildLatest({ semver, display, tag, repo, sig, now });
  fs.writeFileSync(path.join(root, 'latest.json'), JSON.stringify(latest, null, 2));
  console.log(JSON.stringify(latest, null, 2));

  // 可选：--atomgit-repo <owner/repo> 时额外产出 AtomGit 镜像版 latest.json。
  // 不传则完全不生成该文件，原有行为与输出字节保持不变。
  const atomgitRepo = readCliArg(process.argv.slice(2), 'atomgit-repo').replace(/^\/+|\/+$/g, '');
  if (atomgitRepo) {
    const atomgitLatest = buildLatest({
      semver, display, tag, repo, sig, now,
      baseUrl: `https://atomgit.com/${atomgitRepo}`,
    });
    fs.writeFileSync(path.join(root, 'latest.atomgit.json'), JSON.stringify(atomgitLatest, null, 2));
    console.log(JSON.stringify(atomgitLatest, null, 2));
  }

  // 把 tag 写入 GITHUB_ENV，供后续 release 步骤用 tag_name 关联（两个文件共享同一 tag）
  if (process.env.GITHUB_ENV) {
    fs.appendFileSync(process.env.GITHUB_ENV, `TAG=${tag}\n`);
  }
}

// 仅在作为 CLI 直接执行时跑 main；被 import 时只导出纯函数供单测。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`[gen-latest-json] ${err.message}`);
    process.exit(1);
  }
}
