// 构建前写入版本号配置（2026-12-02 起的新方案）。
//
// 目标：一天多次出包时文件名能区分先后，且 semver 合法、单调（自动更新可正确比对）。
//
//   当日首包        → 显示 v26.12.02      semver 26.12.201
//   当日第 2 次出包  → 显示 v26.12.0202    semver 26.12.202
//   当日第 3 次出包  → 显示 v26.12.0203    semver 26.12.203
//   当日第 4 次出包  → 显示 v26.12.0204    semver 26.12.204
//   次日首包        → 显示 v26.12.03      semver 26.12.301
//
// 编码规则：semver patch = DD * 100 + occurrence（occurrence 为当日第几次出包，1=首包）。
//   - 无前导零，符合 SemVer 规范（旧方案 .0202 直接当 semver 会被 Rust semver 库判非法）；
//   - 同日严格单调 201 < 202 < 203 < 204，跨日单调 204 < 301，Tauri updater 可正确比对。
//
// 用法：
//   node scripts/set-version.mjs          # 当日首包
//   node scripts/set-version.mjs --seq 2  # 当日第 2 次出包（--seq 3 / 4 ... 依次类推）
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// 纯函数：给定年月日（yy 两位、mm/dd 可带前导零）与当日出包序号，算出 semver 与显示串。
// occurrence: 1 = 当日首包（显示串不带后缀），2..99 = 当日第 N 次（显示串追加两位序号）。
export function computeVersionInfo(yy, mm, dd, occurrence) {
  const n = Number(occurrence);
  if (!Number.isInteger(n) || n < 1 || n > 99) {
    throw new Error(`[set-version] 出包序号须为 1-99 的整数，收到：${occurrence}`);
  }
  const y = String(yy);
  const m = String(mm).padStart(2, '0');
  const d = String(dd).padStart(2, '0');
  const mi = parseInt(m, 10);
  const di = parseInt(d, 10);
  if (!/^\d{2}$/.test(y) || mi < 1 || mi > 12 || di < 1 || di > 31) {
    throw new Error(`[set-version] 非法日期：${y}.${m}.${d}`);
  }
  // semver patch = 日 * 100 + 出包序号。均无前导零，且严格单调。
  const patch = di * 100 + n;
  const semver = `${y}.${mi}.${patch}`;
  // 显示串 = 年.月.日，同日第 N 次（N>=2）追加两位序号。
  const display = `${y}.${m}.${d}` + (n === 1 ? '' : String(n).padStart(2, '0'));
  return { semver, display, patch, occurrence: n };
}

// 把版本信息写入四件套 + Cargo.lock（原 Cargo.lock 靠手动同步，现纳入脚本避免遗漏）。
export function writeVersionFiles(info) {
  // tauri.conf.json
  const tauriConfPath = path.join(root, 'src-tauri/tauri.conf.json');
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
  tauriConf.version = info.semver;
  fs.writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 4));

  // Cargo.toml（只替换 [package] 下的 version 行）
  const cargoPath = path.join(root, 'src-tauri/Cargo.toml');
  const cargo = fs.readFileSync(cargoPath, 'utf8');
  fs.writeFileSync(cargoPath, cargo.replace(/^version = ".*"/m, `version = "${info.semver}"`));

  // Cargo.lock（只替换 lele_download 自身那一条，绝不碰依赖）
  const lockPath = path.join(root, 'src-tauri/Cargo.lock');
  const lock = fs.readFileSync(lockPath, 'utf8');
  const lockRe = /(\[\[package\]\]\nname = "lele_download"\nversion = ")[^"]+(")/;
  if (!lockRe.test(lock)) throw new Error('[set-version] Cargo.lock 未找到 lele_download 条目');
  fs.writeFileSync(lockPath, lock.replace(lockRe, `$1${info.semver}$2`));

  // package.json
  const pkgPath = path.join(root, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = info.semver;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

  // src/version.ts（App 界面显示用 —— 显示串，不是 semver）
  const versionTsPath = path.join(root, 'src/version.ts');
  fs.writeFileSync(versionTsPath,
    `// 应用版本号：yy.mm.dd 格式；同日多次出包追加两位序号（如 26.12.0202 = 12月2日第2次出包）。\n` +
    `// semver 见 tauri.conf.json（YY.M.(DD*100+序号)），由 scripts/set-version.mjs 自动写入。\n` +
    `export const APP_VERSION = '${info.display}'\n`);
}

function main() {
  const args = process.argv.slice(2);
  let occurrence = 1;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--seq') {
      occurrence = args[i + 1];
      i++;
      if (occurrence === undefined) {
        throw new Error('[set-version] --seq 后需跟序号（2=当日第2次，3=第3次，依此类推）');
      }
    } else {
      throw new Error(`[set-version] 未知参数：${args[i]}（用法：无参=当日首包，--seq N=当日第N次）`);
    }
  }
  const now = new Date();
  const yy = String(now.getFullYear()).slice(2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const info = computeVersionInfo(yy, mm, dd, occurrence);
  console.log(`[set-version] date=${yy}.${mm}.${dd} seq=${info.occurrence}`);
  console.log(`[set-version] semver=${info.semver}  display=v${info.display}`);
  writeVersionFiles(info);
  console.log('[set-version] done（tauri.conf.json / Cargo.toml / Cargo.lock / package.json / src/version.ts）');
}

// 仅在作为 CLI 直接执行时跑 main；被 import 时只导出纯函数供单测。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
