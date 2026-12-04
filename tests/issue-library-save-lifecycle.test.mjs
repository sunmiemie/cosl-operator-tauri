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
const saveCode = executable('../src/components/visual-test/IssueLibrarySaveDialog.vue', true)
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick() }
const success = { success: true, data: { code: 0 } }

async function harness(t, type = 'defect') {
  const scope = effectScope()
  const posts = [], events = [], messages = [], unmountCallbacks = []
  const props = reactive({ visible: false, type, defaultName: '原始描述' })
  const context = vm.createContext({
    computed, ref, watch, console: { error() {} },
    useAuth: () => ({ getAuthHeaders: () => ({ Authorization: 'synthetic' }) }),
    http: {
      get: async url => ({ success: true, data: { code: 0, data: url.includes('-second-') ? [] : { list: [] } } }),
      post: (url, payload, headers) => new Promise((resolve, reject) => {
        posts.push({ url, payload: structuredClone(payload), headers, resolve, reject })
      }),
    },
    defineProps: () => props,
    withDefaults: value => value,
    defineEmits: () => (name, ...args) => {
      events.push([name, ...args])
      if (name === 'update:visible') props.visible = args[0]
    },
    onBeforeUnmount: callback => unmountCallbacks.push(callback),
    ElMessage: {
      success: message => messages.push(['success', message]),
      error: message => messages.push(['error', message]),
    },
  })
  // 执行实际弹窗和组合函数，使用真实 Vue 响应式，仅模拟 HTTP、消息与组件边界。
  scope.run(() => vm.runInContext(`${libraryCode}\n${saveCode}\nglobalThis.api = {
    issueLib, itemName, selectedFirstDirId, selectedSecondDirId, canSubmit,
    selectFirstDir, selectSecondDir, handleSubmit, close
  }`, context))
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    for (const callback of unmountCallbacks) callback()
    scope.stop()
  }
  t.after(unmount)
  props.visible = true
  await flush()
  const h = { ...context.api, props, posts, events, messages, unmount }
  await fill(h, 10, 101, '  原始描述  ')
  return h
}

async function fill(h, firstId, secondId, name) {
  await h.selectFirstDir(firstId)
  h.selectSecondDir(secondId)
  h.itemName.value = name
}

function settle(post, outcome) {
  if (outcome === 'throw') post.reject(new Error('合成网络失败'))
  else post.resolve(outcome === 'success' ? success : { success: true, data: { code: 1 } })
}

for (const type of ['defect', 'question']) {
  test(`当前${type}会话保存成功，保持请求载荷、加载状态及父组件事件契约`, async t => {
    const h = await harness(t, type)
    const pending = h.handleSubmit()
    assert.equal(h.issueLib.isSaving.value, true)
    assert.equal(h.posts.length, 1)
    assert.equal(h.posts[0].url, `/data/${type}-item/add`)
    assert.deepEqual(h.posts[0].payload, { name: '原始描述', secondLevelDirectoryId: 101 })
    assert.equal(h.posts[0].headers.Authorization, 'synthetic')
    settle(h.posts[0], 'success'); await pending; await flush()
    assert.equal(h.issueLib.isSaving.value, false)
    assert.deepEqual(h.events, [['saved'], ['update:visible', false]])
    assert.deepEqual(h.messages, [['success', '保存成功']])
    assert.equal(h.props.visible, false)
  })
}

for (const outcome of ['failure', 'throw']) {
  test(`当前会话保存${outcome}仍提示失败、保留表单并允许重试`, async t => {
    const h = await harness(t)
    const pending = h.handleSubmit()
    settle(h.posts[0], outcome); await pending
    assert.equal(h.issueLib.isSaving.value, false)
    assert.equal(h.props.visible, true)
    assert.equal(h.canSubmit.value, true)
    assert.equal(h.selectedSecondDirId.value, 101)
    assert.deepEqual(h.events, [])
    assert.deepEqual(h.messages, [['error', '保存失败，请重试']])
    const retry = h.handleSubmit()
    assert.equal(h.posts.length, 2)
    settle(h.posts[1], 'success'); await retry
    assert.deepEqual(h.events, [['saved'], ['update:visible', false]])
  })
}

for (const outcome of ['success', 'failure', 'throw']) {
  test(`关闭后切库重开，旧保存${outcome}不影响新表单或发出过期提示`, async t => {
    const h = await harness(t)
    const pending = h.handleSubmit(), post = h.posts[0]
    h.close(); await flush()
    h.props.type = 'question'; h.props.defaultName = '新的疑问'; h.props.visible = true
    await flush()
    await fill(h, 20, 202, '新表单编辑内容')
    const eventsBefore = [...h.events]
    // 关闭仅使弹窗回调失效，不取消原保存，也不提前释放保存中的禁用状态。
    assert.equal(h.issueLib.isSaving.value, true)
    assert.equal(h.posts.length, 1)
    assert.equal(post.url, '/data/defect-item/add')
    assert.deepEqual(post.payload, { name: '原始描述', secondLevelDirectoryId: 101 })
    settle(post, outcome); await pending; await flush()
    assert.equal(h.props.visible, true)
    assert.equal(h.itemName.value, '新表单编辑内容')
    assert.equal(h.selectedFirstDirId.value, 20)
    assert.equal(h.selectedSecondDirId.value, 202)
    assert.equal(h.issueLib.isSaving.value, false)
    assert.deepEqual(h.events, eventsBefore)
    assert.deepEqual(h.messages, [])
    assert.equal(h.posts.length, 1)
    const newSave = h.handleSubmit()
    assert.equal(h.posts[1].url, '/data/question-item/add')
    assert.deepEqual(h.posts[1].payload, { name: '新表单编辑内容', secondLevelDirectoryId: 202 })
    settle(h.posts[1], 'success'); await newSave
    assert.equal(h.props.visible, false)
    assert.deepEqual(h.events.slice(eventsBefore.length), [['saved'], ['update:visible', false]])
  })
}

for (const action of ['close', 'external-close', 'type-change', 'unmount']) {
  test(`${action}使旧保存的完成提示及事件失效，HTTP仍正常结束`, async t => {
    const h = await harness(t)
    const pending = h.handleSubmit()
    if (action === 'close') h.close()
    else if (action === 'external-close') h.props.visible = false
    else if (action === 'type-change') h.props.type = 'question'
    else h.unmount()
    await flush()
    const eventsBefore = [...h.events]
    assert.equal(h.issueLib.isSaving.value, true)
    settle(h.posts[0], 'success'); await pending; await flush()
    assert.deepEqual(h.events, eventsBefore)
    assert.deepEqual(h.messages, [])
    assert.equal(h.posts.length, 1)
    assert.equal(h.issueLib.isSaving.value, false)
    if (action === 'type-change') assert.equal(h.props.visible, true)
  })
}

test('同一会话中的名称更新不丢弃合法保存完成，提交内容保持点击时的快照', async t => {
  const h = await harness(t)
  const pending = h.handleSubmit()
  h.props.defaultName = '父组件更新描述'
  await flush()
  assert.equal(h.itemName.value, '父组件更新描述')
  assert.deepEqual(h.posts[0].payload, { name: '原始描述', secondLevelDirectoryId: 101 })
  settle(h.posts[0], 'success'); await pending
  assert.deepEqual(h.events, [['saved'], ['update:visible', false]])
  assert.deepEqual(h.messages, [['success', '保存成功']])
})
