import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { computed, effectScope, nextTick, ref, watch } from 'vue'

const source = readFileSync(new URL('../src/composables/useTheme.ts', import.meta.url), 'utf8')
// 使用真实 Vue 响应式缓存，只替换浏览器和 Tauri 依赖，执行实际主题逻辑。
const executable = stripTypeScriptTypes(
  source.replace(/^import .*\r?\n/gm, '').replace('export function useTheme', 'function useTheme'),
  { mode: 'strip' },
)
const ThemeMode = { LIGHT: 'light', DARK: 'dark', SYSTEM: 'system' }

async function createHarness(t, { mode = ThemeMode.SYSTEM, systemDark = false } = {}) {
  const scope = effectScope()
  t.after(() => scope.stop())
  const classes = new Set()
  const mediaListeners = new Set()
  const eventListeners = new Map()
  const calls = { mediaSubscriptions: 0, eventSubscriptions: 0, saved: [], emitted: [] }
  const config = ref({ themeMode: mode })
  const media = {
    matches: systemDark,
    addEventListener(name, callback) {
      assert.equal(name, 'change')
      calls.mediaSubscriptions += 1
      mediaListeners.add(callback)
    },
    removeEventListener(name, callback) {
      assert.equal(name, 'change')
      mediaListeners.delete(callback)
    },
  }
  const context = vm.createContext({
    console, computed, ref, watch, ThemeMode,
    window: {
      matchMedia(query) {
        assert.equal(query, '(prefers-color-scheme: dark)')
        return media
      },
    },
    document: {
      documentElement: {
        classList: {
          add: name => classes.add(name),
          remove: name => classes.delete(name),
        },
      },
    },
    useConfig: () => ({
      config,
      initConfig: async () => config.value,
      setConfigItem: async (key, value) => {
        calls.saved.push([key, value])
        config.value[key] = value
      },
    }),
    emit: async (name, payload) => calls.emitted.push([name, payload]),
    listen: async (name, callback) => {
      calls.eventSubscriptions += 1
      eventListeners.set(name, callback)
      return () => eventListeners.delete(name)
    },
  })
  scope.run(() => vm.runInContext(`${executable}\nglobalThis.api = useTheme(); globalThis.createTheme = useTheme`, context))
  const api = context.api
  await api.initTheme()
  await nextTick()
  return {
    api, calls,
    createTheme: () => scope.run(() => context.createTheme()),
    assertTheme(expected) {
      assert.equal(api.appliedTheme.value, expected)
      assert.equal(api.isDark.value, expected === ThemeMode.DARK)
      assert.deepEqual([...classes], [expected])
    },
    async changeSystem(dark) {
      media.matches = dark
      for (const callback of mediaListeners) callback({ matches: dark })
      await nextTick()
    },
    async receiveTheme(mode) {
      eventListeners.get('theme-changed')({ payload: mode })
      await nextTick()
    },
  }
}

for (const initiallyDark of [false, true]) {
  test(`跟随系统从${initiallyDark ? '暗色' : '亮色'}启动，系统切换后同步主题状态及 DOM`, async t => {
    const harness = await createHarness(t, { systemDark: initiallyDark })
    harness.assertTheme(initiallyDark ? ThemeMode.DARK : ThemeMode.LIGHT)
    await harness.changeSystem(!initiallyDark)
    harness.assertTheme(initiallyDark ? ThemeMode.LIGHT : ThemeMode.DARK)
    await harness.changeSystem(initiallyDark)
    harness.assertTheme(initiallyDark ? ThemeMode.DARK : ThemeMode.LIGHT)
    assert.equal(harness.api.themeMode.value, ThemeMode.SYSTEM)
    assert.deepEqual(harness.calls.saved, [])
    assert.deepEqual(harness.calls.emitted, [])
  })
}

for (const mode of [ThemeMode.LIGHT, ThemeMode.DARK]) {
  test(`显式${mode}不随系统变化，切回跟随系统时采用最新偏好`, async t => {
    const harness = await createHarness(t, { mode })
    harness.assertTheme(mode)
    await harness.changeSystem(true)
    harness.assertTheme(mode)
    await harness.changeSystem(false)
    harness.assertTheme(mode)
    await harness.changeSystem(true)
    harness.assertTheme(mode)
    await harness.api.setTheme(ThemeMode.SYSTEM)
    harness.assertTheme(ThemeMode.DARK)
    await harness.changeSystem(false)
    harness.assertTheme(ThemeMode.LIGHT)
    assert.deepEqual(harness.calls.saved, [['themeMode', ThemeMode.SYSTEM]])
    assert.deepEqual(harness.calls.emitted, [['theme-changed', ThemeMode.SYSTEM]])
  })
}

test('跨窗口同步显式模式和跟随系统后继续响应本窗口系统变化', async t => {
  const harness = await createHarness(t, { mode: ThemeMode.LIGHT })
  await harness.receiveTheme(ThemeMode.SYSTEM)
  harness.assertTheme(ThemeMode.LIGHT)
  await harness.changeSystem(true)
  harness.assertTheme(ThemeMode.DARK)
  await harness.receiveTheme(ThemeMode.LIGHT)
  harness.assertTheme(ThemeMode.LIGHT)
  await harness.receiveTheme(ThemeMode.DARK)
  await harness.changeSystem(false)
  harness.assertTheme(ThemeMode.DARK)
  await harness.receiveTheme(ThemeMode.SYSTEM)
  harness.assertTheme(ThemeMode.LIGHT)
  await harness.changeSystem(true)
  harness.assertTheme(ThemeMode.DARK)
  assert.deepEqual(harness.calls.saved, [])
  assert.deepEqual(harness.calls.emitted, [])
})

test('应用和多个布局重复初始化时，系统及跨窗口监听只注册一次', async t => {
  const harness = await createHarness(t)
  const second = harness.createTheme()
  await Promise.all([harness.api.initTheme(), second.initTheme()])
  assert.equal(harness.calls.mediaSubscriptions, 1)
  assert.equal(harness.calls.eventSubscriptions, 1)
  await harness.changeSystem(true)
  harness.assertTheme(ThemeMode.DARK)
  assert.equal(second.appliedTheme.value, ThemeMode.DARK)
})

test('跟随系统变化后手动切换，以实际显示的主题选择相反模式并保存广播', async t => {
  const harness = await createHarness(t)
  await harness.changeSystem(true)
  await harness.api.toggleTheme()
  harness.assertTheme(ThemeMode.LIGHT)
  assert.equal(harness.api.themeMode.value, ThemeMode.LIGHT)
  assert.deepEqual(harness.calls.saved, [['themeMode', ThemeMode.LIGHT]])
  assert.deepEqual(harness.calls.emitted, [['theme-changed', ThemeMode.LIGHT]])
})
