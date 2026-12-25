// 在隐藏控制台里运行 cargo（测试/检查等），避免自动化宿主（无控制台）下
// 每个 rustc/gcc/cc1 子进程各自申请新控制台 → 弹出/残留几百个 Windows Terminal 窗口。
//
// 背景：宿主 bash 没有控制台时直接跑 `cargo test`，cargo 并行编译的每个 console 子进程
// 都会新开一个控制台窗口（Win11 默认终端为 Windows Terminal 时委派成
// `OpenConsole.exe -Embedding` + `conhost.exe` 成对，几百个会话结束后宿主不一定退出）。
// 2026-12-22、2026-12-25 两次实测残留 300+ 对，把机器拖死。
//
// 用法：
//   node scripts/run-cargo-hidden.mjs test --release
//   node scripts/run-cargo-hidden.mjs test --release test_classify_download_error
//   npm run cargo:test
//
// 注意：env 必须复用 build-installer.mjs 的 buildEnv()（集合与构建时一致），
// 否则 cc crate 的 rerun-if-env-changed 会触发全部依赖全量重编（耗时数分钟）。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { buildEnv, ROOT } from './build-installer.mjs';

const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法: node scripts/run-cargo-hidden.mjs <cargo 子命令及参数，如 test --release>');
  process.exit(2);
}

const res = spawnSync('cargo.exe', args, {
  cwd: path.join(ROOT, 'src-tauri'),
  env: buildEnv(),
  stdio: 'inherit',
  // 关键：给顶层 cargo 一个隐藏控制台，所有后代（rustc/gcc/as/ld...）继承它，
  // 不再各自申请新控制台窗口。
  windowsHide: true,
});
process.exit(res.status ?? 1);
