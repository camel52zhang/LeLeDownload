// 构建后把 nsis 产物重命名为 LeLeDownload_v<显示串>_x64-setup.exe(+.sig)。
// 由 `npm run tauri:build` 在 tauri build 后自动调用。
//
// 显示串来源（2026-12-02 起）：
//   - 首选 src/version.ts 的 APP_VERSION（set-version.mjs 写入，如 26.12.02 / 26.12.0202）；
//   - 兜底：从 tauri.conf.json 的 semver 反推（26.12.202 → 日=2、序号=2 → 26.12.0202）。
// 不再按当天日期直接推导文件名——早期踩过「同日第二版被按日期改名覆盖第一版」的坑
// （2026-11-11：26.11.12 的包被改成 v26.11.11）。
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// 从 src/version.ts 读显示串（单一事实源，由 set-version.mjs 写入）。
// 可选传入 tsText 便于单测喂入内容；格式非法（如 APP_VERSION='garbage'）返回 '' 走 semver 兜底。
export function readDisplayFromVersionTs(tsText) {
  try {
    const ts = tsText !== undefined ? tsText : fs.readFileSync(path.join(root, 'src/version.ts'), 'utf8');
    const m = ts.match(/APP_VERSION\s*=\s*'([^']+)'/);
    if (m && /^\d{2}\.\d{2}\.\d{2}(\d{2})?$/.test(m[1])) return m[1];
  } catch (_) { /* 文件缺失/格式异常 → 走 semver 兜底 */ }
  return '';
}

// 兜底：从 semver（YY.M.(DD*100+seq)）反推出显示串。
function displayFromSemver(version) {
  const parts = String(version).split('.');
  if (parts.length !== 3) return '';
  const [yy, mm, patchStr] = parts;
  const patch = parseInt(patchStr, 10);
  if (!Number.isInteger(patch) || patch < 100) return '';
  const d = Math.floor(patch / 100);
  const seq = patch % 100;
  if (d < 1 || d > 31 || seq < 1 || seq > 99) return '';
  const dd = String(d).padStart(2, '0');
  const mm2 = String(parseInt(mm, 10)).padStart(2, '0');
  return `${yy}.${mm2}.${dd}` + (seq === 1 ? '' : String(seq).padStart(2, '0'));
}

function main() {
  const nsisDir = path.join(root, 'src-tauri/target/release/bundle/nsis');
  const tauriConf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
  const display = readDisplayFromVersionTs() || displayFromSemver(tauriConf.version);
  if (!display) {
    console.error(`[post-build] 无法解析版本号（version.ts / tauri.conf.json version=${tauriConf.version}）`);
    process.exit(1);
  }
  const newName = `LeLeDownload_v${display}_x64-setup.exe`;
  console.log(`[post-build] semver=${tauriConf.version} display=v${display} -> ${newName}`);

  if (!fs.existsSync(nsisDir)) {
    console.log('[post-build] nsis dir not found, skip');
    return;
  }

  const files = fs.readdirSync(nsisDir);
  const exe = files.find(f => f.startsWith('LeLeDownload_') && !f.startsWith('LeLeDownload_v') && f.endsWith('_x64-setup.exe'));
  const sig = files.find(f => f.startsWith('LeLeDownload_') && !f.startsWith('LeLeDownload_v') && f.endsWith('_x64-setup.exe.sig'));

  if (exe && exe !== newName) {
    // 防覆盖护栏：目标已存在说明「当日同序号」的包已发过（最典型：忘了传 --seq，
    // 无参 set-version 又算出当日首包）。Windows 下 renameSync 会静默覆盖已发版安装包，
    // 且 semver 不递增 → updater 无感知。这里直接拒绝，逼出 --seq 再出包。
    const targetPath = path.join(nsisDir, newName);
    if (fs.existsSync(targetPath)) {
      console.error(`[post-build] 拒绝覆盖：${newName} 已存在（当日该序号已出过包）。`);
      console.error('[post-build] 同日再次出包请先执行：node scripts/set-version.mjs --seq N（N=2/3/4...）');
      console.error(`[post-build] 本次新产物仍在：${exe}`);
      process.exit(1);
    }
    fs.renameSync(path.join(nsisDir, exe), targetPath);
    console.log(`[post-build] ${exe} -> ${newName}`);
  } else if (exe === newName) {
    console.log(`[post-build] already named ${newName}`);
  }
  if (sig && sig !== newName + '.sig') {
    fs.renameSync(path.join(nsisDir, sig), path.join(nsisDir, newName + '.sig'));
    console.log(`[post-build] ${sig} -> ${newName}.sig`);
  }
  console.log('[post-build] done');
}

// 仅在作为 CLI 直接执行时跑 main；被 import 时只导出 readDisplayFromVersionTs 供单测。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
