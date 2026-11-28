import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const components = {
  threeD: '../src/views/visual-inspection/components/tests/ThreeDTestExecutor.vue',
  xray: '../src/views/xray-test/components/XrayTestExecutor.vue',
}
const executables = Object.fromEntries(Object.entries(components).map(([name, path]) => {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const functions = ['mergeWithPreviousReport', 'mergeSectionLists'].map(functionName => {
    const match = source.match(new RegExp(`^function ${functionName}\\([\\s\\S]*?^}`, 'm'))
    assert.ok(match, `${name} 应包含实际 ${functionName} 函数`)
    return match[0]
  })
  // 只执行实际报表合并入口和其辅助函数，不加载页面、设备或服务依赖。
  return [name, stripTypeScriptTypes(functions.join('\n'), { mode: 'strip' })]
}))

const variants = [
  { name: '3D 正面', component: 'threeD', side: 'eyes' },
  { name: '3D 背面', component: 'threeD', side: 'eyesBak' },
  { name: 'X-Ray', component: 'xray', side: 'xray' },
]
const listKeys = ['errorList', 'questionList', 'warnList']

function makeSection(offsets, label) {
  return {
    note: label,
    ...Object.fromEntries(listKeys.map((key, index) => [key, offsets.map(offset => ({
      id: index * 10 + offset,
      desc: `${label}-${key}-${offset}`,
      url: [`${label}-${key}-${offset}.png`],
    }))])),
  }
}

function makeReport(variant, section) {
  const side = {
    total: structuredClone(section),
    area: [{
      id: 10,
      general: structuredClone(section),
      detail: [{ id: 20, ...structuredClone(section) }],
    }],
  }
  return {
    json: variant.component === 'threeD'
      ? { threeD: { [variant.side]: side } }
      : { xray: side },
  }
}

function targetItems(variant, offset) {
  return ['total', 'area-a10-general', 'area-a10-detail-d20'].flatMap(position =>
    listKeys.map((_, index) => ({ key: `${variant.side}-${position}-s${index * 10 + offset}` })),
  )
}

function freezeReport(value) {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') freezeReport(child)
  }
  return Object.freeze(value)
}

function mergeReport(variant, mode, previous, current) {
  const snapshot = structuredClone(previous)
  freezeReport(previous)
  const targets = targetItems(variant, 3)
  // 非当前模式使用不同目标，确保反馈和疑问入口各自选择正确的清单。
  const otherTargets = targetItems(variant, 1)
  const context = vm.createContext({
    props: {
      previousReport: previous,
      mode,
      slotData: { testMode: mode },
      feedbackTargets: mode === 'feedback' ? targets : otherTargets,
      questionTargets: mode === 'question' ? targets : otherTargets,
    },
    reportJson: { value: current },
  })
  vm.runInContext(`${executables[variant.component]}\nglobalThis.merge = mergeWithPreviousReport`, context)
  context.merge(previous)
  assert.deepEqual(previous, snapshot, '合并不得修改原报告')
}

const cases = [
  { name: '缺省列表保留全部未重检历史证据', offsets: null, expected: [1, 2] },
  { name: '已有空数组保留全部未重检历史证据', offsets: [], expected: [1, 2] },
  { name: '已有新证据和目标新结果保留且同 ID 去重', offsets: [2, 3, 4], expected: [2, 3, 4, 1] },
]

for (const variant of variants) {
  for (const mode of ['feedback', 'question']) {
    for (const scenario of cases) {
      test(`${variant.name} ${mode}：${scenario.name}`, () => {
        const oldSection = makeSection([1, 2, 3], '原始证据')
        const newSection = scenario.offsets === null
          ? { note: '本次记录' }
          : makeSection(scenario.offsets, '本次记录')
        const previous = makeReport(variant, oldSection)
        const current = makeReport(variant, newSection)
        mergeReport(variant, mode, previous, current)
        const side = variant.component === 'threeD' ? current.json.threeD[variant.side] : current.json.xray
        for (const section of [side.total, side.area[0].general, side.area[0].detail[0]]) {
          assert.equal(section.note, '本次记录')
          for (const [index, listKey] of listKeys.entries()) {
            const actual = section[listKey]
            assert.deepEqual(Array.from(actual, item => item.id), scenario.expected.map(id => index * 10 + id))
            const expected = scenario.expected.map(offset => {
              const items = scenario.offsets?.includes(offset) ? newSection[listKey] : oldSection[listKey]
              return items.find(item => item.id === index * 10 + offset)
            })
            assert.deepEqual(Array.from(actual), expected, '保留每项证据内容及本次新结果')
          }
        }
      })
    }
  }
}
