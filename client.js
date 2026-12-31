/**
 * dsh-unsent-drafts — 浏览器半身：找回切换会话后丢失的未发送草稿。
 *
 * ## 问题
 *
 * DSH 的侧栏规则：只有「当前」那一行空白会话显示，其他空白会话行被隐藏。
 * 于是「新建会话 → 打了字没发 → 切到别的会话」之后，那个会话从侧栏消失，
 * 用户既切不回去，也看不到自己打了什么。
 *
 * 但草稿与会话其实都还在：草稿持久化在浏览器 localStorage，空白会话也被
 * 持久化、仍在会话目录里。缺的只是一个入口。
 *
 * ## 做法
 *
 * 扫描 localStorage 里所有「带草稿」的键 → 用 sessionId 去会话目录查标题 →
 * 侧栏注册一个「未发送草稿」行 + 一个 main 面板 → 点某条就切回该会话，
 * 草稿由 DSH 自身的恢复机制回填。
 *
 * ## 注册契约（全部来自本机实测，未凭记忆写）
 *
 * - 侧栏行 + 主面板：参考 dsh-cost-tracker/client.js L2594-2665 与
 *   dshmarket 的官方实现——
 *     ctx.slots.inject('sidebar.panellist', () => {
 *       ctx.slots.register({ name: 'main', key: PANEL_ID, locale: ns }, Panel)
 *       ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order, label, locale: ns }, Icon)
 *     })
 *   并且整段必须包在 ctx.effect() 里：**slot 在 apply 早期尚未建立，
 *   裸调用 register 会被静默丢弃**（2026-10-21 实测踩坑，见 cost-tracker 注释）。
 * - locale：ctx.effect(() => ctx.locale.register(ns, { zh: {...}, en: {...} }))
 * - inject：['slots', 'locale']
 * - 整个 apply 包 try/catch：前端插件抛异常会让 DSH 判定启动失败。
 *
 * ## 不猜的部分
 *
 * 草稿键名 / 会话目录接口 / 切会话接口都不是本文件假定的：
 *   - 草稿扫描是**前缀自适应**的——扫全部 localStorage 键，只认「解析后是
 *     对象且 .draft 有非空文本」的那些，sessionId 从对象字段或键名尾部取。
 *     默认前缀 dsh.conversation. 只作为面板里的提示，不是硬编码依赖。
 *   - 切会话是一条尝试链（uiWorkspace.openSession → sessions.retain），
 *     每一步的结果都写进面板的「诊断」区，失败时用户能看到究竟哪步不行。
 */

window.__ModuleLoader__.load({
  id: 'dsh-unsent-drafts',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    /**
     * ⚠️ hooks 不能在模块级解构。
     *
     * 宿主可能把 React 实例替换/重新加载（HMR、多份 React），模块级解构会拿到
     * 一份过期的 useState/useEffect，调用时直接抛
     * "Invalid hook call / dispatcher is null"，表现就是面板白屏。
     * 这里每次渲染都从当前 React 对象上现取。
     */
    function useReact() {
      return React
    }

    // ------------------------------------------------------------------
    // 常量
    // ------------------------------------------------------------------

    const PANEL_ID = 'unsent-drafts'
    const NAMESPACE = 'unsent-drafts'

    /** 面板里提示用的默认前缀；扫描不依赖它（见文件头） */
    const HINT_PREFIX = 'dsh.conversation.'

    /** 预览截断长度 */
    const PREVIEW_LIMIT = 60
    /** 单次扫描最多解析多少个键（防止超大 localStorage 卡死面板） */
    const SCAN_LIMIT = 500
    /** 单个值超过这个大小就跳过（草稿不可能有 1MB） */
    const VALUE_MAX_BYTES = 512 * 1024
    /** 实时同步的轮询间隔（storage 事件只在同页面其他标签页触发，这里靠自己轮询） */
    const SYNC_INTERVAL_MS = 1200

    /**
     * 插件自己的草稿备份键。
     *
     * 为什么要备份：DSH 在会话切换时会把草稿搬到新会话并把源会话清空
     * （`from.setDraft("")`），跨工作区切换尤其明显。等用户切走再回来看，
     * localStorage 里那条记录已经是空串，任何「事后扫描」都捞不到。
     * 所以插件必须自己持续记录「曾经出现过的非空草稿」。
     */
    const BACKUP_KEY = 'dsh.unsent-drafts.backup.v1'
    /** 备份最多保留多少条（防 localStorage 无限增长） */
    const BACKUP_LIMIT = 200
    /** 同一会话的草稿最多保留几个历史版本 */
    const BACKUP_PER_SESSION = 5

    /** 宿主 ctx：切会话用。模块作用域，组件闭包外也能读 */
    let hostCtx = null

    // ------------------------------------------------------------------
    // 草稿解析
    // ------------------------------------------------------------------

    /**
     * 把 localStorage 里的一条记录解成 { text, references }。
     *
     * draft 有两种历史格式，必须都兼容：
     *   - 纯字符串（早期）："abc"
     *   - 结构化对象（新）：{ text: "abc", references: [...] }
     * 以及 null / 空串 / 只有空白 → 一律返回 null（不算有草稿）。
     */
    function parseStoredDraft(parsed) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const draft = parsed.draft
      let text = ''
      let references = []
      if (typeof draft === 'string') {
        text = draft
      } else if (draft && typeof draft === 'object' && !Array.isArray(draft)) {
        if (typeof draft.text === 'string') text = draft.text
        if (Array.isArray(draft.references)) references = draft.references
      } else {
        return null
      }
      if (!text.trim()) return null
      return { text, references }
    }

    /** 从一条记录里取 sessionId：先看对象字段，再退回键名尾部 */
    function extractSessionId(key, parsed) {
      for (const f of ['sessionId', 'session', 'conversationId', 'id']) {
        const v = parsed[f]
        if (typeof v === 'string' && v) return v
      }
      const i = key.lastIndexOf('.')
      if (i > 0 && i < key.length - 1) return key.slice(i + 1)
      return key
    }

    /** 键的前缀（诊断用）：最后一个 '.' 之前的部分 */
    function prefixOf(key) {
      const i = key.lastIndexOf('.')
      return i > 0 ? key.slice(0, i + 1) : '(no-dot)'
    }

    /**
     * 枚举 localStorage 的全部键。
     *
     * ⚠️ 不能只用 Object.keys(localStorage)：Storage 是「具名属性」宿主对象，
     * 在部分 Chromium/Electron 构建里 Object.keys() 会返回空数组，症状就是
     * 面板能打开但永远显示「没有未发送草稿」。这里用 length/key(i) 为主、
     * Object.keys 做并集兜底，两条路都走一遍。
     */
    function enumerateKeys(ls) {
      const out = []
      const seen = new Set()
      const push = (k) => {
        if (typeof k === 'string' && k && !seen.has(k)) { seen.add(k); out.push(k) }
      }
      try {
        const n = typeof ls.length === 'number' ? ls.length : 0
        for (let i = 0; i < n; i++) {
          try { push(ls.key(i)) } catch { /* 单个键取失败不影响其他 */ }
        }
      } catch { /* length/key 不可用时退回 Object.keys */ }
      try {
        for (const k of Object.keys(ls)) push(k)
      } catch { /* 忽略 */ }
      return out
    }

    /**
     * 扫描 localStorage。
     * 返回 { items, total, prefixes, error }——永远不抛。
     *
     * items: [{ key, sessionId, text, refCount }]
     */
    function scanDrafts() {
      let ls = null
      try {
        ls = (typeof window !== 'undefined' && window.localStorage) || null
      } catch {
        ls = null
      }
      if (!ls) {
        return { items: [], total: 0, prefixes: {}, error: '读不到 window.localStorage' }
      }

      let keys = []
      try {
        keys = enumerateKeys(ls)
      } catch (e) {
        return { items: [], total: 0, prefixes: {}, sample: [], error: '枚举 localStorage 失败：' + errMsg(e) }
      }
      if (keys.length === 0) {
        let len = -1
        try { len = ls.length } catch { /* 忽略 */ }
        return {
          items: [], total: 0, prefixes: {}, sample: [], parseFailed: 0, noDraft: 0,
          error: '枚举到 0 个键（localStorage.length=' + len + '）。可能是页面无存储权限，或键不在本页 origin 下。',
        }
      }

      const items = []
      const prefixes = {}
      const sample = []
      let parseFailed = 0
      let noDraft = 0

      for (const key of keys) {
        if (items.length >= SCAN_LIMIT) break
        if (sample.length < 8) sample.push(key)
        let raw = null
        try {
          raw = ls.getItem(key)
        } catch {
          continue
        }
        if (!raw || raw.length > VALUE_MAX_BYTES) continue

        let parsed = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          parseFailed++
          continue
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue

        const d = parseStoredDraft(parsed)
        if (!d) {
          noDraft++
          continue
        }

        const p = prefixOf(key)
        prefixes[p] = (prefixes[p] || 0) + 1
        items.push({
          key,
          sessionId: extractSessionId(key, parsed),
          text: d.text,
          refCount: d.references.length,
        })
      }

      items.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
      return {
        items,
        total: keys.length,
        prefixes,
        sample,
        parseFailed,
        noDraft,
        error: null,
      }
    }

    function errMsg(e) {
      return e && e.message ? e.message : String(e)
    }

    // ------------------------------------------------------------------
    // 草稿备份（对抗 DSH 切换会话时清空草稿）
    // ------------------------------------------------------------------

    /**
     * 读取备份。返回 { entries: [{ sessionId, text, refCount, savedAt }] }。
     * 结构损坏时返回空表并重建，绝不抛。
     */
    function readBackup() {
      try {
        const ls = (typeof window !== 'undefined' && window.localStorage) || null
        if (!ls) return []
        const raw = ls.getItem(BACKUP_KEY)
        if (!raw) return []
        const parsed = JSON.parse(raw)
        if (!parsed || !Array.isArray(parsed.entries)) return []
        return parsed.entries.filter((e) => e && typeof e.sessionId === 'string' && typeof e.text === 'string')
      } catch {
        return []
      }
    }

    /**
     * 把一次扫描结果并进备份。
     *
     * 规则：
     *   - 只记非空文本
     *   - 同一会话同一文本不重复记（按 sessionId+text 去重）
     *   - 同一会话最多留 BACKUP_PER_SESSION 条，保留最新的
     *   - 总量超过 BACKUP_LIMIT 时丢最旧的
     * 写入失败（配额满等）静默忽略，不影响面板。
     */
    function mergeIntoBackup(items) {
      if (!items || items.length === 0) return
      try {
        const ls = (typeof window !== 'undefined' && window.localStorage) || null
        if (!ls) return

        const bySession = new Map()
        let maxSeq = 0
        for (const e of readBackup()) {
          if (!bySession.has(e.sessionId)) bySession.set(e.sessionId, [])
          bySession.get(e.sessionId).push(e)
          if (typeof e.seq === 'number' && e.seq > maxSeq) maxSeq = e.seq
        }

        const now = Date.now()
        // ⚠️ 不能只靠 savedAt 排序：同一毫秒内多次写入会并列，裁剪时
        // 可能把最新的丢掉、留下最旧的（测试实测复现过）。用单调 seq 定序。
        for (const it of items) {
          const text = it && typeof it.text === 'string' ? it.text : ''
          if (!text.trim()) continue
          const sessionId = it.sessionId
          const list = bySession.get(sessionId) || []
          const same = list.find((e) => e.text === text)
          if (same) {
            same.savedAt = now
            same.seq = ++maxSeq
            if (it.refCount > same.refCount) same.refCount = it.refCount
            continue
          }
          maxSeq += 1
          list.push({
            sessionId,
            text,
            refCount: it.refCount || 0,
            savedAt: now,
            seq: maxSeq,
          })
          bySession.set(sessionId, list)
        }

        // 每个会话裁剪到最新 N 条（按 seq 倒序取前 N）
        let entries = []
        for (const list of bySession.values()) {
          list.sort((a, b) => (b.seq || 0) - (a.seq || 0))
          entries.push(...list.slice(0, BACKUP_PER_SESSION))
        }
        // 全局裁剪
        entries.sort((a, b) => (b.seq || 0) - (a.seq || 0))
        entries = entries.slice(0, BACKUP_LIMIT)

        ls.setItem(BACKUP_KEY, JSON.stringify({ version: 1, entries }))
      } catch { /* 配额满等情况：备份是增强功能，失败不影响主流程 */ }
    }

    /** 清空备份 */
    function clearBackup() {
      try {
        const ls = (typeof window !== 'undefined' && window.localStorage) || null
        if (ls) ls.removeItem(BACKUP_KEY)
        return true
      } catch {
        return false
      }
    }

    /**
     * 组装导出数据（纯函数，便于测试）。
     * 导出的是备份条目 + 实时草稿快照：备份是「历史副本」，实时是「当前仍在的」，
     * 都属于使用者可能想落盘的内容。
     */
    function buildExportData() {
      const scan = scanDrafts()
      return {
        app: 'dsh-unsent-drafts',
        version: 1,
        exportedAt: new Date().toISOString(),
        liveCount: scan.items.length,
        backupEntries: readBackup(),
        liveDrafts: scan.items.map((it) => ({
          sessionId: it.sessionId,
          text: it.text,
          refCount: it.refCount,
          source: 'live',
        })),
      }
    }

    /**
     * 触发浏览器下载（Blob + a[download]）。
     * client 半身没有文件系统权限，落盘走浏览器下载是唯一路径。
     */
    function downloadExport() {
      try {
        const data = buildExportData()
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
        a.href = url
        a.download = 'dsh-unsent-drafts-' + stamp + '.json'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => { try { URL.revokeObjectURL(url) } catch { /* 忽略 */ } }, 2000)
        return { ok: true, count: data.backupEntries.length + data.liveDrafts.length }
      } catch (e) {
        return { ok: false, reason: errMsg(e) }
      }
    }

    /**
     * 常驻采集器。
     *
     * ⚠️ 这是备份功能能否生效的**关键**：如果只在面板打开时才扫描，
     * 那用户「打完字 → 切走 → 再打开面板」的路径下，DSH 早在切走时
     * 就把草稿清空了，插件此时才开始扫，永远是空的。
     *
     * 所以采集必须在插件加载后就启动、一直跑，与面板是否打开无关。
     * 间隔比面板轮询略长（面板可见时才需要 1.2s 的跟手度）。
     */
    const WATCH_INTERVAL_MS = 2000
    let watcherTimer = null
    let watcherStats = { ticks: 0, captured: 0, lastError: null }

    function startWatcher() {
      if (watcherTimer !== null) return
      const tick = () => {
        try {
          const scan = scanDrafts()
          if (scan.error) {
            watcherStats.lastError = scan.error
            return
          }
          watcherStats.lastError = null
          watcherStats.ticks += 1
          if (scan.items.length > 0) {
            const before = readBackup().length
            mergeIntoBackup(scan.items)
            const after = readBackup().length
            if (after > before) watcherStats.captured += after - before
          }
        } catch (e) {
          watcherStats.lastError = errMsg(e)
        }
      }
      tick()
      try {
        watcherTimer = setInterval(tick, WATCH_INTERVAL_MS)
      } catch {
        watcherTimer = null
      }
    }

    function stopWatcher() {
      if (watcherTimer === null) return
      try { clearInterval(watcherTimer) } catch { /* 忽略 */ }
      watcherTimer = null
    }

    /**
     * 汇总要展示的草稿：实时 ∪ 历史备份。
     *
     * 同一会话只出一行，实时优先（`source: 'live'`）；实时已经为空、
     * 但插件曾记录过内容的，出一行 `source: 'backup'`，即「DSH 已清空，
     * 但从备份救回」。这正是切换会话丢草稿后的恢复路径。
     */
    function collectItems() {
      const scan = scanDrafts()
      // 先把这次看到的实录进备份，再回头读——顺序不能反
      try { mergeIntoBackup(scan.items) } catch { /* 备份失败不影响展示 */ }

      const bySession = new Map()

      // 备份先铺一遍（同会话取最新一条）
      for (const e of readBackup()) {
        const cur = bySession.get(e.sessionId)
        if (!cur || (e.savedAt || 0) > (cur.savedAt || 0)) {
          bySession.set(e.sessionId, {
            key: 'backup:' + e.sessionId,
            sessionId: e.sessionId,
            text: e.text,
            refCount: e.refCount || 0,
            savedAt: e.savedAt || 0,
            source: 'backup',
          })
        }
      }

      // 实时覆盖同名会话
      for (const it of scan.items) {
        bySession.set(it.sessionId, {
          key: it.key,
          sessionId: it.sessionId,
          text: it.text,
          refCount: it.refCount,
          savedAt: Date.now(),
          source: 'live',
        })
      }

      const items = [...bySession.values()]
      // 实时在前，其次按时间倒序
      items.sort((a, b) => {
        if (a.source !== b.source) return a.source === 'live' ? -1 : 1
        return (b.savedAt || 0) - (a.savedAt || 0)
      })

      return { items, scan, backupTotal: readBackup().length }
    }

    // ------------------------------------------------------------------
    // 会话目录
    // ------------------------------------------------------------------

    /**
     * 安全取一个 Client 服务。
     *
     * ⚠️ 不能直接写 ctx.uiWorkspace / ctx.sessions：Cordis 的 Context 用 Proxy
     * 拦截属性访问，未在 inject 里声明的服务会**直接抛**
     * `cannot get property "x" without inject`（我们第一版就是这么白屏的）。
     * ctx.get(name) 是合法的按名取值，未挂载时返回 undefined，不会抛。
     */
    function svc(name) {
      try {
        if (!hostCtx) return null
        const v = typeof hostCtx.get === 'function' ? hostCtx.get(name) : undefined
        return v || null
      } catch {
        return null
      }
    }

    /**
     * 读会话目录（标题/blank/等）。
     *
     * ⚠️ 用 sessions.list 快照，不用 sessions.search：
     *   - `search(query, signal)` 文档要求 query **非空**（"non-blank literal phrase"），
     *     传空串属于未定义用法，之前只是碰巧能返回数据。
     *   - SessionSearchResultItem 只有 { sessionId, snippet }，**没有标题**，
     *     拿它当目录用本来就是错的。
     *
     * sessions.list 是 ObservableSnapshot<SessionListState>。已核对
     * `service.js` 的 projectList()，byId 里实际只有这些字段：
     *   id / displayTitle / running / retainedBy / blank / updatedAt /
     *   formatStatus / projectionValues / title? / cwd? / parentId? / origin?
     * 所以这里**不要读 workspaceId / workspaceTitle / archived**——它们不存在，
     * 读了只能得到 undefined。工作区信息用 cwd 的 basename 代替。
     *
     * 失败返回 null，由调用方退化成「只显示 sessionId」。
     */
    function loadSessionCatalog() {
      const s = svc('sessions')
      if (!s || !s.list || typeof s.list.getSnapshot !== 'function') return null
      try {
        const snap = s.list.getSnapshot()
        if (!snap || !snap.byId) return null
        const map = {}
        for (const [id, it] of Object.entries(snap.byId)) {
          if (!it) continue
          map[String(id)] = {
            title: it.displayTitle || it.title || '',
            blank: it.blank === true,
            running: it.running === true,
            cwd: it.cwd || '',
            updatedAt: it.updatedAt || 0,
            origin: it.origin || '',
            // 目录名当"工作区"展示（byId 无 workspaceTitle 字段）
            workspaceTitle: cwdBase(it.cwd),
          }
        }
        return map
      } catch {
        return null
      }
    }

    /** 从 cwd 取最后一段目录名，作为工作区显示名 */
    function cwdBase(cwd) {
      if (!cwd || typeof cwd !== 'string') return ''
      const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : ''
    }

    // ------------------------------------------------------------------
    // 切回会话
    // ------------------------------------------------------------------

    /**
     * 切回会话。绝不抛。
     *
     * 按 API 实测收敛为两条真实可用的路径：
     *   1. `uiWorkspace.openSession(target)` — target 是 `SessionId | SubagentAddress`，
     *      也就是**字符串**，不是对象。它才是"选中会话并显示"的正规入口。
     *   2. `sessions.retain(target, { source })` — 注意 `SessionRetainOptions.source`
     *      是**必填**字段（旧代码传 `{}` 必然失败），且 retain 只负责持有引用，
     *      并不会切换 UI 选中，所以它只是兜底手段。
     *
     * 返回 { ok, via } 或 { ok:false, reason }。
     */
    async function switchToSession(sessionId) {
      const attempts = []
      const ws = svc('uiWorkspace')

      if (ws && typeof ws.openSession === 'function') {
        try {
          ws.openSession(sessionId)
          return { ok: true, via: 'uiWorkspace.openSession' }
        } catch (e) {
          attempts.push('openSession: ' + errMsg(e))
        }
      } else {
        attempts.push('uiWorkspace.openSession 不存在')
      }

      const s = svc('sessions')
      if (s && typeof s.retain === 'function') {
        // ⚠️ 不做 retain 兜底：retain 只持有引用、立即 release，不会切换任何 UI，
        // 曾经在这里返回「ok: 已切回」是假成功（界面没动，提示却说我切了）。
        // openSession 是唯一会真正选中会话的入口，失败就如实报失败。
        attempts.push('openSession 失败；sessions.retain 只持有引用不切换 UI，不再作为兜底')
      } else {
        attempts.push('uiWorkspace.openSession 不存在')
      }

      return { ok: false, reason: attempts.join('；') }
    }

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------

    function truncate(s, n) {
      const t = String(s || '').replace(/\s+/g, ' ').trim()
      return t.length > n ? t.slice(0, n) + '…' : t
    }

    function shortId(id) {
      let s = String(id || '')
      // sessionId 形如 session-1d3935bc-…：前 8 位全是 "session-" 前缀，
      // 直接 slice(0,8) 会让每一行都显示「#session-」无法区分（截图实锤的 bug）。
      // 剥掉已知前缀后再取 8 位。
      const m = /^(?:session|conversation|conv)-/.exec(s)
      if (m) s = s.slice(m[0].length)
      return s.length > 8 ? s.slice(0, 8) : s
    }

    /** 时间戳 → 「MM-DD HH:mm」；解析不了就返回空串 */
    function fmtTime(ms) {
      try {
        const d = new Date(Number(ms))
        if (isNaN(d.getTime())) return ''
        const p = (n) => String(n).padStart(2, '0')
        return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
      } catch {
        return ''
      }
    }

    /** 时间戳 → 相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前），超过 7 天回落到日期 */
    function relTime(ms) {
      try {
        const t = Number(ms)
        if (!t || isNaN(t)) return ''
        const diff = Date.now() - t
        if (diff < 0) return '刚刚'
        const min = Math.floor(diff / 60000)
        if (min < 1) return '刚刚'
        if (min < 60) return min + ' 分钟前'
        const hour = Math.floor(min / 60)
        if (hour < 24) return hour + ' 小时前'
        const day = Math.floor(hour / 24)
        if (day < 7) return day + ' 天前'
        return fmtTime(t)
      } catch {
        return ''
      }
    }

    /** 删除某条备份（按 sessionId + text 精确定位） */
    function removeBackupEntry(sessionId, text) {
      try {
        const ls = (typeof window !== 'undefined' && window.localStorage) || null
        if (!ls) return false
        const entries = readBackup().filter(
          (e) => !(e.sessionId === sessionId && e.text === text),
        )
        ls.setItem(BACKUP_KEY, JSON.stringify({ version: 1, entries }))
        return true
      } catch {
        return false
      }
    }

    /**
     * 批量删除备份：一次读一次写，删除所有命中 (sessionId, text) 对的条目。
     * pairs: [{ sessionId, text }]。0 条命中也返回 true（无操作）。
     */
    function removeBackupEntries(pairs) {
      try {
        const ls = (typeof window !== 'undefined' && window.localStorage) || null
        if (!ls || !Array.isArray(pairs) || pairs.length === 0) return false
        const kill = new Set(pairs.map((p) => p.sessionId + '\u0000' + p.text))
        const entries = readBackup().filter(
          (e) => !kill.has(e.sessionId + '\u0000' + e.text),
        )
        ls.setItem(BACKUP_KEY, JSON.stringify({ version: 1, entries }))
        return true
      } catch {
        return false
      }
    }

    function copyText(text) {
      const done = () => true
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(text).then(done).catch(() => legacyCopy(text))
        }
      } catch { /* 落到 legacy */ }
      return Promise.resolve(legacyCopy(text))
    }

    function legacyCopy(text) {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        return ok
      } catch {
        return false
      }
    }

    // ------------------------------------------------------------------
    // 样式（只用宿主主题令牌）
    // ------------------------------------------------------------------

    const PANEL_CSS = [
      // 外层撑满 + 内部滚动：面板内容比一屏高时必须能在面板里滚，
      // 否则底部内容被裁掉且滚轮不动（cost-tracker 早期踩过）。
      '.dshud-root{display:flex;flex-direction:column;gap:16px;padding:16px 24px;',
      '  box-sizing:border-box;width:100%;height:100%;min-height:0;',
      '  overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;',
      '  scrollbar-gutter:stable;',
      '  color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:1.6}',
      '.dshud-root::-webkit-scrollbar{width:10px}',
      '.dshud-root::-webkit-scrollbar-track{background:transparent}',
      '.dshud-root::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l1,rgba(127,127,127,.35));',
      '  border-radius:6px;border:2px solid transparent;background-clip:content-box}',
      '.dshud-inner{display:flex;flex-direction:column;gap:16px;width:100%;max-width:820px;',
      '  margin:0 auto;flex:0 0 auto}',
      '.dshud-root h2{margin:0;font-size:20px;font-weight:700;line-height:1.2}',
      '.dshud-root h3{margin:0 0 8px;font-size:11px;font-weight:700;letter-spacing:.04em;',
      '  color:var(--dsw-alias-label-secondary,#9ca3af);text-transform:uppercase}',
      '.dshud-card{padding:16px;border-radius:10px;',
      '  background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));',
      '  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18))}',
      '.dshud-hint{color:var(--dsw-alias-label-secondary,#9ca3af);font-size:11px;line-height:1.55}',
      '.dshud-list{display:flex;flex-direction:column;gap:4px}',
      '.dshud-row{display:flex;gap:8px;align-items:flex-start;',
      '  padding:8px 12px;border-radius:8px;width:100%;',
      '  background:transparent;color:inherit}',
      '.dshud-row:hover{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08))}',
      '.dshud-check{flex:0 0 auto;margin-top:2px;width:16px;height:16px;cursor:pointer;',
      '  accent-color:var(--dsw-alias-brand-primary,#3b82f6)}',
      '.dshud-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:4px;',
      '  background:transparent;border:none;padding:0;margin:0;text-align:left;',
      '  color:inherit;font:inherit;cursor:pointer;border-radius:8px}',
      '.dshud-main:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#3b82f6);outline-offset:1px}',
      '.dshud-preview{font-size:13px;font-weight:600;line-height:1.5;word-break:break-word;',
      '  overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
      '.dshud-meta{display:flex;flex-wrap:wrap;gap:4px 8px;font-size:11px;',
      '  color:var(--dsw-alias-label-secondary,#9ca3af);align-items:center}',
      '.dshud-tag{display:inline-flex;align-items:center;gap:4px}',
      '.dshud-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;',
      '  background:var(--dsw-alias-state-warn-primary,#f59e0b)}',
      '.dshud-dot.orphan{background:var(--dsw-alias-label-secondary,#9ca3af)}',
      '.dshud-acts{display:flex;gap:4px;flex:0 0 auto;align-items:center;margin-top:2px}',
      '.dshud-btn{padding:4px 8px;border-radius:7px;font-size:13px;cursor:pointer;',
      '  background:transparent;color:inherit;',
      '  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28))}',
      '.dshud-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}',
      '.dshud-btn.ghost{border-color:transparent;color:var(--dsw-alias-label-secondary,#9ca3af)}',
      '.dshud-btn.ghost:hover{color:var(--dsw-alias-label-primary,inherit);',
      '  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08))}',
      '.dshud-btn.ghost.danger{color:var(--dsw-alias-state-error-primary,#d92d20)}',
      '.dshud-fulltext{white-space:pre-wrap;word-break:break-word;font-weight:400;',
      '  max-height:40vh;overflow-y:auto;line-height:1.6}',
      '.dshud-btn:disabled{opacity:.55;cursor:default}',
      '.dshud-note{padding:4px 12px;font-size:11px;line-height:1.55;',
      '  color:var(--dsw-alias-label-secondary,#9ca3af)}',
      '.dshud-note.bad{color:var(--dsw-alias-state-error-primary,#d92d20)}',
      '.dshud-tip{padding:8px 12px;border-radius:8px;font-size:13px;line-height:1.55;',
      '  background:var(--dsw-alias-state-warn-primary,rgba(251,191,36,.12));',
      '  border:1px solid var(--dsw-alias-state-warn-primary,rgba(251,191,36,.35))}',
      '.dshud-batch{padding:8px 12px;border-radius:8px;font-size:13px;line-height:1.55;',
      '  display:flex;gap:8px;align-items:center;flex-wrap:wrap;',
      '  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08))}',
      '.dshud-batch.bad{background:var(--dsw-alias-state-error-primary,rgba(217,45,32,.12))}',
      '.dshud-tip.bad{background:var(--dsw-alias-state-error-primary,rgba(217,45,32,.1));',
      '  border-color:var(--dsw-alias-state-error-primary,rgba(217,45,32,.32))}',
      '.dshud-tip.good{background:var(--dsw-alias-state-success-primary,rgba(34,160,107,.1));',
      '  border-color:var(--dsw-alias-state-success-primary,rgba(34,160,107,.3))}',
      '.dshud-empty{padding:24px 16px;text-align:center;border-radius:10px;',
      '  border:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.28));',
      '  color:var(--dsw-alias-label-secondary,#9ca3af)}',
      '.dshud-input{width:100%;padding:8px 12px;border-radius:8px;font:inherit;font-size:13px;',
      '  box-sizing:border-box;color:inherit;',
      '  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));',
      '  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2))}',
      '.dshud-input:focus{outline:2px solid var(--dsw-alias-brand-primary,#3b82f6);outline-offset:1px;',
      '  border-color:transparent}',
      '.dshud-input::placeholder{color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dshud-diag{margin:0;padding:8px 12px;border-radius:8px;overflow-x:auto;',
      '  background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));',
      '  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));',
      '  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;',
      '  line-height:1.5;white-space:pre-wrap;word-break:break-all;',
      '  color:var(--dsw-alias-label-secondary,#9ca3af)}',
    ].join('')

    let cssMounted = false
    function mountCss() {
      if (cssMounted) return
      try {
        if (typeof document === 'undefined') return
        if (document.getElementById('dshud-css')) { cssMounted = true; return }
        const s = document.createElement('style')
        s.id = 'dshud-css'
        s.textContent = PANEL_CSS
        ;(document.head || document.documentElement).appendChild(s)
        cssMounted = true
      } catch { /* 样式失败不影响功能 */ }
    }

    // ------------------------------------------------------------------
    // 组件
    // ------------------------------------------------------------------

    /** 侧栏行图标：宿主给 16px 格子，尺寸从 owner.size 取 */
    function NavIcon(owner) {
      const size = (owner && owner.size) || 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      }, [
        h('path', { key: 'doc', d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3h8L20 8.5v10A2.5 2.5 0 0 1 17.5 21h-11A2.5 2.5 0 0 1 4 18.5v-13Z' }),
        h('path', { key: 'fold', d: 'M14 3v6h6', opacity: 0.55 }),
        h('path', { key: 'l1', d: 'M8 13.5h7' }),
        h('path', { key: 'l2', d: 'M8 17h4.5' }),
      ])
    }

    /**
     * 错误边界：把渲染异常显示在面板里，而不是让宿主吞掉变成白屏。
     * 没有它时，任何渲染错误都表现为「点开面板一片空白、连诊断按钮都没有」。
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null, info: '' }
      }

      static getDerivedStateFromError(err) {
        return { err }
      }

      componentDidCatch(err, info) {
        try {
          console.error('[dsh-unsent-drafts] panel render error:', err, info)
        } catch { /* 忽略 */ }
        this.setState({ info: (info && info.componentStack) || '' })
      }

      render() {
        if (this.state.err) {
          const e = this.state.err
          const text = [
            '面板渲染失败（插件内部错误，不是 DSH 的问题）：',
            String(e && e.message ? e.message : e),
            '',
            String(e && e.stack ? e.stack : '').split('\n').slice(0, 12).join('\n'),
          ].join('\n')
          return React.createElement('div', {
            className: 'dshud-root',
            style: { padding: '16px 24px' },
          }, [
            React.createElement('h2', { key: 't', style: { margin: '0 0 8px', fontSize: '20px', lineHeight: 1.2 } }, '未发送草稿'),
            React.createElement('pre', {
              key: 'e',
              className: 'dshud-diag',
              style: { whiteSpace: 'pre-wrap', color: 'var(--dsw-alias-state-error-primary,#d92d20)' },
            }, text),
          ])
        }
        return this.props.children
      }
    }

    /** 对外入口：套一层错误边界，保证任何异常都可见 */
    function DraftsPanelGuarded() {
      return React.createElement(PanelBoundary, null, React.createElement(DraftsPanel))
    }

    function DraftsPanel() {
      mountCss()

      // 每次渲染从当前 React 实例取 hooks（理由见 useReact 注释）
      const { useState, useEffect, useCallback } = useReact()

      const [items, setItems] = useState([])
      const [catalog, setCatalog] = useState(null)
      const [scanInfo, setScanInfo] = useState({ total: 0, prefixes: {}, sample: [], error: null })
      const [backupTotal, setBackupTotal] = useState(0)
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState(null)
      const [showDiag, setShowDiag] = useState(false)
      const [onlyLive, setOnlyLive] = useState(false)

      // 会话目录只拉一次：切会话不依赖它，它只用于显示标题
      useEffect(() => {
        let alive = true
        Promise.resolve().then(() => loadSessionCatalog()).then((map) => {
          if (alive) setCatalog(map)
        })
        return () => { alive = false }
      }, [])

      const refresh = useCallback(() => {
        const r = collectItems()
        const scan = r.scan
        setItems(r.items)
        setBackupTotal(r.backupTotal || 0)
        setScanInfo({
          total: scan.total,
          prefixes: scan.prefixes || {},
          sample: scan.sample || [],
          parseFailed: scan.parseFailed || 0,
          noDraft: scan.noDraft || 0,
          error: scan.error,
        })
      }, [])

      // 首次 + 定时同步。storage 事件只跨标签页触发，同页面输入不触发，
      // 所以用轮询兜底；间隔放到 1.2s，够跟手又不至于拖累宿主。
      // ⚠️ 面板打开期间停掉后台采集器（collectItems 内含 mergeIntoBackup，
      // 面板的 1.2s 轮询已覆盖采集），避免两套定时器每秒各全量解析一次
      // localStorage；面板关闭时在清理函数里恢复后台采集。
      useEffect(() => {
        stopWatcher()
        refresh()
        const t = setInterval(refresh, SYNC_INTERVAL_MS)
        const onStorage = () => refresh()
        try { window.addEventListener('storage', onStorage) } catch { /* 忽略 */ }
        return () => {
          clearInterval(t)
          try { window.removeEventListener('storage', onStorage) } catch { /* 忽略 */ }
          startWatcher()
        }
      }, [refresh])

      const onJump = useCallback(async (sessionId) => {
        setBusy(true)
        setNote(null)
        try {
          const r = await switchToSession(sessionId)
          if (r.ok) {
            setNote({ kind: 'good', text: '已切回会话 ' + shortId(sessionId) + '（' + r.via + '）。草稿应由 DSH 自动回填到输入框。' })
          } else {
            setNote({ kind: 'bad', text: '切不回该会话：' + r.reason })
          }
        } catch (e) {
          setNote({ kind: 'bad', text: '切会话出错：' + errMsg(e) })
        } finally {
          setBusy(false)
        }
      }, [])

      const onCopy = useCallback(async (item) => {
        const ok = await copyText(item.text)
        setNote(ok
          ? { kind: 'good', text: '已复制 ' + item.text.length + ' 字到剪贴板。' }
          : { kind: 'bad', text: '复制失败（浏览器拒绝了剪贴板访问）。' })
      }, [])

      const onClearBackup = useCallback(() => {
        const ok = clearBackup()
        setNote(ok
          ? { kind: 'good', text: '已清空草稿备份。之后只显示 localStorage 里仍然存在的草稿。' }
          : { kind: 'bad', text: '清空备份失败。' })
        refresh()
      }, [refresh])

      const onRemoveOne = useCallback((item) => {
        const ok = removeBackupEntry(item.sessionId, item.text)
        setNote(ok
          ? { kind: 'good', text: '已删除该条备份。' }
          : { kind: 'bad', text: '删除失败。' })
        refresh()
      }, [refresh])

      // 新建会话（空态主按钮）：startSession 无参调用继承当前/最近工作区，
      // 且宿主会优先复用可复用的空白会话（inspect 确认的行为）
      const onNewSession = useCallback(() => {
        const ws = svc('uiWorkspace')
        if (ws && typeof ws.startSession === 'function') {
          try { ws.startSession() } catch (e) {
            setNote({ kind: 'bad', text: '新建会话失败：' + errMsg(e) })
          }
        } else {
          setNote({ kind: 'bad', text: '当前宿主没有 uiWorkspace.startSession，无法从这里新建会话。' })
        }
      }, [])

      // 两段式删除确认：第一击亮出「确认」，第二击执行。
      // 不用 window.confirm：Electron 原生弹窗会打断流，行内确认更轻。
      const [confirming, setConfirming] = useState(null) // { clear?: true, id?: string }
      const onRemoveOneConfirmed = useCallback((item) => {
        const key = item.key
        if (confirming && confirming.id === key) {
          setConfirming(null)
          onRemoveOne(item)
        } else {
          setConfirming({ id: key })
        }
      }, [confirming, onRemoveOne])
      const onClearBackupConfirmed = useCallback(() => {
        if (confirming && confirming.clear) {
          setConfirming(null)
          onClearBackup()
        } else {
          setConfirming({ clear: true })
        }
      }, [confirming, onClearBackup])

      const onExport = useCallback(() => {
        const r = downloadExport()
        setNote(r.ok
          ? { kind: 'good', text: '已导出 ' + r.count + ' 条（实时草稿 + 备份）为 JSON，请到浏览器下载目录查看。' }
          : { kind: 'bad', text: '导出失败：' + r.reason })
      }, [])

      // 草稿全文展开：一次只展开一条（再点收起）
      const [expandedId, setExpandedId] = useState(null)
      const onToggleExpand = useCallback((item) => {
        setExpandedId((cur) => (cur === item.key ? null : item.key))
      }, [])

      // 多选批量删除（仅备份条目可勾选：活草稿本体是只读的，能删的只有备份记录；
      // 删活草稿的备份等于放弃保护，所以不给勾）。
      const [selectedKeys, setSelectedKeys] = useState(() => new Set())
      const [batchArm, setBatchArm] = useState(false) // 「删除所选」两段式确认

      const toggleSelect = useCallback((item) => {
        setSelectedKeys((prev) => {
          const next = new Set(prev)
          if (next.has(item.key)) next.delete(item.key)
          else next.add(item.key)
          return next
        })
        setBatchArm(false)
      }, [])

      const selectedItems = items.filter((it) => it.source === 'backup' && selectedKeys.has(it.key))
      const orphanBackupKeys = items
        .filter((it) => it.source === 'backup' && !(catalog && catalog[String(it.sessionId)]))
        .map((it) => it.key)

      const selectOrphans = useCallback(() => {
        setSelectedKeys(new Set(orphanBackupKeys))
        setBatchArm(false)
      }, [orphanBackupKeys])

      const clearSelection = useCallback(() => {
        setSelectedKeys(new Set())
        setBatchArm(false)
      }, [])

      const onDeleteSelected = useCallback(() => {
        if (!batchArm) { setBatchArm(true); return }
        const ok = removeBackupEntries(selectedItems.map((it) => ({ sessionId: it.sessionId, text: it.text })))
        setNote(ok
          ? { kind: 'good', text: '已删除所选 ' + selectedItems.length + ' 条备份。' }
          : { kind: 'bad', text: '批量删除失败。' })
        setSelectedKeys(new Set())
        setBatchArm(false)
        refresh()
      }, [batchArm, selectedItems, refresh])

      // 「仅看仍存在的草稿」：过滤掉只存在于备份里的历史条目
      const [query, setQuery] = useState('')
      const q = query.trim().toLowerCase()
      const visible = items
        .filter((it) => (onlyLive ? it.source === 'live' : true))
        .filter((it) => {
          if (!q) return true
          const info = catalog ? catalog[String(it.sessionId)] : undefined
          const hay = [
            it.text,
            it.sessionId,
            info && info.title,
            info && info.workspaceTitle,
          ].filter(Boolean).join(' ').toLowerCase()
          return hay.includes(q)
        })
      const backupOnlyCount = items.filter((it) => it.source === 'backup').length

      const prefixSummary = Object.keys(scanInfo.prefixes || {})
        .map((p) => p + ' × ' + scanInfo.prefixes[p])
        .join('　') || '（无）'

      const diagText = [
        '页面 origin：' + (typeof location !== 'undefined' ? location.origin : '(未知)'),
        'localStorage 键总数：' + scanInfo.total,
        '前几个键：' + ((scanInfo.sample && scanInfo.sample.length) ? scanInfo.sample.join('、') : '（无）'),
        '识别到的草稿前缀：' + prefixSummary,
        'JSON 解析失败：' + (scanInfo.parseFailed || 0) + ' 条；无草稿字段：' + (scanInfo.noDraft || 0) + ' 条',
        '扫描上限：' + SCAN_LIMIT + ' 条',
        '草稿备份：' + backupTotal + ' 条（只存在于备份、localStorage 已清空的：' + backupOnlyCount + ' 条）',
        '后台采集器：' + (watcherTimer !== null ? '运行中' : '未启动')
          + '，已采集 ' + watcherStats.captured + ' 条，轮询 ' + watcherStats.ticks + ' 次'
          + (watcherStats.lastError ? '，最近错误：' + watcherStats.lastError : ''),
        '会话目录：' + (catalog === null ? '未取到（将只显示 sessionId）' : '已取到 ' + Object.keys(catalog).length + ' 个会话'),
        '切会话 API：uiWorkspace.openSession=' + (svc('uiWorkspace') && typeof svc('uiWorkspace').openSession === 'function' ? '有' : '无')
          + '，sessions.retain=' + (svc('sessions') && typeof svc('sessions').retain === 'function' ? '有' : '无'),
        '备份键名：' + BACKUP_KEY,
        '默认提示前缀：' + HINT_PREFIX,
      ].join('\n')

      return h('div', { className: 'dshud-root' }, [
        h('div', { key: 'inner', className: 'dshud-inner' }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } }, [
            h('h2', { key: 't' }, '未发送草稿'),
            h('div', { key: 'tools', className: 'dshud-acts' }, [
              h('button', {
                key: 'r',
                className: 'dshud-btn',
                type: 'button',
                onClick: refresh,
              }, '刷新'),
              h('button', {
                key: 'diag-toggle',
                className: 'dshud-btn',
                type: 'button',
                onClick: () => setShowDiag((v) => !v),
                title: '显示插件实际看到的数据：扫描统计、备份量、API 可用性',
              }, showDiag ? '收起诊断' : '诊断'),
            ]),
          ]),

          h('div', { key: 'lead', className: 'dshud-hint' },
            '这里列出所有「打了字但还没发送」的会话。点击某一条即可切回该会话，'
            + '草稿会由 DSH 自动回填到输入框。'),

          items.length > 0
            ? h('div', { key: 'toolbar', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
              h('input', {
                key: 'q',
                className: 'dshud-input',
                type: 'search',
                value: query,
                placeholder: '搜索草稿内容 / 标题 / 会话 ID…',
                'aria-label': '搜索草稿',
                style: { flex: '1 1 auto' },
                onChange: (e) => setQuery(e && e.target ? e.target.value : ''),
              }),
              backupOnlyCount > 0
                ? h('button', {
                  key: 'filter',
                  className: 'dshud-btn ghost',
                  type: 'button',
                  onClick: () => setOnlyLive((v) => !v),
                  title: '切换是否隐藏「仅存在于备份」的历史草稿',
                  style: { flex: '0 0 auto' },
                }, onlyLive ? '显示全部' : '仅看现存')
                : null,
            ])
            : null,

          selectedItems.length > 0
            ? h('div', {
              key: 'batch',
              className: 'dshud-batch' + (batchArm ? ' bad' : ''),
              style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
            }, [
              h('span', { key: 'cnt', style: { fontWeight: 700 } }, '已选 ' + selectedItems.length + ' 条备份'),
              h('button', {
                key: 'batch-del',
                className: 'dshud-btn ghost' + (batchArm ? ' danger' : ''),
                type: 'button',
                onClick: onDeleteSelected,
                title: batchArm ? '再点一次确认批量删除' : '删除所选备份记录（活草稿本体不受影响）',
              }, batchArm ? '确认删除 ' + selectedItems.length + ' 条' : '删除所选'),
              orphanBackupKeys.length > 0
                ? h('button', {
                  key: 'batch-orphan',
                  className: 'dshud-btn ghost',
                  type: 'button',
                  onClick: selectOrphans,
                  title: '勾选所有「目录里查不到」的备份条目',
                }, '全选孤立（' + orphanBackupKeys.length + '）')
                : null,
              h('button', {
                key: 'batch-cancel',
                className: 'dshud-btn ghost',
                type: 'button',
                onClick: clearSelection,
              }, '取消选择'),
            ])
            : null,

          backupOnlyCount > 0 || backupTotal > 0
            ? h('div', {
              key: 'bkinfo',
              className: 'dshud-batch',
            }, [
              h('div', { key: 'txt', className: 'dshud-hint', style: { flex: '1 1 auto' } },
                backupOnlyCount > 0
                  ? backupOnlyCount + ' 条仅存于插件备份（DSH 切走会话时会清空源草稿），'
                    + '文字请用「复制」取走；勾选框可多选删除。'
                  : '共 ' + backupTotal + ' 条草稿备份（勾选框可多选删除）。'),
              h('button', {
                key: 'export',
                className: 'dshud-btn ghost',
                type: 'button',
                onClick: onExport,
                title: '把实时草稿与全部备份导出为 JSON 文件（下载到浏览器下载目录）',
                style: { flex: '0 0 auto' },
              }, '导出备份'),
              h('button', {
                key: 'clear-all',
                className: 'dshud-btn ghost' + (confirming && confirming.clear ? ' danger' : ''),
                type: 'button',
                onClick: onClearBackupConfirmed,
                title: confirming && confirming.clear
                  ? '再点一次确认清空全部备份（不可恢复）'
                  : '一键清空全部草稿备份记录（两段式确认，不可恢复）',
                style: { flex: '0 0 auto' },
              }, confirming && confirming.clear
                ? '确认清空全部（' + backupTotal + ' 条）'
                : '一键清空全部备份（' + backupTotal + ' 条）'),
            ])
            : null,

          scanInfo.error
            ? h('div', { key: 'err', className: 'dshud-tip bad' }, '⚠ ' + scanInfo.error)
            : null,

          note
            ? h('div', {
              key: 'note',
              className: 'dshud-note' + (note.kind === 'bad' ? ' bad' : ''),
            }, (note.kind === 'bad' ? '✗ ' : '✓ ') + note.text)
            : null,

          visible.length === 0
            ? h('div', { key: 'empty', className: 'dshud-empty' }, [
              h('div', { key: 'e1', style: { fontWeight: 700 } },
                q ? '没有匹配的草稿' : '没有未发送草稿'),
              h('div', { key: 'e2', style: { marginTop: '4px', fontSize: '11px' } },
                q
                  ? '试试换个关键词，或清空搜索框。'
                  : onlyLive
                    ? '当前没有仍存在于 localStorage 的草稿。点「显示全部」可看备份里的历史记录。'
                    : '新建会话打几个字、不要发送，再切到别的会话，这里就会出现一条。'),
              !q
                ? h('button', {
                  key: 'e3',
                  className: 'dshud-btn',
                  type: 'button',
                  onClick: onNewSession,
                  title: '新建一个会话开始输入（宿主会优先复用还没发过消息的空白会话）',
                  style: { marginTop: '12px' },
                }, '新建会话')
                : null,
            ])
            : h('div', { key: 'list', className: 'dshud-list' }, visible.map((item) => {
              const info = catalog ? catalog[String(item.sessionId)] : undefined
              const orphan = !info
              const fromBackup = item.source === 'backup'
              const title = info && info.title ? info.title : ('会话 ' + shortId(item.sessionId))
              const meta = []
              if (info && info.workspaceTitle) meta.push('工作区：' + info.workspaceTitle)
              meta.push(item.text.length + ' 字')
              if (item.refCount > 0) meta.push(item.refCount + ' 个引用')
              if (info && info.blank) meta.push('未发送会话')
              if (info && info.running) meta.push('运行中')
              if (orphan) meta.push('目录里查不到（孤立草稿）')
              if (fromBackup) meta.push('仅存于备份' + (item.savedAt ? '（' + relTime(item.savedAt) + '）' : ''))

              const expanded = expandedId === item.key
              const hasFull = item.text.length > PREVIEW_LIMIT
              const checked = selectedKeys.has(item.key)

              return h('div', { key: item.key, className: 'dshud-row', role: 'group' }, [
                // 勾选框只给备份条目：活草稿本体是只读的，能删的只有备份记录
                fromBackup
                  ? h('input', {
                    key: 'check',
                    className: 'dshud-check',
                    type: 'checkbox',
                    checked,
                    'aria-label': '选择这条备份',
                    onChange: () => { toggleSelect(item) },
                    onClick: (e) => { e.stopPropagation() },
                  })
                  : null,
                h('button', {
                  key: 'main',
                  type: 'button',
                  className: 'dshud-main',
                  style: { cursor: busy ? 'default' : 'pointer' },
                  disabled: busy,
                  onClick: () => { onJump(item.sessionId) },
                  title: '切回会话 ' + item.sessionId,
                }, [
                  expanded
                    ? h('div', { key: 'full', className: 'dshud-fulltext' }, item.text)
                    : h('span', { key: 'prev', className: 'dshud-preview' }, truncate(item.text, PREVIEW_LIMIT)),
                  h('span', { key: 'meta', className: 'dshud-meta' }, [
                    h('span', { key: 'dot', className: 'dshud-dot' + (orphan ? ' orphan' : ''), 'aria-hidden': true }),
                    h('span', { key: 'title' }, title),
                    h('span', { key: 'id', title: item.sessionId }, '#' + shortId(item.sessionId)),
                    ...meta.map((m, i) => h('span', { key: 'm' + i, className: 'dshud-tag' }, m)),
                  ]),
                ]),
                h('div', { key: 'acts', className: 'dshud-acts' }, [
                  hasFull
                    ? h('button', {
                      key: 'expand',
                      className: 'dshud-btn ghost',
                      type: 'button',
                      onClick: () => { onToggleExpand(item) },
                      title: expanded ? '收起，恢复预览' : '展开显示草稿全文',
                    }, expanded ? '收起' : '全文')
                    : null,
                  h('button', {
                    key: 'copy',
                    className: 'dshud-btn ghost',
                    type: 'button',
                    onClick: () => { onCopy(item) },
                    title: '复制草稿全文',
                  }, '复制'),
                  fromBackup
                    ? h('button', {
                      key: 'del',
                      className: 'dshud-btn ghost' + (confirming && confirming.id === item.key ? ' danger' : ''),
                      type: 'button',
                      onClick: () => { onRemoveOneConfirmed(item) },
                      title: confirming && confirming.id === item.key
                        ? '再点一次确认删除（取消请点别处或刷新）'
                        : '从备份中删除这一条',
                    }, confirming && confirming.id === item.key ? '确认删除' : '删除')
                    : null,
                ]),
              ])
            })),

          // 诊断按需渲染：默认不占首屏块数（规范：一屏内容块 ≤ 5–6）
          // 「清空全部备份」已上移到备份提示行，诊断区不再重复放入口
          showDiag
            ? h('div', { key: 'diag', style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, [
              h('pre', { key: 'd', className: 'dshud-diag' }, diagText),
            ])
            : null,
        ]),
      ])
    }

    // ------------------------------------------------------------------
    // 注册
    // ------------------------------------------------------------------

    /**
     * 声明本插件用到的 Client 服务。
     *
     * Cordis 的 Context 是 Proxy：访问未 inject 的属性会直接抛
     * `cannot get property "x" without inject`。面板里要用会话目录和切会话，
     * 所以必须在这里声明；少一个就在渲染时炸成白屏。
     *
     * 注意：这里的 inject 是「可选依赖」语义——宿主没装该服务时插件仍会加载，
     * 只是 ctx.get 返回 undefined，由 svc() 兜底为 null。
     */
    const inject = ['slots', 'locale', 'sessions', 'uiWorkspace', 'layout']

    /**
     * 插件入口。
     *
     * ⚠️ 整个函数包在 try/catch 里：前端插件抛异常会让 DSH 判定启动失败，
     * 弹出「禁用第三方插件」恢复界面。出错打 console.error 而不静默。
     */
    function apply(ctx) {
      try {
        applyInner(ctx)
      } catch (e) {
        try { console.error('[dsh-unsent-drafts] apply failed:', e) } catch { /* 忽略 */ }
      }
    }

    function applyInner(ctx) {
      hostCtx = ctx

      // 自诊断：面板里读它，便于在真实页面里核对注册是否成功
      const diag = (typeof window !== 'undefined'
        ? (window.__dshUnsentDraftsDiag = window.__dshUnsentDraftsDiag || {})
        : {})
      if (diag.panellist === undefined) diag.panellist = 'pending'
      if (diag.panel === undefined) diag.panel = 'pending'

      // 常驻采集：插件一加载就开跑，不依赖面板是否打开。
      // 这是「切走会话后草稿被 DSH 清空」还能救回来的前提。
      ctx.effect(() => {
        startWatcher()
        return () => { stopWatcher() }
      }, 'unsent-drafts: draft watcher')

      ctx.effect(
        () => ctx.locale.register(NAMESPACE, {
          zh: { 'panel.title': '未发送草稿' },
          en: { 'panel.title': 'Unsent Drafts' },
        }),
        'unsent-drafts: dictionaries',
      )

      /**
       * 侧栏行 + 主面板。
       *
       * ⚠️ 必须用 ctx.slots.inject gate 且整段包在 ctx.effect 里：
       * apply 早期 sidebar.panellist 还没建立，裸 register 会被静默丢弃
       * （cost-tracker 2026-10-21 实测：返回了 disposer 但 occupants 里没有）。
       */
      ctx.effect(() => {
        let offPanel = null
        let offRow = null
        let layoutRef = null

        const offInject = ctx.slots.inject('sidebar.panellist', () => {
          try {
            offPanel = ctx.slots.register({
              name: 'main',
              key: PANEL_ID,
              locale: NAMESPACE,
            }, DraftsPanelGuarded)
            diag.panel = 'registered'
          } catch (e) {
            diag.panel = 'failed: ' + errMsg(e)
            try { console.error('[dsh-unsent-drafts] main panel register failed:', e) } catch { /* 忽略 */ }
          }
          try {
            offRow = ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              // order 取 120：宿主原生行在前，第三方插件（cost-tracker 用 90）
              // 之后，两者不贴在一起。
              order: 120,
              label: '草稿',
              locale: NAMESPACE,
            }, NavIcon)
            diag.panellist = 'registered'
          } catch (e) {
            diag.panellist = 'failed: ' + errMsg(e)
            try { console.error('[dsh-unsent-drafts] sidebar.panellist register failed:', e) } catch { /* 忽略 */ }
          }
        })

        // 卸载时用来把面板退回会话；按名取值，避免多声明一个硬 inject
        try { layoutRef = svc('layout') } catch { /* 忽略 */ }

        return () => {
          try {
            // 卸载时若正停在我们的面板上，先退回会话，别留一个空面板
            if (layoutRef && layoutRef.selectPanel) layoutRef.selectPanel(null)
          } catch { /* 忽略 */ }
          if (typeof offRow === 'function') { try { offRow() } catch { /* 忽略 */ } }
          if (typeof offPanel === 'function') { try { offPanel() } catch { /* 忽略 */ } }
          if (typeof offInject === 'function') { try { offInject() } catch { /* 忽略 */ } }
        }
      }, 'unsent-drafts: sidebar entry')
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
