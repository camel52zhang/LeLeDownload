// build-installer 纯逻辑单测（不触发真实构建）。
// 运行：node --test scripts/test-build-installer.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, buildEnv } from './build-installer.mjs';

describe('parseArgs', () => {
  it('默认：无 seq、日志写到项目根 build-installer.log', () => {
    const r = parseArgs([]);
    assert.equal(r.seq, null);
    assert.ok(r.logPath && r.logPath.endsWith('build-installer.log'));
  });

  it('--seq 2 解析为数字 2', () => {
    assert.equal(parseArgs(['--seq', '2']).seq, 2);
    assert.equal(parseArgs(['--seq', '12']).seq, 12);
  });

  it('--seq 非法（0 / 1 / 非数字）抛错', () => {
    assert.throws(() => parseArgs(['--seq', '1']));
    assert.throws(() => parseArgs(['--seq', '0']));
    assert.throws(() => parseArgs(['--seq', 'abc']));
    assert.throws(() => parseArgs(['--seq']));
  });

  it('--log / --no-log 控制日志路径', () => {
    assert.equal(parseArgs(['--log', '/tmp/x.log']).logPath, '/tmp/x.log');
    assert.equal(parseArgs(['--no-log']).logPath, null);
  });
});

describe('buildEnv', () => {
  it('清空 NODE_OPTIONS（绕过 safe-delete 垫片）', () => {
    const env = buildEnv({ NODE_OPTIONS: '--require=genie-safe-delete.cjs' }, 'win32');
    assert.equal(env.NODE_OPTIONS, '');
  });

  it('Windows：补齐 GNU 工具链默认值，但不覆盖已有值', () => {
    const env = buildEnv({ CC: 'my-cc' }, 'win32');
    assert.equal(env.CC, 'my-cc');
    assert.equal(env.CXX, 'x86_64-w64-mingw32-g++');
    assert.equal(env.AR, 'x86_64-w64-mingw32-ar');
    assert.equal(env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER, 'gcc');
  });

  it('不凭空设置 AR_x86_64_pc_windows_gnu（保持与上次构建 env 一致，避免全量重编）', () => {
    const env = buildEnv({}, 'win32');
    assert.equal('AR_x86_64_pc_windows_gnu' in env, false);
  });

  it('非 Windows 不改工具链变量', () => {
    const env = buildEnv({ PATH: '/usr/bin' }, 'linux');
    assert.equal(env.CC, undefined);
    assert.equal(env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER, undefined);
  });
});
