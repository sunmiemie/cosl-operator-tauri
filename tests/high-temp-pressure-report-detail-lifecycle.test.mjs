import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/views/high-temp-pressure/components/ReportListPanel.vue', import.meta.url), 'utf8')
const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)?.[1]
assert.ok(script, '应读取实际报告中心组件')
// 仅替换依赖，执行实际详情加载、关闭和卸载逻辑；不启动应用或访问后端。
const executable = stripTypeScriptTypes(
  script.replace(/^import[\s\S]*?from ['"][^'"]+['"]\s*;?\r?\n/gm, ''),
  { mode: 'strip' },
)

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const flush = () => new Promise(resolve => setImmediate(resolve))
const report = id => ({ id, report_no: `合成报告-${id}`, instrument_sn: `SN-${id}` })

function harness({ auth = Promise.resolve(true), document, window } = {}) {
  const beforeUnmount = []
  const requests = new Map([1, 2].map(id => [id, { detail: deferred(), pdf: deferred() }]))
  const calls = { requests: [], created: [], revoked: [], errors: [], warnings: [] }
  const context = vm.createContext({
    console, Blob, Error, document, window,
    ref: value => ({ value }),
    computed: getter => ({ get value() { return getter() } }),
    defineProps: () => ({ pendingReports: [], initialTab: 'pending' }),
    defineEmits: () => () => {},
    onMounted: () => {},
    onBeforeUnmount: callback => beforeUnmount.push(callback),
    useAuth: () => ({ initAuth: () => auth, getAuthHeaders: () => ({ synthetic: true }) }),
    getHighTempPressureReportDetail: id => {
      calls.requests.push(['detail', id])
      return requests.get(id).detail.promise
    },
    downloadHighTempPressureReportPdf: id => {
      calls.requests.push(['pdf', id])
      return requests.get(id).pdf.promise
    },
    listHighTempPressureReports: () => { throw new Error('不得访问报告列表') },
    ElMessage: {
      error: message => calls.errors.push(message),
      warning: message => calls.warnings.push(message),
      success: () => {},
    },
    URL: {
      createObjectURL: blob => {
        const url = `blob:synthetic-${calls.created.length + 1}`
        calls.created.push({ url, blob })
        return url
      },
      revokeObjectURL: url => calls.revoked.push(url),
    },
  })
  vm.runInContext(`${executable}\nglobalThis.component = {
    openReportDetail, closeDetail, detailLoading, detailReport, detailPdfUrl, detailPdfBuffer,
    printAllCurves, closeCurvePreview, retryCurvePreview, curvePreviewReport, curvePreviewItems, curvePrintReady
  }`, context)
  const complete = id => {
    const buffer = new Uint8Array([id, 80, 68, 70]).buffer
    requests.get(id).detail.resolve({ success: true, data: { code: 0, data: report(id) } })
    requests.get(id).pdf.resolve({ success: true, data: buffer })
    return buffer
  }
  return { component: context.component, requests, calls, complete, unmount: () => beforeUnmount.forEach(fn => fn()) }
}

function assertClosed(component) {
  assert.equal(component.detailReport.value, null)
  assert.equal(component.detailLoading.value, false)
  assert.equal(component.detailPdfUrl.value, '')
  assert.equal(component.detailPdfBuffer.value, null)
}

test('认证仍在等待时关闭详情，认证完成也不再请求或重开报告', async () => {
  const auth = deferred()
  const { component, calls, complete } = harness({ auth: auth.promise })
  const opening = component.openReportDetail(report(1))
  component.closeDetail()
  // 兼容旧源码的错误后续请求，确保失败基线也能正常结束。
  complete(1)
  auth.resolve(true)
  await opening
  assertClosed(component)
  assert.deepEqual(calls.requests, [])
  assert.equal(calls.created.length, 0)
  assert.deepEqual(calls.errors, [])
})

test('详情及 PDF 请求中关闭，迟到的响应不能重开或创建对象地址', async () => {
  const { component, calls, complete } = harness()
  const opening = component.openReportDetail(report(1))
  await flush()
  assert.equal(calls.requests.length, 2)
  component.closeDetail()
  complete(1)
  await opening
  assertClosed(component)
  assert.equal(calls.created.length, 0)
})

test('切换至 B 且 B 先完成后，A 的迟到响应不能替换详情或 PDF', async () => {
  const { component, calls, complete } = harness()
  const first = component.openReportDetail(report(1))
  await flush()
  component.closeDetail()
  const second = component.openReportDetail(report(2))
  await flush()
  const secondBuffer = complete(2)
  await second
  const secondUrl = component.detailPdfUrl.value
  complete(1)
  await first
  assert.equal(component.detailReport.value.id, 2)
  assert.equal(component.detailPdfBuffer.value, secondBuffer)
  assert.equal(component.detailPdfUrl.value, secondUrl)
  assert.equal(component.detailLoading.value, false)
  assert.equal(calls.created.length, 1)
  assert.deepEqual(calls.revoked, [])
})

for (const outcome of ['成功', '失败']) {
  test(`B 仍在加载时，A 的迟到${outcome}不影响 B 的等待状态或提示`, async () => {
    const { component, requests, calls, complete } = harness()
    const first = component.openReportDetail(report(1))
    await flush()
    component.closeDetail()
    const second = component.openReportDetail(report(2))
    await flush()
    if (outcome === '成功') complete(1)
    else {
      requests.get(1).detail.reject(new Error('过期请求失败'))
      requests.get(1).pdf.resolve({ success: false, error: '过期 PDF 失败' })
    }
    await first
    try {
      assert.equal(component.detailReport.value.id, 2)
      assert.equal(component.detailLoading.value, true)
      assert.equal(component.detailPdfUrl.value, '')
      assert.equal(component.detailPdfBuffer.value, null)
      assert.equal(calls.created.length, 0)
      assert.deepEqual(calls.errors, [])
      assert.deepEqual(calls.warnings, [])
    } finally {
      complete(2)
      await second
    }
  })
}

test('组件卸载后迟到详情与 PDF 不再恢复状态或创建对象地址', async () => {
  const { component, calls, complete, unmount } = harness()
  const opening = component.openReportDetail(report(1))
  await flush()
  unmount()
  complete(1)
  await opening
  assertClosed(component)
  assert.equal(calls.created.length, 0)
  assert.deepEqual(calls.errors, [])
})

test('正常预览保留对应 PDF，并在切换、关闭和卸载时只回收一次地址', async () => {
  const { component, calls, complete, unmount } = harness()
  const first = component.openReportDetail(report(1))
  const firstBuffer = complete(1)
  await first
  assert.equal(component.detailReport.value.id, 1)
  assert.equal(component.detailPdfBuffer.value, firstBuffer)
  assert.equal(component.detailLoading.value, false)
  assert.equal(await calls.created[0].blob.arrayBuffer().then(buffer => new Uint8Array(buffer)[0]), 1)
  const firstUrl = component.detailPdfUrl.value
  const second = component.openReportDetail(report(2))
  assert.deepEqual(calls.revoked, [firstUrl])
  const secondBuffer = complete(2)
  await second
  assert.equal(component.detailPdfBuffer.value, secondBuffer)
  const secondUrl = component.detailPdfUrl.value
  component.closeDetail()
  unmount()
  assertClosed(component)
  assert.deepEqual(calls.revoked, [firstUrl, secondUrl])
})

test('当前详情失败仍显示错误并结束加载，不创建 PDF 地址', async () => {
  const { component, requests, calls } = harness()
  const opening = component.openReportDetail(report(1))
  requests.get(1).detail.resolve({ success: false, error: '合成详情失败' })
  requests.get(1).pdf.resolve({ success: true, data: new ArrayBuffer(4) })
  await opening
  assert.equal(component.detailLoading.value, false)
  assert.deepEqual(calls.errors, ['合成详情失败'])
  assert.equal(calls.created.length, 0)
})

test('已完成预览直接卸载时回收当前 PDF 地址', async () => {
  const { component, calls, complete, unmount } = harness()
  const opening = component.openReportDetail(report(1))
  complete(1)
  await opening
  const url = component.detailPdfUrl.value
  unmount()
  assert.equal(component.detailPdfUrl.value, '')
  assert.equal(component.detailPdfBuffer.value, null)
  assert.deepEqual(calls.revoked, [url])
})

test('当前详情成功但 PDF 失败时保留详情并提示预览不可用', async () => {
  const { component, requests, calls } = harness()
  const opening = component.openReportDetail(report(1))
  requests.get(1).detail.resolve({ success: true, data: { code: 0, data: report(1) } })
  requests.get(1).pdf.resolve({ success: false, error: '合成 PDF 失败' })
  await opening
  assert.equal(component.detailReport.value.id, 1)
  assert.equal(component.detailLoading.value, false)
  assert.equal(component.detailPdfUrl.value, '')
  assert.equal(component.detailPdfBuffer.value, null)
  assert.deepEqual(calls.errors, [])
  assert.deepEqual(calls.warnings, ['合成 PDF 失败'])
  assert.equal(calls.created.length, 0)
})

// 仅模拟 iframe、图片加载和打印窗口，不调用实际打印服务。
function printHarness({ broken = false } = {}) {
  const frames = []
  const element = () => ({ appendChild() {} })
  const document = {
    body: element(),
    createElement() {
      const frame = {
        style: {}, setAttribute() {}, images: [], prints: 0, removed: false,
        remove() { frame.removed = true },
        contentWindow: { focus() {}, print() { frame.prints++ } },
        contentDocument: {
          open() {}, write() {}, close() {}, body: element(),
          createElement(tag) {
            if (tag !== 'img') return element()
            const first = frame.images.length === 0
            const image = { complete: first || broken, naturalWidth: first ? 800 : 0 }
            frame.images.push(image)
            return image
          },
        },
      }
      frames.push(frame)
      return frame
    },
  }
  const { component, calls, unmount } = harness({ document, window: { setTimeout() {} } })
  component.curvePreviewReport.value = report(1)
  component.curvePreviewItems.value = [1, 2].map(index => ({
    index, title: '曲线' + index, blobUrl: 'blob:curve-' + index, error: '',
  }))
  function start() {
    const done = component.printAllCurves()
    const frame = frames.at(-1)
    const image = frame.images[1]
    return {
      done, frame,
      load() { image.naturalWidth = 800; image.onload() },
      fail() { image.onerror() },
    }
  }
  return { start, component, calls, unmount }
}

test('所有曲线加载完成后只打印一次并在打印结束后移除页面', async () => {
  const { start } = printHarness()
  const job = start()
  assert.deepEqual(job.frame.images.map(image => image.src), ['blob:curve-1', 'blob:curve-2'])
  assert.equal(job.frame.prints, 0)
  job.load()
  await job.done
  assert.equal(job.frame.prints, 1)
  job.frame.contentWindow.onafterprint()
  assert.ok(job.frame.removed)
})

for (const broken of [true, false]) {
  test(`第二张曲线${broken ? '已损坏' : '加载失败'}时阻止整份打印并提示重新加载`, async () => {
    const { start, component, calls } = printHarness({ broken })
    const job = start()
    if (!broken) job.fail()
    await job.done
    assert.equal(job.frame.prints, 0)
    assert.ok(job.frame.removed)
    assert.equal(component.curvePrintReady.value, false)
    assert.equal(component.curvePreviewItems.value[0].error, '')
    assert.ok(component.curvePreviewItems.value[1].error)
    assert.equal(calls.errors.length + calls.warnings.length, 1)
  })
}

for (const action of ['关闭', '卸载', '重新加载']) {
  test(`${action}曲线预览后图片才加载完成时不再打印`, async () => {
    const { start, component, calls, unmount } = printHarness()
    const job = start()
    if (action === '关闭') component.closeCurvePreview()
    if (action === '卸载') unmount()
    if (action === '重新加载') component.retryCurvePreview()
    job.load()
    await job.done
    assert.equal(job.frame.prints, 0)
    assert.ok(job.frame.removed)
    assert.deepEqual(calls.errors, [])
  })
}

test('上一份曲线的打印结束事件或迟到的加载错误不干扰新打印', async () => {
  const { start, calls } = printHarness()
  const first = start()
  first.load()
  await first.done
  const second = start()
  const current = start()
  first.frame.contentWindow.onafterprint()
  assert.equal(current.frame.removed, false)
  second.fail()
  await second.done
  assert.equal(second.frame.prints, 0)
  assert.deepEqual([...calls.errors, ...calls.warnings], [])
  current.load()
  await current.done
  assert.equal(current.frame.prints, 1)
})
