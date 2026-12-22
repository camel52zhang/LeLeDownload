import { describe, it, expect } from 'vitest'
import { parseStoredSettings, shouldAutoOpenFolder, shouldNotify } from './settings'

describe('parseStoredSettings', () => {
  it('null / 空字符串回退空对象', () => {
    expect(parseStoredSettings(null)).toEqual({})
    expect(parseStoredSettings('')).toEqual({})
  })

  it('非法 JSON 回退空对象', () => {
    expect(parseStoredSettings('{bad json')).toEqual({})
  })

  it('数组 / 基本类型回退空对象', () => {
    expect(parseStoredSettings('[1,2]')).toEqual({})
    expect(parseStoredSettings('"x"')).toEqual({})
    expect(parseStoredSettings('123')).toEqual({})
  })

  it('正常对象原样返回', () => {
    expect(parseStoredSettings('{"autoOpenFolder":false,"notifications":true}')).toEqual({
      autoOpenFolder: false,
      notifications: true,
    })
  })
})

describe('shouldAutoOpenFolder', () => {
  it('首次安装（无 settings）默认开启', () => {
    expect(shouldAutoOpenFolder({})).toBe(true)
  })

  it('显式开启/关闭按用户值', () => {
    expect(shouldAutoOpenFolder({ autoOpenFolder: true })).toBe(true)
    expect(shouldAutoOpenFolder({ autoOpenFolder: false })).toBe(false)
  })
})

describe('shouldNotify', () => {
  it('首次安装默认开启，显式关闭才不发', () => {
    expect(shouldNotify({})).toBe(true)
    expect(shouldNotify({ notifications: false })).toBe(false)
    expect(shouldNotify({ notifications: true })).toBe(true)
  })
})
