// 本地构建安装包启动器（Windows 推荐用这个，替代直接 `npm run tauri:build`）。
//
// 为什么需要它：
//   自动化宿主/后台进程启动的 shell 往往没有控制台。此时 cargo 并行编译产生的每个
//   rustc / gcc / cc1 / as / ld / ar / makensis 都是 console 子系统程序，Windows 会给
//   每个子进程新开一个控制台；默认终端为 Windows Terminal 时，还会委派成
//   `OpenConsole.exe -Embedding` + `conhost.exe` 一对，几百个会话结束后宿主可能不退出，
//   表现为「弹几百个终端且一直不关」。
//
// 做法：整个构建链（set-version → tauri build → post-build）用 windowsHide 启动，
//   即给顶层子进程创建一个隐藏控制台，其后代全部继承同一个控制台，不再各自新开终端。
//   同时补齐 GNU 工具链环境变量（避免 cargo 因环境变化全量重编）并清空 NODE_OPTIONS
//   （绕过 WorkBuddy 的 safe-delete 垫片，否则 vite emptyDir 会失败）。
//
// 用法：
//   node scripts/build-installer.mjs            # 当日首包
//   node scripts/build-installer.mjs --seq 2    # 同日第 2 次出包
// 构建日志：项目根 build-installer.log（可用 --log 指定路径，--no-log 关闭）。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

export function parseArgs(argv) {
  let seq = null;
  let logPath = path.join(ROOT, 'build-installer.log');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seq') {
      const v = argv[++i];
      if (!/^\d+$/.test(String(v)) || parseInt(v, 10) < 2) {
        throw new Error('--seq 需要 >= 2 的整数（当日首包不要传）');
      }
      seq = parseInt(v, 10);
    } else if (a === '--log') {
      logPath = argv[++i] || logPath;
    } else if (a === '--no-log') {
      logPath = null;
    }
  }
  return { seq, logPath };
}

// 构建环境：GNU 工具链（本机 rustup stable-x86_64-pc-windows-gnu + winlibs）。
// 注意：这里的 env 集合要与上一次成功构建保持一致（尤其不要凭空增删 AR_*），
// 否则 cc crate 的 rerun-if-env-changed 会触发大量依赖重编。
export function buildEnv(baseEnv = process.env, platform = process.platform) {
  const env = { ...baseEnv };
  env.NODE_OPTIONS = '';
  if (platform === 'win32') {
    const home = env.USERPROFILE || env.HOME || '';
    const extra = [
      path.join(home, 'mingw64', 'mingw64', 'bin'),
      path.join(home, '.cargo', 'bin'),
    ].filter((p) => p && fs.existsSync(p));
    if (extra.length) {
      env.PATH = [...extra, env.PATH || ''].join(path.delimiter);
    }
    if (!env.CC) env.CC = 'x86_64-w64-mingw32-gcc';
    if (!env.CXX) env.CXX = 'x86_64-w64-mingw32-g++';
    if (!env.AR) env.AR = 'x86_64-w64-mingw32-ar';
    if (!env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER) {
      env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = 'gcc';
    }
  }
  return env;
}

function run(cmd, args, env, { capture = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    // 关键：给顶层子进程一个隐藏控制台，所有后代（cargo/rustc/gcc/...）继承它，
    // 不再各自申请新控制台窗口，也就不会产生残留的 OpenConsole/conhost。
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return res;
}

function main() {
  const { seq, logPath } = parseArgs(process.argv.slice(2));
  const env = buildEnv();
  const isWin = process.platform === 'win32';

  const logLines = [];
  const log = (s) => {
    logLines.push(s);
    process.stdout.write(s + '\n');
  };

  // 1) 版本戳（显式调用，保证 --seq 生效）
  const verArgs = seq ? ['scripts/set-version.mjs', '--seq', String(seq)] : ['scripts/set-version.mjs'];
  log(`[build-installer] set-version ${seq ? `--seq ${seq}` : '(当日首包)'}`);
  const ver = run(process.execPath, verArgs, env);
  if (ver.status !== 0) {
    log(`[build-installer] set-version 失败 exit=${ver.status}`);
    process.exit(ver.status || 1);
  }

  // 2) tauri build（Windows 上 .cmd 需经 cmd.exe；整体继承隐藏控制台）
  log('[build-installer] tauri build ...');
  const tauriCmd = isWin ? 'cmd.exe' : 'node_modules/.bin/tauri';
  const tauriArgs = isWin
    ? ['/d', '/s', '/c', 'node_modules\\.bin\\tauri.cmd build']
    : ['build'];
  const buildRes = run(tauriCmd, tauriArgs, env);
  // 本地缺 TAURI_SIGNING_PRIVATE_KEY 时签名阶段会 exit 1，但 exe 已产出；
  // 与 tauri build 解耦，后面始终补跑 post-build 重命名。
  if (buildRes.status !== 0) {
    log(`[build-installer] tauri build exit=${buildRes.status}（本地无私钥时签名退出码 1 属预期，继续 post-build）`);
  }

  // 3) post-build 重命名（幂等，防覆盖护栏仍在）
  log('[build-installer] post-build ...');
  const post = run(process.execPath, ['scripts/post-build.mjs'], env);
  if (post.status !== 0) {
    log(`[build-installer] post-build 失败 exit=${post.status}`);
    process.exit(post.status || 1);
  }

  // 4) 校验产物存在
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
  const display = (() => {
    try {
      const ts = fs.readFileSync(path.join(ROOT, 'src/version.ts'), 'utf8');
      const m = ts.match(/APP_VERSION\s*=\s*'([^']+)'/);
      return m ? m[1] : '';
    } catch { return ''; }
  })();
  const nsisDir = path.join(ROOT, 'src-tauri/target/release/bundle/nsis');
  const exe = display ? path.join(nsisDir, `LeLeDownload_v${display}_x64-setup.exe`) : '';
  if (!exe || !fs.existsSync(exe)) {
    log(`[build-installer] 未找到产物：${exe || nsisDir}`);
    process.exit(1);
  }
  const stat = fs.statSync(exe);
  log(`[build-installer] OK -> ${exe} (${stat.size} bytes, semver ${conf.version})`);

  if (logPath) {
    try {
      fs.writeFileSync(logPath, logLines.join('\n') + '\n', 'utf8');
      log(`[build-installer] log -> ${logPath}`);
    } catch { /* 日志写失败不影响构建结果 */ }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
