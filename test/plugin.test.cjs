// dsh-unsent-drafts 回归测试（合并版）
// 覆盖：模块加载/apply、草稿解析、键枚举、备份合并、CSS 合规断言
// 运行：node test/plugin.test.js  （需 node >= 18）
'use strict'
const fs = require('fs')
const vm = require('vm')
const path = require('path')

const ROOT = path.join(__dirname, '..')
let ok = true
let n = 0
function check(name, cond, extra) {
  n++
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + JSON.stringify(extra === undefined ? '' : extra)))
  if (!cond) ok = false
}

// ---------- 1) 模块加载 + apply（模拟 DSH ModuleLoader 与 Cordis Proxy ctx）----------
const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
let captured = null
const lsData = new Map([
  ['dsh.conversation.session-a', JSON.stringify({ draft: { text: '你好', references: [] }, view: null })],
  ['dsh.sessions.current', JSON.stringify({ sessionId: 'session-a' })],
])
const sandbox = {
  window: {
    __ModuleLoader__: { load(m) { captured = m } },
    localStorage: {
      get length() { return lsData.size },
      key: (i) => [...lsData.keys()][i] ?? null,
      getItem: (k) => lsData.get(k) ?? null,
      setItem: (k, v) => lsData.set(k, String(v)),
      removeItem: (k) => lsData.delete(k),
    },
    addEventListener() {}, removeEventListener() {},
  },
  document: { getElementById: () => null, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), head: { appendChild() {} } },
  console, navigator: {}, location: { origin: 'test://x' },
  AbortController, setTimeout, clearInterval, setInterval: () => 0,
}
vm.createContext(sandbox)
try { vm.runInContext(src, sandbox, { filename: 'client.js' }); check('client.js 可编译并注册到 ModuleLoader', !!captured) }
catch (e) { check('client.js 可编译并注册到 ModuleLoader', false, e.message) }

const fakeReact = {
  createElement: () => ({}),
  Component: class { constructor(p) { this.props = p; this.state = {} } },
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
}
const INJECTED = new Set(['slots', 'locale', 'sessions', 'uiWorkspace', 'layout'])
const services = {
  sessions: { list: { getSnapshot: () => ({ byId: { 'session-a': { id: 'session-a', displayTitle: '测试会话', blank: true, running: false } } }) }, search: async () => ({ items: [] }) },
  uiWorkspace: { openSession() {}, startSession() {} },
  layout: { selectPanel() {} },
}
const ctxProxy = new Proxy({}, {
  get(_t, prop) {
    if (prop === 'get') return (name) => services[name]
    if (prop === 'effect') return (fn) => { fn(); return () => {} }
    if (prop === 'locale') return { register: () => () => {} }
    if (prop === 'slots') return {
      inject: (_n, fn) => { fn(); return () => {} },
      register: () => () => {},
    }
    if (INJECTED.has(prop)) return services[prop]
    if (prop in services) throw new Error(`cannot get property "${String(prop)}" without inject`)
    return undefined
  },
})
let mod = null
const registered = []
try {
  mod = captured.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected require ' + name) })
  // register 捕获
  const origSlots = ctxProxy.slots
  const capCtx = new Proxy({ ...ctxProxy }, {
    get(_t, prop) {
      if (prop === 'slots') return {
        inject: origSlots.inject,
        register: (opts, comp) => { registered.push(opts); return () => {} },
      }
      return ctxProxy[prop]
    },
  })
  mod.apply(capCtx)
  check('apply 在 Cordis Proxy 语义下不抛', true)
} catch (e) { check('apply 在 Cordis Proxy 语义下不抛', false, e.message) }
check('inject 声明完整（slots/locale/sessions/uiWorkspace/layout）',
  ['slots', 'locale', 'sessions', 'uiWorkspace', 'layout'].every((x) => mod.inject.includes(x)), mod.inject)
check('注册了 main 面板 + sidebar 行', registered.some((r) => r.name === 'main' && r.key === 'unsent-drafts')
  && registered.some((r) => r.id === 'unsent-drafts'), registered)

// ---------- 2) 草稿解析（真实磁盘记录格式）----------
const real = '{"draft":{"text":"dsh web authentication required; reopen the URL printed by dsh web.\\nliu\'lan\'qi","references":[]},"view":null,"viewRequest":null}'
const core = src.slice(src.indexOf('const PANEL_ID'), src.indexOf('// ------------------------------------------------------------------\n    // 注册'))
const lsStore = new Map()
const api = new Function('lsStore', `
  const React = { createElement() {}, Component: function () {} }
  const window = { localStorage: {
    get length() { return lsStore.size },
    key: (i) => [...lsStore.keys()][i] ?? null,
    getItem: (k) => lsStore.has(k) ? lsStore.get(k) : null,
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
  } }
  const setInterval = () => 0; const clearInterval = () => {}
  ${core}
  return { parseStoredDraft, enumerateKeys, mergeIntoBackup, readBackup, collectItems, relTime, removeBackupEntry, buildExportData }
`)(lsStore)
const pd = api.parseStoredDraft(JSON.parse(real))
check('真实草稿格式解析（结构化 draft.text）', pd && pd.text.startsWith('dsh web authentication'), pd)
check('空文本不算草稿', api.parseStoredDraft({ draft: { text: '  ', references: [] } }) === null)
check('纯字符串旧格式兼容', api.parseStoredDraft({ draft: 'abc' }).text === 'abc')

// ---------- 3) 键枚举（Object.keys 返回空的 Chromium 行为）----------
const proxyLS = new Proxy({}, {
  ownKeys: () => [],
  getOwnPropertyDescriptor: () => undefined,
  get(_t, k) {
    if (k === 'length') return 2
    if (k === 'key') return (i) => ['k1', 'k2'][i] ?? null
    if (k === 'getItem') return () => null
    return undefined
  },
})
check('Object.keys 为空时仍枚举到键', api.enumerateKeys(proxyLS).length === 2)

// ---------- 4) 备份合并 ----------
api.mergeIntoBackup([{ sessionId: 's1', text: 'v1', refCount: 0 }])
api.mergeIntoBackup([{ sessionId: 's1', text: 'v2', refCount: 0 }])
const b = api.readBackup().filter((e) => e.sessionId === 's1')
check('备份同会话多版本保留且按 seq 定序', b.length === 2 && b[0].text === 'v2', b.map((e) => e.text))
api.mergeIntoBackup([{ sessionId: 's1', text: 'v2', refCount: 0 }])
check('相同文本去重', api.readBackup().filter((e) => e.sessionId === 's1').length === 2)
check('relTime 相对时间', api.relTime(Date.now()) === '刚刚' && api.relTime(Date.now() - 5 * 60000) === '5 分钟前')

// ---------- 5) CSS 合规断言（前端规范硬规则 7）----------
const hexBad = []
src.split('\n').forEach((l, i) => {
  const m = l.match(/#[0-9a-fA-F]{3,8}\b/g)
  if (!m) return
  for (const c of m) {
    const idx = l.indexOf(c)
    const isFallback = /var\(\s*--dsw-alias-[^)]*$/.test(l.slice(Math.max(0, idx - 60), idx))
    if (!isFallback) hexBad.push('L' + (i + 1) + ' ' + c)
  }
})
check('无非 fallback 硬编码色值（规范硬规则 7）', hexBad.length === 0, hexBad)
const staleTok = src.match(/--dsw-alias-(text-primary|text-secondary|text-tertiary|border-primary|border-strong|state-warning-primary|state-info-primary)/g) || []
check('无失效 token 名（对照 Theme.listTokens）', staleTok.length === 0, [...new Set(staleTok)])
check('字号只用 11/13/16/20 档（含内联样式）', (() => {
  const sizes = [
    ...src.matchAll(/font-size:\s*([0-9.]+)px/g).map((m) => m[1]),
    ...src.matchAll(/fontSize:\s*'([0-9.]+)px'/g).map((m) => m[1]),
  ]
  return sizes.every((s2) => ['11', '13', '16', '20'].includes(s2))
})(), [...new Set([
  ...src.matchAll(/font-size:\s*([0-9.]+)px/g).map((m) => m[1]),
  ...src.matchAll(/fontSize:\s*'([0-9.]+)px'/g).map((m) => m[1]),
])])
check('主操作按钮已收敛：无 primary 类、行内无「跳回」按钮', !src.includes('dshud-btn.primary')
  && !src.includes("key: 'go'"))
check('整行可点即跳回：主行 button 的 onClick 调 onJump', src.includes("onClick: () => { onJump(item.sessionId) }"))
check('retain 假成功已移除：不再调用 s.retain', !/const ref = s\.retain\(/.test(src))
check('两段式确认已接入（单条删除 + 清空备份）', /onRemoveOneConfirmed/.test(src) && /onClearBackupConfirmed/.test(src))
check('全文展开已接入', /dshud-fulltext/.test(src) && /onToggleExpand/.test(src))
check('空态主按钮已接入（startSession）', /onNewSession/.test(src) && src.includes('ws.startSession()'))
check('面板挂载停后台采集、卸载恢复', src.includes('stopWatcher()\n        refresh()')
  && /clearInterval\(t\)[\s\S]{0,200}startWatcher\(\)/.test(src))
check('shortId 剥掉 session- 前缀（截图实锤 bug）', (() => {
  const m = src.match(/function shortId\(id\) \{[\s\S]*?\n    \}/)
  if (!m) return false
  const fn = new Function('return (' + m[0].replace(/^function shortId\(id\) \{/, 'function (id) {') + ')')()
  return fn('session-1d3935bc-01d1-4804-ac23-0a2b1d5d8e00') === '1d3935bc'
    && fn('plain-id-value-x') === 'plain-id'
})())
check('批量删除 removeBackupEntries 已接入', /function removeBackupEntries\(/.test(src)
  && /onDeleteSelected/.test(src))
check('行结构三段式：勾选框仅备份条目 + dshud-main 主列', src.includes("className: 'dshud-check'")
  && /fromBackup\s*\?\s*h\('input', \{[\s\S]*?dshud-check/.test(src)
  && src.includes("className: 'dshud-main'"))
check('批量操作条已接入（删除所选/全选孤立/取消）', /selectOrphans/.test(src)
  && src.includes("'全选孤立（'") && src.includes("'取消选择'"))
check('批量操作条用中性底而非黄底（对比度反馈）', src.includes("className: 'dshud-batch'")
  && !src.includes("'dshud-tip' + (batchArm"))
check('一键清空全部备份已上移到明面、诊断区无重复入口', src.includes("'一键清空全部备份（'")
  && !src.includes("key: 'cb-btn'"))
check('备份导出已接入（buildExportData + 下载入口）', (() => {
  const ls2 = new Map([['dsh.unsent-drafts.backup.v1', JSON.stringify({ version: 1, entries: [{ sessionId: 's9', text: '备份内容', refCount: 0, savedAt: 1, seq: 1 }] })]])
  const api2 = new Function('lsStore', `
    const React = { createElement() {}, Component: function () {} }
    const window = { localStorage: {
      get length() { return lsStore.size },
      key: (i) => [...lsStore.keys()][i] ?? null,
      getItem: (k) => lsStore.has(k) ? lsStore.get(k) : null,
      setItem: (k, v) => lsStore.set(k, String(v)),
      removeItem: (k) => lsStore.delete(k),
    } }
    const setInterval = () => 0; const clearInterval = () => {}
    ${core}
    return { buildExportData }
  `)(ls2)
  const d = api2.buildExportData()
  return d && d.app === 'dsh-unsent-drafts' && d.backupEntries.length === 1
    && d.backupEntries[0].text === '备份内容' && typeof d.exportedAt === 'string'
})())
check('导出按钮已接入面板', src.includes("'导出备份'") && /onExport/.test(src))
check('间距落在 4 的倍数刻度（8/12/16/24）', (() => {
  // margin 后不允许字母（排除 marginTop）；值在逗号/分号/花括号前截断
  const sp = [...src.matchAll(/(?:gap|padding|margin)(?![A-Za-z])[^:;{}]*:\s*([^;,{}]+)[;,}]/g)].map((m) => m[1])
  const bad = []
  for (const v of sp) {
    for (const num of v.match(/\d+(?:\.\d+)?px/g) || []) {
      const f = parseFloat(num)
      if (f !== 0 && f !== 1 && f !== 2 && f % 4 !== 0) bad.push(num)
    }
  }
  return bad.length === 0
})(), (() => {
  const sp = [...src.matchAll(/(?:gap|padding|margin)(?![A-Za-z])[^:;{}]*:\s*([^;,{}]+)[;,}]/g)].map((m) => m[1]).join(' | ')
  const bad = []
  for (const v of sp.split(' | ')) for (const num of v.match(/\d+(?:\.\d+)?px/g) || []) { const f = parseFloat(num); if (f !== 0 && f !== 1 && f !== 2 && f % 4 !== 0) bad.push(num) }
  return [...new Set(bad)]
})())

console.log('\n' + n + ' checks, ' + (ok ? 'ALL PASS' : 'SOME FAILED'))
process.exit(ok ? 0 : 1)
