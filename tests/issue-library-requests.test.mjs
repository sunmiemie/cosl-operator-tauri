import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { computed, effectScope, nextTick, reactive, ref, watch } from 'vue'

function executable(path, component = false) {
  let source = readFileSync(new URL(path, import.meta.url), 'utf8')
  if (component) source = source.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]
  return stripTypeScriptTypes(source
    .replace(/^import\s[\s\S]*?\sfrom\s+['"][^'"]+['"]\r?\n/gm, '')
    .replace(/^export /gm, ''), { mode: 'strip' })
}
const libraryCode = executable('../src/composables/useIssueLibrary.ts')
const pickerCode = executable('../src/components/visual-test/IssueLibraryPicker.vue', true)
const saveCode = executable('../src/components/visual-test/IssueLibrarySaveDialog.vue', true)
const response = (rows, array = false) => ({ success: true, data: { code: 0, data: array ? rows : { list: rows } } })
const item = (id) => ({ id, name: `合成条目${id}`, secondLevelDirectoryId: id })
const ids = (rows) => Array.from(rows, row => row.id)
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }

async function harness(t, kind = 'picker') {
  const scope = effectScope()
  const requests = [], posts = [], events = [], unmountCallbacks = []
  const props = reactive({ visible: false, type: 'defect', defaultName: '合成描述' })
  const context = vm.createContext({
    computed, ref, watch, console: { error() {} },
    useAuth: () => ({ getAuthHeaders: () => ({}) }),
    http: {
      get: (url, _headers, params) => new Promise((resolve, reject) => requests.push({ url, params, resolve, reject })),
      post: async (url, payload) => { posts.push({ url, payload: structuredClone(payload) }); return { success: true, data: { code: 0 } } },
    },
    defineProps: () => props,
    withDefaults: value => value,
    defineEmits: () => (name, value) => { events.push([name, value]); if (name === 'update:visible') props.visible = value },
    onBeforeUnmount: callback => unmountCallbacks.push(callback),
    ElMessage: { success() {}, error() {} },
  })
  const exposed = kind === 'picker'
    ? '{ issueLib, selectedDirId, selectDirectory, selectItem, close }'
    : '{ issueLib, selectedFirstDirId, selectedSecondDirId, isLoadingFirst, isLoadingSecond, selectFirstDir, selectSecondDir, handleSubmit, close }'
  // 执行实际组合函数及弹窗脚本，使用真实 Vue 响应式和 watch，仅模拟 HTTP 与组件边界。
  scope.run(() => vm.runInContext(`${libraryCode}\n${kind === 'picker' ? pickerCode : saveCode}\nglobalThis.api = ${exposed}`, context))
  let unmounted = false
  const unmount = () => { if (!unmounted) { unmounted = true; for (const callback of unmountCallbacks) callback(); scope.stop() } }
  t.after(unmount)
  props.visible = true
  await nextTick()
  requests[0].resolve(response([]))
  await flush()
  return { ...context.api, props, requests, posts, events, unmount }
}

test('顺序选择与空目录保持正确，选中条目沿原事件返回', async t => {
  const h = await harness(t)
  let pending = h.selectDirectory({ id: 1 })
  h.requests.at(-1).resolve(response([item(1)])); await pending
  assert.deepEqual(ids(h.issueLib.currentItems.value), [1])
  h.selectItem(h.issueLib.currentItems.value[0])
  assert.equal(h.events[0][0], 'select'); assert.equal(h.events[0][1].id, 1)
  assert.equal(h.props.visible, false)
  await nextTick(); h.props.visible = true; await nextTick()
  h.requests.at(-1).resolve(response([])); await nextTick()
  pending = h.selectDirectory({ id: 2 })
  h.requests.at(-1).resolve(response([])); await pending
  assert.equal(h.issueLib.currentItems.value.length, 0)
  assert.equal(h.issueLib.isItemsLoading.value, false)
})

for (const olderFirst of [false, true]) {
  test(`选择目录 A→B，仅 B 可更新条目及加载状态（旧请求先完成=${olderFirst}）`, async t => {
    const h = await harness(t)
    const a = h.selectDirectory({ id: 1 }), requestA = h.requests.at(-1)
    const b = h.selectDirectory({ id: 2 }), requestB = h.requests.at(-1)
    if (olderFirst) {
      requestA.resolve(response([item(1)])); await a
      assert.equal(h.issueLib.isItemsLoading.value, true)
      assert.deepEqual(ids(h.issueLib.currentItems.value), [])
    }
    requestB.resolve(response([item(2)])); await b
    if (!olderFirst) { requestA.resolve(response([item(1)])); await a }
    assert.equal(h.selectedDirId.value, 2)
    assert.equal(h.issueLib.selectedDirectoryId.value, 2)
    assert.deepEqual(ids(h.issueLib.currentItems.value), [2])
    assert.equal(h.issueLib.isItemsLoading.value, false)
    h.selectItem(h.issueLib.currentItems.value[0])
    assert.equal(h.events[0][1].id, 2)
  })
}

test('旧条目请求失败不能清除新结果，当前失败则清空并结束加载', async t => {
  const h = await harness(t)
  const a = h.selectDirectory({ id: 1 }), requestA = h.requests.at(-1)
  const b = h.selectDirectory({ id: 2 })
  h.requests.at(-1).resolve(response([item(2)])); await b
  requestA.reject(new Error('旧请求失败')); await a
  assert.deepEqual(ids(h.issueLib.currentItems.value), [2])
  const c = h.selectDirectory({ id: 3 })
  h.requests.at(-1).reject(new Error('当前请求失败')); await c
  assert.deepEqual(ids(h.issueLib.currentItems.value), [])
  assert.equal(h.issueLib.isItemsLoading.value, false)
})

for (const kind of ['picker', 'save']) {
  for (const olderFirst of [false, true]) {
    test(`${kind} 关闭后切库重开，旧目录响应不污染新会话（旧请求先完成=${olderFirst}）`, async t => {
      const h = await harness(t, kind)
      h.close(); await nextTick()
      h.props.visible = true; await nextTick()
      const oldRequest = h.requests.at(-1)
      h.close(); await nextTick()
      h.props.type = 'question'; h.props.visible = true; await nextTick()
      const newRequest = h.requests.at(-1)
      assert.match(newRequest.url, /question-item/)
      const loading = kind === 'picker' ? h.issueLib.isTreeLoading : h.isLoadingFirst
      const current = () => kind === 'picker' ? h.issueLib.questionTree.value : h.issueLib.firstLevelDirs.value
      if (olderFirst) {
        oldRequest.resolve(response([{ id: 1, name: '旧缺陷目录', label: '旧缺陷目录' }]))
        await flush()
        assert.equal(loading.value, true)
        assert.deepEqual(ids(current()), [])
      }
      newRequest.resolve(response([{ id: 2, name: '新疑问目录', label: '新疑问目录' }]))
      await flush()
      if (!olderFirst) { oldRequest.resolve(response([{ id: 1, name: '旧目录' }])); await flush() }
      assert.deepEqual(ids(current()), [2])
      assert.equal(loading.value, false)
      if (kind === 'picker') assert.deepEqual(ids(h.issueLib.defectTree.value), [])
    })
  }

  test(`${kind} 外部关闭及卸载后未完成请求不能恢复列表`, async t => {
    const h = await harness(t, kind)
    const start = id => kind === 'picker' ? h.selectDirectory({ id }) : h.selectFirstDir(id)
    const rows = () => kind === 'picker' ? h.issueLib.currentItems.value : h.issueLib.secondLevelDirs.value
    const loading = kind === 'picker' ? h.issueLib.isItemsLoading : h.isLoadingSecond
    for (const action of ['external-close', 'unmount']) {
      const pending = start(1), request = h.requests.at(-1)
      if (action === 'external-close') { h.props.visible = false; await nextTick() } else h.unmount()
      assert.equal(loading.value, false)
      request.resolve(response([item(1)], kind === 'save')); await pending
      assert.deepEqual(ids(rows()), [])
    }
  })
}

for (const olderFirst of [false, true]) {
  test(`保存时切换父目录 A→B，仅可选择并提交 B 子目录（旧请求先完成=${olderFirst}）`, async t => {
    const h = await harness(t, 'save')
    const a = h.selectFirstDir(10), requestA = h.requests.at(-1)
    const b = h.selectFirstDir(20), requestB = h.requests.at(-1)
    if (olderFirst) {
      requestA.resolve(response([{ id: 101, name: 'A子目录', firstLevelDirectoryId: 10 }], true)); await a
      assert.equal(h.isLoadingSecond.value, true)
      assert.deepEqual(ids(h.issueLib.secondLevelDirs.value), [])
    }
    requestB.resolve(response([{ id: 202, name: 'B子目录', firstLevelDirectoryId: 20 }], true)); await b
    if (!olderFirst) { requestA.resolve(response([{ id: 101, name: 'A子目录', firstLevelDirectoryId: 10 }], true)); await a }
    assert.equal(h.selectedFirstDirId.value, 20)
    assert.deepEqual(ids(h.issueLib.secondLevelDirs.value), [202])
    h.selectSecondDir(h.issueLib.secondLevelDirs.value[0].id)
    await h.handleSubmit()
    assert.equal(h.posts.length, 1)
    assert.equal(h.posts[0].url, '/data/defect-item/add')
    assert.equal(h.posts[0].payload.secondLevelDirectoryId, 202)
    assert.equal(h.posts[0].payload.name, '合成描述')
  })
}

test('保存目录的过期失败不覆盖新列表，当前失败清空父目录留下的子项', async t => {
  const h = await harness(t, 'save')
  const a = h.selectFirstDir(10), requestA = h.requests.at(-1)
  const b = h.selectFirstDir(20)
  h.requests.at(-1).resolve(response([{ id: 202, name: 'B子目录', firstLevelDirectoryId: 20 }], true)); await b
  requestA.reject(new Error('旧请求失败')); await a
  assert.deepEqual(ids(h.issueLib.secondLevelDirs.value), [202])
  h.selectSecondDir(202)
  const c = h.selectFirstDir(30)
  h.requests.at(-1).reject(new Error('当前请求失败')); await c
  assert.equal(h.selectedSecondDirId.value, null)
  assert.deepEqual(ids(h.issueLib.secondLevelDirs.value), [])
  assert.equal(h.isLoadingSecond.value, false)
})

for (const tree of [true, false]) {
  test(`${tree ? '目录树' : '一级目录'} 旧失败不清除新结果，当前失败不保留旧库目录`, async t => {
    const h = await harness(t, tree ? 'picker' : 'save')
    const fetch = type => tree ? h.issueLib.fetchDirectoryTree(type) : h.issueLib.fetchFirstLevelDirectories(type)
    const current = () => tree ? h.issueLib.questionTree.value : h.issueLib.firstLevelDirs.value
    const old = fetch('defect'), requestOld = h.requests.at(-1)
    const latest = fetch('question')
    h.requests.at(-1).resolve(response([{ id: 2, name: '疑问目录', label: '疑问目录' }]))
    await latest
    requestOld.reject(new Error('旧请求失败')); await old
    assert.deepEqual(ids(current()), [2])
    const failed = fetch('question')
    h.requests.at(-1).resolve({ success: false })
    await failed
    assert.deepEqual(ids(current()), [])
    if (tree) assert.equal(h.issueLib.isTreeLoading.value, false)
  })
}
