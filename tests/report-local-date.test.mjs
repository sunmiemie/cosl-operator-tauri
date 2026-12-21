import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as vue from 'vue'

const { parse, compileScript } = createRequire(import.meta.url)('vue/compiler-sfc')
const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
const filename = 'views/simulation-well/test-report.vue'
const { descriptor } = parse(read(filename), { filename })
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const well = compile(compileScript(descriptor, { id: 'report-date' }).content)
const vibration = compile(read('views/vibration/composables/useVibrationTesting.ts'))

// 执行实际报告逻辑，不挂载组件、不启动采集或请求服务。
function load(code) {
  const exports = {}
  vm.runInNewContext(code, {
    Date, exports,
    require(id) {
      if (id === 'vue') return { ...vue, onMounted() {}, onBeforeUnmount() {}, onUnmounted() {} }
      if (id === '@/utils/reportDate') return load(compile(read('utils/reportDate.ts')))
      if (id === '@/composables/useAuth') return { useAuth: () => ({}) }
      if (id === '@/composables/useConfig') return { useConfig: () => ({}) }
      return {}
    },
  })
  return exports
}

function setClock(t, zone, time) {
  const previous = process.env.TZ
  process.env.TZ = zone
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
}

for (const [zone, time, expected] of [
  ['Asia/Shanghai', '2026-12-31T16:01:00Z', '2027-01-01'],
  ['America/Los_Angeles', '2027-01-01T07:59:00Z', '2026-12-31'],
  ['UTC', '2028-02-29T12:00:00Z', '2028-02-29'],
]) {
  test(zone + ' 模拟井操作日期与本地报告编号一致，重置和编辑不丢失日期', async t => {
    setClock(t, zone, time)
    const form = load(well).default.setup({}, { expose() {}, emit() {} })
    assert.equal(form.operationDate.value, expected)
    assert.ok(form.buildReportNo().startsWith('RPT-' + expected.replaceAll('-', '') + '-'))
    await form.openEditReport({ id: 1, meta: { order_type: 1 }, test_date: '2024-02-29' })
    assert.equal(form.operationDate.value, '2024-02-29')
    form.resetReportForm()
    assert.equal(form.operationDate.value, expected)
    await form.openEditReport({ id: 2, meta: { order_type: 1 }, test_date: null })
    assert.equal(form.operationDate.value, expected)
  })

  test(zone + ' 振动台正式报告仅在工单日期缺失时使用当地日期', t => {
    setClock(t, zone, time)
    const order = { dbId: 1, selectedInstruments: [{ dbId: 2 }], testDate: '2024-02-29' }
    const { getFormalReportPayload } = load(vibration).useVibrationTesting({ getCurrentWorkOrder: () => order })
    const payload = () => getFormalReportPayload('tester', 'id', 'report.pdf')
    assert.equal(payload().test_date, '2024-02-29')
    order.testDate = null
    assert.equal(payload().test_date, expected)
  })
}

test('跨午夜重新创建模拟井报告时刷新默认日期', t => {
  setClock(t, 'Asia/Shanghai', '2026-12-31T15:59:00Z')
  const form = load(well).default.setup({}, { expose() {}, emit() {} })
  assert.equal(form.operationDate.value, '2026-12-31')
  t.mock.timers.tick(120_000)
  form.resetReportForm()
  assert.equal(form.operationDate.value, '2027-01-01')
})
