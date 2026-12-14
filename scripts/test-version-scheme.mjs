// 版本编号方案回归测试（node --test scripts/test-version-scheme.mjs）
// 直接 import set-version.mjs 的纯函数，验证同日多次出包的显示串/semver 编码。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeVersionInfo } from './set-version.mjs';
import {
  buildLatest,
  displayFromSemver as displayFromSemverGen,
  assertTagMatchesDisplay,
  resolveVersionPair,
} from './gen-latest-json.mjs';
import { readDisplayFromVersionTs } from './post-build.mjs';

// 反推函数（与 post-build.mjs 的 displayFromSemver 同逻辑，独立实现做交叉验证）
function displayFromSemver(version) {
  const [yy, mm, patchStr] = String(version).split('.');
  const patch = parseInt(patchStr, 10);
  const d = Math.floor(patch / 100);
  const seq = patch % 100;
  return `${yy}.${String(parseInt(mm, 10)).padStart(2, '0')}.${String(d).padStart(2, '0')}` +
    (seq === 1 ? '' : String(seq).padStart(2, '0'));
}

test('用户指定方案：12/2 首包 .02，第2/3/4次 .0202/.0203/.0204', () => {
  assert.deepEqual(computeVersionInfo('26', '12', '2', 1),
    { semver: '26.12.201', display: '26.12.02', patch: 201, occurrence: 1 });
  assert.deepEqual(computeVersionInfo('26', '12', '2', 2),
    { semver: '26.12.202', display: '26.12.0202', patch: 202, occurrence: 2 });
  assert.deepEqual(computeVersionInfo('26', '12', '2', 3),
    { semver: '26.12.203', display: '26.12.0203', patch: 203, occurrence: 3 });
  assert.deepEqual(computeVersionInfo('26', '12', '2', 4),
    { semver: '26.12.204', display: '26.12.0204', patch: 204, occurrence: 4 });
});

test('次日首包回到无后缀显示，且 semver 跨日单调', () => {
  const day2last = computeVersionInfo('26', '12', '2', 4);
  const day3first = computeVersionInfo('26', '12', '3', 1);
  assert.equal(day3first.display, '26.12.03');
  assert.equal(day3first.semver, '26.12.301');
  // semver 按数值单调（用元组比较模拟 semver 比较）
  assert.ok(day2last.patch < day3first.patch, '同日第4次 patch 必须小于次日首包');
});

test('同日多次出包 semver 严格递增', () => {
  const patches = [1, 2, 3, 4, 5].map(n => computeVersionInfo('26', '12', '2', n).patch);
  assert.deepEqual(patches, [201, 202, 203, 204, 205]);
  for (let i = 1; i < patches.length; i++) {
    assert.ok(patches[i] > patches[i - 1], '同日序号必须严格递增');
  }
});

test('semver 无前导零，符合 SemVer 规范', () => {
  for (const [yy, mm, dd, seq] of [['26','12','2',1], ['26','12','2',2], ['26','1','2',3], ['26','12','31',9]]) {
    const { semver } = computeVersionInfo(yy, mm, dd, seq);
    for (const part of semver.split('.')) {
      assert.ok(!/^0\d/.test(part), `semver 段不得有前导零：${semver}`);
    }
  }
});

test('显示串可从 semver 反推（post-build 兜底链路交叉验证）', () => {
  for (const [yy, mm, dd, seq] of [['26','12','2',1], ['26','12','2',2], ['26','12','2',4], ['26','12','3',1]]) {
    const info = computeVersionInfo(yy, mm, dd, seq);
    assert.equal(displayFromSemver(info.semver), info.display, `semver=${info.semver} 应反推出 display=${info.display}`);
  }
});

test('显示串格式严格：首包 y.mm.dd，第N次追加两位序号', () => {
  assert.match(computeVersionInfo('26', '12', '2', 1).display, /^\d{2}\.\d{2}\.\d{2}$/);
  assert.match(computeVersionInfo('26', '12', '2', 2).display, /^\d{2}\.\d{2}\.\d{4}$/);
  assert.equal(computeVersionInfo('26', '12', '2', 9).display, '26.12.0209');
  assert.equal(computeVersionInfo('26', '12', '2', 10).display, '26.12.0210');
});

test('非法输入抛错：序号越界、日期非法', () => {
  assert.throws(() => computeVersionInfo('26', '12', '2', 0), /出包序号/);
  assert.throws(() => computeVersionInfo('26', '12', '2', 100), /出包序号/);
  assert.throws(() => computeVersionInfo('26', '12', '2', -1), /出包序号/);
  assert.throws(() => computeVersionInfo('26', '13', '2', 1), /非法日期/);
  assert.throws(() => computeVersionInfo('26', '12', '32', 1), /非法日期/);
});

test('变异守卫：patch 公式必须是 DD*100 + seq（不是 DD*10 或直接拼接）', () => {
  // 若有人把公式改成 DD*10+seq，12/2 第2次会变成 22，跨日单调性与反推都会崩。
  const info = computeVersionInfo('26', '12', '2', 2);
  assert.equal(info.patch, 202);
  assert.equal(displayFromSemver(info.semver), '26.12.0202');
  const day3 = computeVersionInfo('26', '12', '3', 1);
  assert.ok(info.patch < day3.patch);
});

test('buildLatest：第2次出包 version 用 semver、exe/tag 用 display', () => {
  const sig = 'SIG_TEST_0202';
  const now = new Date('2026-12-02T03:04:05.000Z');
  const latest = buildLatest({
    semver: '26.12.202', display: '26.12.0202', tag: 'v26.12.0202',
    repo: 'camel52zhang/LeLeDownload', sig, now,
  });
  assert.equal(latest.version, '26.12.202', 'latest.version 必须是 semver（updater 比对用）');
  assert.equal(latest.notes, 'Release v26.12.0202');
  assert.equal(latest.pub_date, '2026-12-02T03:04:05.000Z');
  assert.equal(latest.platforms['windows-x86_64'].signature, sig, 'signature 必须原样透传');
  assert.equal(latest.platforms['windows-x86_64'].url,
    'https://github.com/camel52zhang/LeLeDownload/releases/download/v26.12.0202/LeLeDownload_v26.12.0202_x64-setup.exe');
  assert.match(latest.platforms['windows-x86_64'].url, /\/LeLeDownload_v26\.12\.0202_x64-setup\.exe$/);
});

test('buildLatest：首包 display 无序号后缀，version 仍是 semver', () => {
  const latest = buildLatest({
    semver: '26.12.201', display: '26.12.02', tag: 'v26.12.02',
    repo: 'OWNER/REPO', sig: 'SIG_TEST_FIRST',
  });
  assert.equal(latest.version, '26.12.201');
  assert.equal(latest.notes, 'Release v26.12.02');
  assert.ok(latest.platforms['windows-x86_64'].url.endsWith(
    '/v26.12.02/LeLeDownload_v26.12.02_x64-setup.exe'));
});

test('变异守卫：latest.version 必须是 semver 而非 display（把 version: semver 改成 display 必红）', () => {
  const semver = '26.12.202';
  const display = '26.12.0202';
  assert.notEqual(semver, display, '用例前提：两者必须可区分，否则守卫失效');
  const latest = buildLatest({ semver, display, tag: `v${display}`, repo: 'OWNER/REPO', sig: 'x' });
  assert.equal(latest.version, semver);
  assert.notEqual(latest.version, display);
});

test('displayFromSemver：首包/第2次/第4次/次日往返，与 computeVersionInfo 交叉验证', () => {
  const cases = [
    ['26.12.201', '26.12.02'],
    ['26.12.202', '26.12.0202'],
    ['26.12.204', '26.12.0204'],
    ['26.12.301', '26.12.03'],
  ];
  for (const [semver, display] of cases) assert.equal(displayFromSemverGen(semver), display);
  for (const [yy, mm, dd, seq] of [['26','12','2',1], ['26','12','2',2], ['26','12','2',4], ['26','12','3',1]]) {
    const info = computeVersionInfo(yy, mm, dd, seq);
    assert.equal(displayFromSemverGen(info.semver), info.display);
    assert.equal(displayFromSemverGen(info.semver), displayFromSemver(info.semver));
  }
});

test('一致性校验：stale semver（26.12.3 / 26.12.2）反推失败，错配必须被拦截', () => {
  // QA 发现的致命缺陷：latest.version=26.12.2 与本地包 26.12.202 错配，semver.gt 永远 false。
  assert.equal(displayFromSemverGen('26.12.3'), '');
  assert.equal(displayFromSemverGen('26.12.2'), '');
  assert.notEqual(displayFromSemverGen('26.12.3'), '26.12.03', '旧版本戳必须被判为错配');
});

test('post-build.readDisplayFromVersionTs：garbage 返回空串走 semver 兜底，合法 display 原样返回', () => {
  assert.equal(readDisplayFromVersionTs("export const APP_VERSION = 'garbage'\n"), '');
  assert.equal(readDisplayFromVersionTs("export const APP_VERSION = '26.12.0202'\n"), '26.12.0202');
  assert.equal(readDisplayFromVersionTs("export const APP_VERSION = '26.12.02'\n"), '26.12.02');
});

test('tag 校验：v 前缀且 tag 与 display 一致时通过', () => {
  assert.doesNotThrow(() => assertTagMatchesDisplay('v26.12.0202', '26.12.0202'));
  assert.doesNotThrow(() => assertTagMatchesDisplay('v26.12.02', '26.12.02'));
});

test('tag 校验：tag 与 display 不一致时抛错且信息含「不一致」（变异守卫）', () => {
  // 若有人把 assertTagMatchesDisplay 里的 throw 改成 return，本用例立刻变红。
  assert.throws(
    () => assertTagMatchesDisplay('v26.12.02', '26.12.0202'),
    /不一致/,
    'tag=v26.12.02 但版本戳 display=26.12.0202 必须被拦截'
  );
});

test('tag 校验：无 v 前缀（分支名/空 tag）跳过校验不抛', () => {
  assert.doesNotThrow(() => assertTagMatchesDisplay('main', '26.12.0202'));
  assert.doesNotThrow(() => assertTagMatchesDisplay('', '26.12.0202'));
});

// ---- resolveVersionPair：把 main() 里的一致性校验抽成可执行函数，堵住「只测纯函数」的盲区 ----
// 历史上 QA 变异「整段删掉 main() 的一致性校验」单测全绿，因为这些校验从未被执行过。

const tsText = (v) => `// 应用版本号（显示用，与 tauri.conf.json 的 semver 对应）\nexport const APP_VERSION = '${v}';\n`;
const confText = (v) => JSON.stringify({ version: v, productName: 'LeLeDownload' });

test('resolveVersionPair：display 与 semver 匹配时原样返回（首包与当日第2次）', () => {
  assert.deepEqual(
    resolveVersionPair({ versionTsText: tsText('26.12.02'), tauriConfText: confText('26.12.201') }),
    { display: '26.12.02', semver: '26.12.201' }
  );
  assert.deepEqual(
    resolveVersionPair({ versionTsText: tsText('26.12.0202'), tauriConfText: confText('26.12.202') }),
    { display: '26.12.0202', semver: '26.12.202' }
  );
});

test('resolveVersionPair：错配必须抛错（变异守卫：删掉一致性校验本用例立刻变红）', () => {
  // 场景：src/version.ts 已是第2次的 26.12.0202，但 tauri.conf.json 忘了改 / 还是首包 26.12.201。
  // 若不拦，latest.json 会写 version=26.12.201 + exe=...v26.12.0202...，updater 判定无更新。
  assert.throws(
    () => resolveVersionPair({ versionTsText: tsText('26.12.0202'), tauriConfText: confText('26.12.201') }),
    /版本错配/,
    'display 与 semver 错配必须拦截'
  );
  // 反向错配：semver 是第2次但 display 还是首包
  assert.throws(
    () => resolveVersionPair({ versionTsText: tsText('26.12.02'), tauriConfText: confText('26.12.202') }),
    /版本错配/
  );
  // 旧版本戳（26.12.3 这种非 DD*100+seq 格式）反推不出 display，必须被判错配
  assert.throws(
    () => resolveVersionPair({ versionTsText: tsText('26.12.03'), tauriConfText: confText('26.12.3') }),
    /版本错配/
  );
});

test('resolveVersionPair：缺 APP_VERSION / 缺 version 时给明确错误', () => {
  assert.throws(
    () => resolveVersionPair({ versionTsText: 'export const OTHER = 1;\n', tauriConfText: confText('26.12.201') }),
    /未找到 APP_VERSION/
  );
  assert.throws(
    () => resolveVersionPair({ versionTsText: tsText('26.12.02'), tauriConfText: JSON.stringify({ productName: 'x' }) }),
    /未找到 version/
  );
});

test('resolveVersionPair：与 computeVersionInfo 输出闭环（多日多次出包全不抛）', () => {
  for (const [yy, mm, dd, seq] of [
    ['26','12','2',1], ['26','12','2',2], ['26','12','2',9], ['26','12','3',1], ['27','1','5',6],
  ]) {
    const info = computeVersionInfo(yy, mm, dd, seq);
    assert.deepEqual(
      resolveVersionPair({ versionTsText: tsText(info.display), tauriConfText: confText(info.semver) }),
      { display: info.display, semver: info.semver }
    );
  }
});

// ---- AtomGit 镜像版 latest.json：baseUrl 只改 url，其余字段必须完全一致 ----

test('buildLatest：传 baseUrl 时 url 指向该 base（atomgit 形式），其余字段不变', () => {
  const now = new Date('2026-12-14T01:02:03.000Z');
  const latest = buildLatest({
    semver: '26.12.1402', display: '26.12.1402', tag: 'v26.12.1402',
    repo: 'camel52zhang/LeLeDownload', sig: 'SIG_ATOMGIT',
    now, baseUrl: 'https://atomgit.com/sinat_33394822/LeLeDownload',
  });
  assert.equal(latest.platforms['windows-x86_64'].url,
    'https://atomgit.com/sinat_33394822/LeLeDownload/releases/download/v26.12.1402/LeLeDownload_v26.12.1402_x64-setup.exe');
  assert.equal(latest.version, '26.12.1402');
  assert.equal(latest.pub_date, '2026-12-14T01:02:03.000Z');
  assert.equal(latest.notes, 'Release v26.12.1402');
  assert.equal(latest.platforms['windows-x86_64'].signature, 'SIG_ATOMGIT');
});

test('buildLatest：不传 baseUrl 时仍用 GitHub（变异守卫：把默认 base 拼错必红）', () => {
  const latest = buildLatest({
    semver: '26.12.201', display: '26.12.02', tag: 'v26.12.02',
    repo: 'camel52zhang/LeLeDownload', sig: 'S',
  });
  assert.equal(latest.platforms['windows-x86_64'].url,
    'https://github.com/camel52zhang/LeLeDownload/releases/download/v26.12.02/LeLeDownload_v26.12.02_x64-setup.exe');
  assert.ok(!latest.platforms['windows-x86_64'].url.includes('atomgit.com'));
});

test('AtomGit 版与 GitHub 版只有 url 不同：version/signature/pub_date 完全一致（变异守卫）', () => {
  const args = {
    semver: '26.12.202', display: '26.12.0202', tag: 'v26.12.0202',
    repo: 'camel52zhang/LeLeDownload', sig: 'SIG_SHARED',
    now: new Date('2026-12-02T03:04:05.000Z'),
  };
  const gh = buildLatest(args);
  const ag = buildLatest({ ...args, baseUrl: 'https://atomgit.com/sinat_33394822/LeLeDownload' });
  assert.equal(ag.version, gh.version, '两版 version 必须来自同一 semver');
  assert.equal(ag.platforms['windows-x86_64'].signature, gh.platforms['windows-x86_64'].signature,
    '两版 signature 必须来自同一 exe 的签名');
  assert.equal(ag.pub_date, gh.pub_date, '同一 now 必须原样透传，不能各自取时间');
  const ghUrl = gh.platforms['windows-x86_64'].url;
  const agUrl = ag.platforms['windows-x86_64'].url;
  assert.notEqual(ghUrl, agUrl, '前提：两版 url 必须可区分');
  // 把 url 抹平后深比较：证明只有 url 不同
  const scrub = (o) => ({ ...o, platforms: { 'windows-x86_64': {
    ...o.platforms['windows-x86_64'], url: '<URL>',
  } } });
  assert.deepEqual(scrub(ag), scrub(gh), '除 url 外两个对象必须字节级一致');
});

