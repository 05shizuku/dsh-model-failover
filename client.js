/**
 * dsh-model-failover · 设置页（client 半边）
 *
 * 挂进 设置 → 模型故障转移。四件事一眼看到：
 *   ① 现在开着没有、已经替你切过几回；
 *   ② 最近切了哪些：从哪切到哪、因为什么错；
 *   ③ 哪些会话正被按在备选上（冷却还剩几分钟）；
 *   ④ 配置怎么改 —— 备选模型直接勾选（目录走 /models），保存写数据目录
 *      里的覆盖层，立即生效，不用重启。
 *
 * 数据全走 host 挂的 /dsh-model-failover/*（同源 fetch，带 cookie）。
 * 样式只用宿主主题变量，不写死颜色，浅色深色都能看。
 */

window.__ModuleLoader__.load({
  id: 'dsh-model-failover',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useState } = React

    const API = '/dsh-model-failover'
    const NAMES = { nav: '模型故障转移' }

    const C = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14, padding: '6px 0 28px' },
      h2: { margin: '0', fontSize: 16, fontWeight: 700, letterSpacing: '-.01em' },
      sub: { margin: 0, fontSize: 12, opacity: 0.65, lineHeight: 1.6 },
      card: {
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))',
        borderRadius: 12,
        padding: '14px 16px',
        background: 'var(--dsw-alias-bg-l1, rgba(127,127,127,.035))',
        boxShadow: '0 1px 2px rgba(0,0,0,.035)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      cardTitle: { fontSize: 13, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 2 },
      kv: { display: 'grid', gridTemplateColumns: '104px 1fr', gap: '4px 10px', fontSize: 12, alignItems: 'baseline' },
      k: { opacity: 0.6 },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      input: {
        background: 'var(--dsw-alias-bg-l2, rgba(127,127,127,.08))',
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))',
        borderRadius: 8,
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: 12,
        padding: '4px 8px',
        minWidth: 92,
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, opacity: 0.85 },
      log: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        lineHeight: 1.55,
        opacity: 0.8,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
        maxHeight: 180,
        overflow: 'auto',
        margin: 0,
      },
      btn: {
        fontSize: 12,
        padding: '4px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))',
        background: 'var(--dsw-alias-bg-l2, rgba(127,127,127,.08))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        cursor: 'pointer',
      },
      err: { fontSize: 12, color: 'var(--dsw-alias-label-error, #c0392b)' },
      ok: { fontSize: 12, color: 'var(--dsw-alias-label-success, #2e8b57)' },
      entry: {
        border: '1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.28))',
        borderRadius: 6,
        padding: '8px 10px',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      },
      groupHead: { fontSize: 12, fontWeight: 600, opacity: 0.8 },
      chip: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer', opacity: 0.92 },
      miniBtn: {
        fontSize: 11,
        lineHeight: 1,
        padding: '1px 4px',
        borderRadius: 4,
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      chips: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px' },
    }

    function fmtAge(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return '—'
      const s = Math.floor(n / 1000)
      if (s < 60) return `${s} 秒`
      const m = Math.floor(s / 60)
      if (m < 60) return `${m} 分钟`
      const hr = Math.floor(m / 60)
      if (hr < 48) return `${hr} 小时`
      return `${Math.floor(hr / 24)} 天`
    }

    function fmtWhen(isoStr) {
      if (!isoStr) return '—'
      const t = Date.parse(isoStr)
      if (!Number.isFinite(t)) return '—'
      const d = new Date(t)
      const now = new Date()
      const sameDay = d.toDateString() === now.toDateString()
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
    }

    function Card({ title, right, children }) {
      return h('div', { style: C.card }, h('div', { style: C.cardTitle }, title, right ?? null), children)
    }

    function KV({ pairs }) {
      const kids = []
      pairs.forEach(([k, v], i) => {
        kids.push(h('div', { key: `k${i}`, style: C.k }, k))
        kids.push(h('div', { key: `v${i}` }, v ?? '—'))
      })
      return h('div', { style: C.kv }, kids)
    }

    /** 勾选框的稳定键：provider 不含 '/'，model 可能含（如 z-ai/glm-5.3-flash）。 */
    const ck = (provider, model) => `${provider}\u0000${model}`

    /** 勾选集合 → 覆盖层 chain（目录顺序在前，目录里没有的已配项保序垫底）。 */
    function chainFromSelection(sel, dirRows, configured) {
      /* 按勾选顺序（Set 保留插入序）生成链——兑现「先勾的先试」的文案：
       * 目录序/配置序只做兜底补充（勾了但目录里已经看不到的条目）。 */
      const chain = []
      const byKey = new Map()
      for (const row of dirRows ?? [])
        for (const m of row.models ?? []) byKey.set(ck(row.provider, m), { provider: row.provider, model: m })
      for (const e of configured ?? []) byKey.set(ck(e.provider, e.model), e)
      for (const key of sel) {
        const e = byKey.get(key)
        if (e) {
          chain.push(`${e.provider}/${e.model}`)
          continue
        }
        /* 目录里也没有、配置里也没有（勾了之后目录刷新丢了）：把内部键拆回
         * provider/model，绝不能把带 \u0000 的原键发出去——服务端按第一个 "/" 切，
         * 模型名里的 "/" 会把 provider 切脏、整条被静默丢弃。 */
        const raw = String(key)
        const i = raw.indexOf('\u0000')
        if (i > 0 && i < raw.length - 1) chain.push(`${raw.slice(0, i)}/${raw.slice(i + 1)}`)
      }
      return chain
    }

    function BodySection() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [saveError, setSaveError] = useState('')
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState('')
      const [form, setForm] = useState(null)
      const [dir, setDir] = useState({ rows: null, error: '', busy: false })

      const loadDir = useCallback(async () => {
        setDir((d) => ({ ...d, busy: true }))
        try {
          const r = await fetch(API + '/models', {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(20000),
          })
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          const j = await r.json()
          setDir({ rows: Array.isArray(j.providers) ? j.providers : [], error: '', busy: false })
        } catch (err) {
          /* 读失败别把上一版目录丢掉：勾选区还在，用户仍能看见/取消已有选择。 */
          setDir((d) => ({ rows: d.rows, error: String(err?.message ?? err), busy: false }))
        }
      }, [])

      useEffect(() => {
        void loadDir()
      }, [loadDir])

      const load = useCallback(async () => {
        try {
          const r = await fetch(API + '/status', {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(8000),
          })
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          const j = await r.json()
          setStatus(j)
          setError('')
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }, [])

      useEffect(() => {
        void load()
        const timer = setInterval(() => void load(), 5000)
        return () => clearInterval(timer)
      }, [load])

      const saveConfig = useCallback(
        async (payload) => {
          if (busy === 'config') return // 并发闸：同 tick 双击「保存」/「回落默认」会打两个 POST
          setBusy('config')
          setNotice('')
          setSaveError('')
          try {
            const r = await fetch(API + '/config', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(15000),
            })
            const j = await r.json().catch(() => ({}))
            if (j.rejected?.length) {
              /* 保存被拒的文案单独存：5 秒轮询的 load() 成功会清 error，不能让它顺手清掉 */
              setSaveError(j.rejected.map((x) => `${x.key}：${x.why}`).join('；'))
            } else if (j.ok) {
              setNotice(j.accepted?.includes('reset') ? '覆盖层已清空，全部回落默认' : '改好了，立刻生效')
              await load() // 先让 status 刷新…
              setForm(null) // …再回到「以服务端为准」，否则脏表单会把刚保存的值又写回去
              return
            } else if (!r.ok) {
              setSaveError(`保存没送到（HTTP ${r.status}）：${j.error ?? '宿主没给原因'}`)
            } else {
              setSaveError('一个都没改（宿主没说明原因）')
            }
            await load()
          } catch (err) {
            setSaveError(String(err?.message ?? err))
          } finally {
            setBusy('')
          }
        },
        [load, busy],
      )

      /* 手动测一轮延迟：POST /probe（宿主端 await 全部目标出结果才回，最长约
       * latency.timeoutMs + 1.5s；fetch 兜底 30s）。结果写进 /status 的 latency，
       * 这里只负责触发 + 把摘要提示打出来。 */
      const runProbe = useCallback(async () => {
        if (busy === 'probe') return
        setBusy('probe')
        setNotice('')
        setSaveError('')
        try {
          const r = await fetch(API + '/probe', {
            method: 'POST',
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(30000),
          })
          const j = await r.json().catch(() => ({}))
          if (j.ok) setNotice(j.note || '测完了，看「模型延迟」卡片（通的按快→慢排）')
          else setSaveError(`探测失败：${j.error ?? '宿主没给原因'}`)
          await load()
        } catch (err) {
          setSaveError(String(err?.message ?? err))
        } finally {
          setBusy('')
        }
      }, [load, busy])

      if (!status) {
        return h(
          'div',
          { style: C.wrap },
          h('div', { style: C.h2 }, NAMES.nav),
          error ? h('div', { style: C.err }, `读不到：${error}`) : h('div', { style: C.sub }, '读着呢……'),
        )
      }

      const cfg = status.config?.effective ?? {}
      const cur = form ?? {
        enabled: Boolean(cfg.enabled),
        autoChain: Boolean(cfg.autoChain),
        maxSwitches: cfg.maxSwitches ?? 8,
        breakerMinutes: cfg.breakerMinutes ?? 5,
        excludeSet: new Set(cfg.excludeProviders ?? []),
        ignoreCodes: (cfg.ignoreCodes ?? []).join('、'),
        chainSel: new Set((cfg.chain ?? []).map((e) => ck(e.provider, e.model))),
        contentRescueEnabled: cfg.contentRescue?.enabled !== false,
        imageOffloadEnabled: cfg.imageOffload?.enabled !== false,
        imageOffloadMaxImages: cfg.imageOffload?.maxImages ?? 4,
        imageOffloadMaxBytesKB: Math.round((cfg.imageOffload?.maxBytes ?? 524288) / 1024),
        autoContinueEnabled: cfg.autoContinue?.enabled !== false,
        autoContinueMax: cfg.autoContinue?.maxContinues ?? 3,
        autoContinueText: cfg.autoContinue?.promptText ?? '继续',
        latencyEnabled: cfg.latency?.enabled === true,
        latencyMode: cfg.latency?.mode === 'catalog' ? 'catalog' : 'call',
        latencyTimeoutMs: cfg.latency?.timeoutMs ?? 8000,
        latencyIntervalMin: cfg.latency?.intervalMinutes ?? 0,
        autoShiftEnabled: cfg.autoShift?.enabled === true,
        autoShiftCooldownMin: cfg.autoShift?.cooldownMinutes ?? 30,
        autoShiftMaxPerRound: cfg.autoShift?.maxPerRound ?? 3,
        throttleEnabled: cfg.throttle?.enabled === true,
        throttleScope: cfg.throttle?.scope === 'global' ? 'global' : 'provider',
        throttleRpm: cfg.throttle?.rpm ?? 40,
        throttleMaxWaitSec: Math.round((cfg.throttle?.maxWaitMs ?? 15000) / 1000),
      }
      const setField = (key, value) => setForm({ ...cur, [key]: value })
      const recent = status.recent ?? []
      const agents = status.agents ?? []
      const counts = status.counters ?? {}
      const overrides = status.config?.overrides ?? {}
      const overrideKeys = Object.keys(overrides)
      const breakers = status.breakers ?? []
      const breakerText = breakers.length
        ? `${breakers.slice(0, 3).map((b) => `${b.provider}/${b.model}（${fmtAge(b.restMs)}后解禁）`).join('、')}${breakers.length > 3 ? ` 等 ${breakers.length} 个` : ''}`
        : '没有'
      const rescueChains = status.contentRescue?.actives ?? []
      const rescueText = status.contentRescue?.enabled === false
        ? '关着'
        : rescueChains.length
          ? `${rescueChains.length} 条在救援链上：${rescueChains
              .slice(0, 2)
              .map((r) => `${String(r.sessionId).slice(-8)}（第 ${r.count} 次${r.lastTo ? ` · ${r.lastTo}` : ''}${r.lastWhy ? ` · ${r.lastWhy}` : ''}）`)
              .join('、')}${rescueChains.length > 2 ? ' 等' : ''}`
          : '开着，当前没有在救的会话'
      const latency = status.latency ?? { running: false, lastRun: null, rows: [] }
      const latencyRowsAll = latency.rows ?? []
      const latencyOkCount = latencyRowsAll.filter((r) => r.ok).length
      const fastest = latencyRowsAll.find((r) => r.ok)
      const latencyText = latency.running
        ? '测着呢…'
        : latencyRowsAll.length
          ? `${latencyOkCount}/${latencyRowsAll.length} 条通 · 最快 ${
              fastest ? `${fastest.ms}ms（${fastest.provider}${fastest.model ? `/${fastest.model}` : ''}）` : '—'
            } · ${fmtWhen(latency.lastRun)}`
          : '还没测过（点下面卡片的「测延迟」）'
      const autoShift = status.autoShift ?? { enabled: false, cooldowns: [], lastRun: null }
      const autoShiftText = !autoShift.enabled
        ? '关着'
        : (autoShift.cooldowns ?? []).length
          ? `开着 · ${autoShift.cooldowns.length} 个会话在冷却 · 上次巡检 ${fmtWhen(autoShift.lastRun)}`
          : autoShift.lastRun
            ? `开着 · 上次巡检 ${fmtWhen(autoShift.lastRun)}（没有要切的会话）`
            : '开着，等第一轮探测'
      const samples = status.samples ?? []
      const sampleFor = (r) => samples.find((s) => s.provider === r.provider && s.model === (r.model ?? ''))
      const states = status.states ?? []
      const statesText = states.length
        ? `${states.length} 条异常/近期状态：${states
            .slice(0, 3)
            .map((s) => `${s.provider}/${s.model}:${s.state}`)
            .join('、')}${states.length > 3 ? ' 等' : ''}`
        : '都正常（无 open/rate_limited 端点）'
      const throttle = status.throttle ?? { enabled: false, rows: [] }
      const throttleRows = throttle.rows ?? []
      const throttleText = !throttle.enabled
        ? '关着'
        : throttleRows.length
          ? throttleRows
              .slice(0, 3)
              .map((r) => `${r.provider} ${r.used}/${r.limit}${r.waiting ? `（${r.waiting} 排队）` : ''}`)
              .join('、') + (throttleRows.length > 3 ? ' 等' : '')
          : `开着（${throttle.rpm} 次/分钟），窗口空闲`

      const dirRows = dir.rows ?? []
      const dirKeys = new Set()
      for (const row of dirRows) for (const m of row.models ?? []) dirKeys.add(ck(row.provider, m))
      const extras = (cfg.chain ?? []).filter((e) => !dirKeys.has(ck(e.provider, e.model)))
      const excludedSet = cur.excludeSet ?? new Set()
      /* 已排除但目录里看不到的 provider：也要给一个勾选框，否则目录加载失败/该 provider
       * 被摘掉之后，这个排除永远取消不了（只能手改 config.json）。 */
      const dirProviders = new Set(dirRows.map((r) => r.provider))
      const staleExcludes = [...excludedSet].filter((p) => !dirProviders.has(p))
      /* 勾选顺序就是故障转移顺序：给每个已勾的项标号，并允许显式上移/下移，
       * 别让「取消再勾」把顺序悄悄改掉却看不出来。 */
      const chainArr = [...(cur.chainSel ?? [])]
      const orderOf = (k) => chainArr.indexOf(k) + 1
      const moveChain = (k, delta) => {
        const next = [...chainArr]
        const i = next.indexOf(k)
        const j = i + delta
        if (i < 0 || j < 0 || j >= next.length) return
        ;[next[i], next[j]] = [next[j], next[i]]
        setField('chainSel', new Set(next))
      }
      const chainSummary = chainFromSelection(cur.chainSel ?? new Set(), dirRows, cfg.chain)
        .map((e) => e.model ? `${e.provider}/${e.model}` : String(e))
        .join(' → ')
      const toggleChain = (provider, model) => {
        const next = new Set(cur.chainSel ?? [])
        const k = ck(provider, model)
        if (next.has(k)) next.delete(k)
        else next.add(k)
        setField('chainSel', next)
      }
      const toggleExclude = (provider) => {
        const next = new Set(excludedSet)
        if (next.has(provider)) next.delete(provider)
        else next.add(provider)
        setField('excludeSet', next)
      }
      const chainPayload = chainFromSelection(cur.chainSel ?? new Set(), dirRows, cfg.chain)

      return h(
        'div',
        { style: C.wrap },
        h('div', null, h('div', { style: C.h2 }, NAMES.nav), h('p', { style: C.sub }, '模型报错（429、限流、宕了）之后，自动换一条能用的路线把话接着说完：先走你勾的备选模型，都没有再自动找同模型的备用源。切失败的模型歇几分钟再考虑，不每个回合都白撞一遍。')),
        error ? h('div', { style: C.err }, `读不到运行状态：${error}`) : null,
        saveError ? h('div', { style: C.err }, saveError) : null,
        status?.config?.overridesError
          ? h('div', { style: C.err }, `覆盖层没读出来（正在用上一次的值）：${status.config.overridesError}`)
          : null,
        notice ? h('div', { style: C.ok }, notice) : null,

        h(
          Card,
          {
            title: '运行状态',
            right: h('span', { style: { ...C.sub, marginLeft: 'auto' } }, cur.enabled ? '开着' : '关着（保存后生效）'),
          },
          h(KV, {
            pairs: [
              ['版本', `${status.plugin?.name} v${status.plugin?.version}`],
              ['已运行', fmtAge(status.plugin?.uptimeMs)],
              ['累计切换', `${counts.switchesTotal ?? 0} 次`],
              ['记着的会话', `${counts.agentsTracked ?? 0} 条`],
              ['认识的 provider', (status.providers ?? []).length ? `${(status.providers ?? []).length} 个` : '—'],
              ['熔断中', breakerText],
              ['内容筛救援', rescueText],
              ['模型延迟', latencyText],
              ['延迟巡检', autoShiftText],
              ['请求节流', throttleText],
              ['调度状态', statesText],
              ['设置页覆盖', overrideKeys.length ? `${overrideKeys.length} 项（${overrideKeys.map((k) => (overrides[k] === null ? `${k}=关闭` : k)).join('、')}）` : '没有（全按默认）'],
              ['状态目录', status.paths?.dataDir ?? '—'],
            ],
          }),
        ),

        h(
          Card,
          { title: `最近切换（${recent.length}）` },
          recent.length === 0
            ? h('div', { style: C.sub }, '还没切换过。要么一直顺，要么它还没遇到该出手的错。')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                recent.map((e, i) =>
                  h(
                    'div',
                    { key: `${e.at}-${i}`, style: C.entry },
                    h('div', { style: C.mono }, `${e.from}  →  ${e.to}`),
                    h(
                      'div',
                      { style: C.sub },
                      `${e.why} · ${e.code}${e.status ? `（HTTP ${e.status}）` : ''} · ${fmtWhen(e.at)}`,
                    ),
                    Array.isArray(e.explain) && e.explain.length
                      ? h('div', { style: { ...C.sub, opacity: 0.7, paddingLeft: 8 } }, `↳ ${e.explain.join(' → ')}`)
                      : null,
                  ),
                ),
              ),
        ),

        h(
          Card,
          { title: `走着的会话（${agents.length}）` },
          agents.length === 0
            ? h('div', { style: C.sub }, '还没有会话被记着——发条消息、或者等一次失败就有了。')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                agents.map((a) =>
                  h(
                    'div',
                    { key: a.id, style: C.entry },
                    h('div', { style: C.mono }, `${String(a.id).slice(-10)} · 主 ${a.base ?? '—'} · 现在 ${a.current ?? '—'}`),
                    h('div', { style: C.sub }, a.override ? `按在备选上：${a.override}` : `走主路由 · 本回合切过 ${a.switches} 次`),
                  ),
                ),
              ),
        ),

        h(
          Card,
          {
            title: '模型延迟',
            right: h(
              'button',
              {
                type: 'button',
                style: { ...C.btn, marginLeft: 'auto' },
                disabled: busy === 'probe' || Boolean(latency.running),
                title: '对已配置的备选链与内容兜底各测一次延迟（真实请求模式每条约花 1 个 token）',
                onClick: () => void runProbe(),
              },
              busy === 'probe' || latency.running ? '测着呢…' : '测延迟',
            ),
          },
          latencyRowsAll.length === 0
            ? h(
                'div',
                { style: C.sub },
                '还没测过。点「测延迟」对已配置的备选链（勾选顺序）和内容兜底逐条测延迟：真实请求模式发 maxTokens=1 的最小请求测首响应，链路任何一环坏了都会直接显示为失败——哪条快、哪条通，调链顺序心里有数。',
              )
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                latencyRowsAll.map((r) =>
                  h(
                    'div',
                    { key: `${r.provider}\u0000${r.model ?? ''}`, style: C.entry },
                    h(
                      'div',
                      { style: { ...C.row, justifyContent: 'space-between' } },
                      h('div', { style: C.mono }, `${r.provider}${r.model ? `/${r.model}` : '（整个 provider 的目录）'}`),
                      r.ok
                        ? h('span', { style: C.ok }, `${r.ms} ms`)
                        : h('span', { style: C.err }, '失败'),
                    ),
                    h(
                      'div',
                      { style: C.sub },
                      `${r.mode === 'catalog' ? '目录 RTT' : '真实请求首响应'} · ${fmtWhen(r.at)}${r.ok ? '' : ` · ${r.error ?? '失败'}`}${
                        sampleFor(r) ? ` · 实测 TTFT 中位 ${sampleFor(r).medianTtftMs}ms（近 ${sampleFor(r).ok} 次成功，成功率 ${Math.round((sampleFor(r).ok / Math.max(1, sampleFor(r).ok + sampleFor(r).fail)) * 100)}%）` : ''
                      }`,
                    ),
                  ),
                ),
              ),
        ),

        h(
          Card,
          { title: '配置' },
          h('div', { style: { padding: '10px 12px', borderRadius: 9, background: 'var(--dsw-alias-bg-l2, rgba(127,127,127,.07))', fontSize: 12, lineHeight: 1.65 } },
            '自动故障处理：请求失败后，若备选模型没有 30 分钟内的延迟数据，会先自动探测已配置的备选，再优先切换到实测最快且健康的模型。真实请求探测每个模型约消耗 1 个 token；健康的当前模型不会仅因速度慢而被主动切走。'
          ),
          h(
            'div',
            { style: C.row },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.enabled), onChange: (ev) => setField('enabled', ev.target.checked) }), ' 总开关'),
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.autoChain), onChange: (ev) => setField('autoChain', ev.target.checked) }), ' 自动找同模型备用源'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '一个回合最多切'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 50, value: cur.maxSwitches, onChange: (ev) => setField('maxSwitches', ev.target.value) }),
            h('span', { style: C.sub }, '次（切走后会话保持备选，直到你手动换回或再失败）'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '切失败的模型歇'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 720, value: cur.breakerMinutes, onChange: (ev) => setField('breakerMinutes', ev.target.value) }),
            h('span', { style: C.sub }, '分钟再试（0 = 不歇；歇着的不进候选，全都歇着就照常试）'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '这些失败码不切（顿号分隔；清空 = 回到默认保护：中止、上下文超限、请求本身坏、要图片卸载）'),
            h('input', {
              style: { ...C.input, flex: 1, minWidth: 220 },
              value: cur.ignoreCodes,
              onChange: (ev) => setField('ignoreCodes', ev.target.value),
            }),
          ),
          h('div', { style: { ...C.row, marginTop: 8 } },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.contentRescueEnabled), onChange: (ev) => setField('contentRescueEnabled', ev.target.checked) }), ' 内容筛（422）自动救援：剥旧图 → 换同模型备用源 → 兜底，然后替你发「继续」接着跑'),
          ),
          h('div', { style: { ...C.row, marginTop: 8 } },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.imageOffloadEnabled), onChange: (ev) => setField('imageOffloadEnabled', ev.target.checked) }), ' 内容筛时剥旧图（422 救援第一步）'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '请求里最多保留'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 50, value: cur.imageOffloadMaxImages, onChange: (ev) => setField('imageOffloadMaxImages', ev.target.value) }),
            h('span', { style: C.sub }, '张、合计不超过'),
            h('input', { style: { ...C.input, minWidth: 72 }, type: 'number', min: 0, max: 65536, value: cur.imageOffloadMaxBytesKB, onChange: (ev) => setField('imageOffloadMaxBytesKB', ev.target.value) }),
            h('span', { style: C.sub }, 'KB——超了从最旧的图开始剥（账本不动，请求里换占位文字）'),
          ),
          h('div', { style: { ...C.row, marginTop: 8 } },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.autoContinueEnabled), onChange: (ev) => setField('autoContinueEnabled', ev.target.checked) }), ' 输出被 token 上限截断时自动续写（替你发「继续」）'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '同一会话连续自动续写最多'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 20, value: cur.autoContinueMax, onChange: (ev) => setField('autoContinueMax', ev.target.value) }),
            h('span', { style: C.sub }, '次；续写指令'),
            h('input', { style: { ...C.input, minWidth: 120 }, value: cur.autoContinueText, onChange: (ev) => setField('autoContinueText', ev.target.value) }),
            h('span', { style: C.sub }, '（正常完成即清零计数）'),
          ),
          h('div', { style: { ...C.row, marginTop: 8 } },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.latencyEnabled), onChange: (ev) => setField('latencyEnabled', ev.target.checked) }), ' 定时延迟轮测（失败时也会自动补测过期数据；这里控制后台定时刷新）'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '探测方式'),
            h(
              'select',
              { style: { ...C.input, minWidth: 300 }, value: cur.latencyMode, onChange: (ev) => setField('latencyMode', ev.target.value) },
              h('option', { value: 'call' }, '真实请求（maxTokens=1 测首响应；模型粒度，每条约 1 token）'),
              h('option', { value: 'catalog' }, '只测目录（零成本；只有 provider 粒度，可能偏小）'),
            ),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '单条超时'),
            h('input', { style: { ...C.input, minWidth: 72 }, type: 'number', min: 1000, max: 60000, value: cur.latencyTimeoutMs, onChange: (ev) => setField('latencyTimeoutMs', ev.target.value) }),
            h('span', { style: C.sub }, '毫秒；自动轮测间隔'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 1440, value: cur.latencyIntervalMin, onChange: (ev) => setField('latencyIntervalMin', ev.target.value) }),
            h('span', { style: C.sub }, '分钟（0 = 只手动点「测延迟」）'),
          ),
          h('div', { style: { ...C.row, marginTop: 8 } },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.autoShiftEnabled), onChange: (ev) => setField('autoShiftEnabled', ev.target.checked) }), ' 延迟巡检自动切换：跟着上面的轮测间隔跑（要每 5 分钟巡检就把间隔设 5）；只动「当前路线探测不通」的会话，切到实测最快且健康的备选——健康的路线延迟再高也不碰'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '同一会话两次自动切换最少隔'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 1440, value: cur.autoShiftCooldownMin, onChange: (ev) => setField('autoShiftCooldownMin', ev.target.value) }),
            h('span', { style: C.sub }, '分钟；一轮探测最多切'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 50, value: cur.autoShiftMaxPerRound, onChange: (ev) => setField('autoShiftMaxPerRound', ev.target.value) }),
            h('span', { style: C.sub }, '个会话（上游大面积挂时不雪崩连切）'),
          ),
          h('div', { style: { ...C.row, marginTop: 8 } },
            h('label', null, h('input', { type: 'checkbox', checked: Boolean(cur.throttleEnabled), onChange: (ev) => setField('throttleEnabled', ev.target.checked) }), ' 请求节流：按「每分钟调用次数」限制——免费层 429 的根治（超频排队等窗口滑出，不再撞墙）'),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '计数口径'),
            h(
              'select',
              { style: { ...C.input, minWidth: 300 }, value: cur.throttleScope, onChange: (ev) => setField('throttleScope', ev.target.value) },
              h('option', { value: 'provider' }, '每个 provider 各自独立 40 次（key 分属不同账户）'),
              h('option', { value: 'global' }, '所有 provider 共享 40 次（多把 key 其实是同一账户，NVIDIA 配额按账户算）'),
            ),
          ),
          h(
            'div',
            { style: C.row },
            h('span', { style: C.sub }, '每分钟最多'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 1, max: 1000, value: cur.throttleRpm, onChange: (ev) => setField('throttleRpm', ev.target.value) }),
            h('span', { style: C.sub }, '次调用；最多排队等'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 120, value: cur.throttleMaxWaitSec, onChange: (ev) => setField('throttleMaxWaitSec', ev.target.value) }),
            h('span', { style: C.sub }, '秒（超时放行，交给失败转移兜底）'),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h(
              'div',
              { style: C.row },
              h('span', { style: C.sub }, '备选模型（勾了才可能切过去；先勾的先试，一个都没勾就只靠自动找同模型备用源）'),
              h('button', { type: 'button', style: { ...C.btn, fontSize: 11, padding: '2px 8px' }, disabled: dir.busy, onClick: () => void loadDir() }, dir.busy ? '刷新中…' : '刷新目录'),
            ),
            !dir.rows
              ? h('div', { style: C.sub }, dir.error ? `目录读不到：${dir.error}（点「刷新目录」再试）` : '正在读模型目录……首次可能要几秒（要问一遍各家 provider）。')
              : dirRows.length === 0
                ? h('div', { style: C.sub }, '宿主一个 provider 都没报出来。')
                : dirRows.map((row) => {
                    const excluded = excludedSet.has(row.provider)
                    return h(
                      'div',
                      { key: row.provider, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                      h(
                        'div',
                        { style: { ...C.row, justifyContent: 'space-between' } },
                        h('div', { style: C.groupHead }, `${row.provider}${row.ok ? '' : '（目录拿不到，切换不会挑它）'}`),
                        h(
                          'label',
                          { style: { ...C.chip, opacity: excluded ? 1 : 0.7 }, title: '勾上后这个 provider 一概不切过去，连「自动找同模型备用源」也不会挑它' },
                          h('input', { type: 'checkbox', checked: excluded, onChange: () => toggleExclude(row.provider) }),
                          '整组不切',
                        ),
                      ),
                      (row.models ?? []).length === 0
                        ? h('div', { style: C.sub }, '（没有可用模型）')
                        : h(
                            'div',
                            { style: { ...C.chips, opacity: excluded ? 0.4 : 1 } },
                            row.models.map((m) => {
                              const k = ck(row.provider, m)
                              const picked = (cur.chainSel ?? new Set()).has(k)
                              return h(
                                'label',
                                { key: k, style: C.chip },
                                h('input', { type: 'checkbox', checked: picked, onChange: () => toggleChain(row.provider, m) }),
                                picked ? `${orderOf(k)}. ${m}` : m,
                                picked
                                  ? h('span', {
                                      style: { display: 'inline-flex', gap: 2, marginLeft: 4 },
                                      children: [
                                        h('button', { type: 'button', style: C.miniBtn, title: '往前挪一位', onClick: (ev) => { ev.preventDefault(); moveChain(k, -1) } }, '↑'),
                                        h('button', { type: 'button', style: C.miniBtn, title: '往后挪一位', onClick: (ev) => { ev.preventDefault(); moveChain(k, 1) } }, '↓'),
                                      ],
                                    })
                                  : null,
                              )
                            }),
                          ),
                    )
                  }),
            chainSummary
              ? h('div', { style: { ...C.sub, marginTop: 2 } }, `故障转移顺序：${chainSummary}`)
              : null,
            staleExcludes.length
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                  h('div', { style: C.groupHead }, '已排除、但当前目录里看不到的 provider（勾掉才会重新参与切换）'),
                  h(
                    'div',
                    { style: C.chips },
                    staleExcludes.map((p) =>
                      h(
                        'label',
                        { key: p, style: C.chip, title: '不在当前目录里：勾掉后它会重新参与候选' },
                        h('input', { type: 'checkbox', checked: true, onChange: () => toggleExclude(p) }),
                        `${p}（不在目录）`,
                      ),
                    ),
                  ),
                )
              : null,
            extras.length
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                  h('div', { style: C.groupHead }, '已配置但不在上面目录里的'),
                  h(
                    'div',
                    { style: C.chips },
                    extras.map((e) => {
                      const k = ck(e.provider, e.model)
                      return h(
                        'label',
                        { key: k, style: C.chip },
                        h('input', { type: 'checkbox', checked: (cur.chainSel ?? new Set()).has(k), onChange: () => toggleChain(e.provider, e.model) }),
                        `${e.provider}/${e.model}`,
                      )
                    }),
                  ),
                )
              : null,
          ),
          h(
            'div',
            { style: C.row },
            h(
              'button',
              {
                style: C.btn,
                disabled: busy === 'config',
                onClick: () => {
                  /* 数字项校验（2026-12-09 修）：以前 `Number(x) || 0` 把空输入框/乱填
                   * 都变成 0，而服务端 0 全部合法 —— 用户清空一个格子就等于静默关掉
                   * 该项功能（最大切换次数=0、续写上限=0、字节预算=0 的语义还各不相同）。
                   * 现在：空/非法就当场说清楚，并且一个键都不发（避免半截保存）。 */
                  const intField = (label, value, min, max) => {
                    const s = String(value ?? '').trim()
                    if (s === '') {
                      setNotice('')
                      setSaveError(`${label}：不能空着（要 ${min}–${max} 的整数）`)
                      return null
                    }
                    const n = Number(s)
                    if (!Number.isFinite(n) || Math.floor(n) !== n || n < min || n > max) {
                      setNotice('')
                      setSaveError(`${label}：要 ${min}–${max} 的整数（现在填的是「${s}」）`)
                      return null
                    }
                    return n
                  }
                  const maxSwitches = intField('一个回合最多切', cur.maxSwitches, 0, 50)
                  if (maxSwitches === null) return
                  const breakerMinutes = intField('熔断时长', cur.breakerMinutes, 0, 720)
                  if (breakerMinutes === null) return
                  const maxImages = intField('保留图片张数', cur.imageOffloadMaxImages, 0, 50)
                  if (maxImages === null) return
                  const maxBytesKB = intField('图片字节预算（KB）', cur.imageOffloadMaxBytesKB, 0, 65536)
                  if (maxBytesKB === null) return
                  const maxContinues = intField('连续续写上限', cur.autoContinueMax, 0, 20)
                  if (maxContinues === null) return
                  const latencyTimeoutMs = intField('单条探测超时（毫秒）', cur.latencyTimeoutMs, 1000, 60000)
                  if (latencyTimeoutMs === null) return
                  const latencyIntervalMin = intField('自动轮测间隔（分钟）', cur.latencyIntervalMin, 0, 1440)
                  if (latencyIntervalMin === null) return
                  const autoShiftCooldownMin = intField('巡检切换冷却（分钟）', cur.autoShiftCooldownMin, 0, 1440)
                  if (autoShiftCooldownMin === null) return
                  const autoShiftMaxPerRound = intField('一轮巡检最多切（个会话）', cur.autoShiftMaxPerRound, 0, 50)
                  if (autoShiftMaxPerRound === null) return
                  const throttleRpm = intField('每分钟调用上限', cur.throttleRpm, 1, 1000)
                  if (throttleRpm === null) return
                  const throttleMaxWaitSec = intField('节流最大排队（秒）', cur.throttleMaxWaitSec, 0, 120)
                  if (throttleMaxWaitSec === null) return
                  const promptText = String(cur.autoContinueText ?? '').trim()
                  if (promptText === '') {
                    setNotice('')
                    setSaveError('续写指令：不能空着（清空会被服务端换回「继续」）')
                    return
                  }
                  void saveConfig({
                    enabled: Boolean(cur.enabled),
                    autoChain: Boolean(cur.autoChain),
                    maxSwitches,
                    breakerMinutes,
                    excludeProviders: [...(cur.excludeSet ?? [])],
                    ignoreCodes: String(cur.ignoreCodes ?? ''),
                    contentRescue: {
                      enabled: Boolean(cur.contentRescueEnabled),
                    },
                    imageOffload: {
                      enabled: Boolean(cur.imageOffloadEnabled),
                      maxImages,
                      maxBytes: maxBytesKB * 1024,
                    },
                    autoContinue: {
                      enabled: Boolean(cur.autoContinueEnabled),
                      maxContinues,
                      promptText,
                    },
                    latency: {
                      enabled: Boolean(cur.latencyEnabled),
                      timeoutMs: latencyTimeoutMs,
                      mode: cur.latencyMode === 'catalog' ? 'catalog' : 'call',
                      intervalMinutes: latencyIntervalMin,
                    },
                    autoShift: {
                      enabled: Boolean(cur.autoShiftEnabled),
                      cooldownMinutes: autoShiftCooldownMin,
                      maxPerRound: autoShiftMaxPerRound,
                    },
                    throttle: {
                      enabled: Boolean(cur.throttleEnabled),
                      scope: cur.throttleScope === 'global' ? 'global' : 'provider',
                      rpm: throttleRpm,
                      windowMs: 60000,
                      maxWaitMs: throttleMaxWaitSec * 1000,
                    },
                    chain: chainPayload,
                  })
                },
              },
              '保存',
            ),
            h('button', { type: 'button', style: C.btn, onClick: () => setForm(null) }, '还原'),
            h(
              'button',
              {
                style: C.btn,
                disabled: busy === 'config',
                title: '清空覆盖层，全部回落 cordis.patch.yml 里的默认配置',
                onClick: () => void saveConfig({ reset: true }),
              },
              '全部回落默认',
            ),
            h('span', { style: { ...C.sub, marginLeft: 'auto' } }, '保存写进数据目录的覆盖层，立刻生效，不用重启'),
          ),
        ),

        h(Card, { title: '日志末尾' }, h('pre', { style: C.log }, (status.logs ?? []).join('\n') || '（还没有日志）')),
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.slots.inject(
            'settings.section',
            () =>
              ctx.slots.register(
                { name: 'settings.section', id: 'dsh-model-failover', order: 9.6, label: () => NAMES.nav },
                BodySection,
              ),
            'dsh-model-failover: settings section',
          ),
        'dsh-model-failover: settings section',
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.BodySection = BodySection
    return module.exports
  },
})
