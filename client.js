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
      wrap: { display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0 24px' },
      h2: { margin: '0', fontSize: 15, fontWeight: 600 },
      sub: { margin: 0, fontSize: 12, opacity: 0.65, lineHeight: 1.6 },
      card: {
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))',
        borderRadius: 8,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      cardTitle: { fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 },
      kv: { display: 'grid', gridTemplateColumns: '104px 1fr', gap: '4px 10px', fontSize: 12, alignItems: 'baseline' },
      k: { opacity: 0.6 },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      input: {
        background: 'var(--dsw-alias-bg-l2, rgba(127,127,127,.08))',
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))',
        borderRadius: 6,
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
        borderRadius: 6,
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
      const chain = []
      for (const row of dirRows ?? [])
        for (const m of row.models ?? [])
          if (sel.has(ck(row.provider, m))) chain.push(`${row.provider}/${m}`)
      for (const e of configured ?? []) {
        const s = `${e.provider}/${e.model}`
        if (sel.has(ck(e.provider, e.model)) && !chain.includes(s)) chain.push(s)
      }
      return chain
    }

    function BodySection() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState('')
      const [form, setForm] = useState(null)
      const [dir, setDir] = useState({ rows: null, error: '', busy: false })

      const loadDir = useCallback(async () => {
        setDir((d) => ({ ...d, busy: true }))
        try {
          const r = await fetch(API + '/models', { headers: { accept: 'application/json' } })
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          const j = await r.json()
          setDir({ rows: Array.isArray(j.providers) ? j.providers : [], error: '', busy: false })
        } catch (err) {
          setDir({ rows: null, error: String(err?.message ?? err), busy: false })
        }
      }, [])

      useEffect(() => {
        void loadDir()
      }, [loadDir])

      const load = useCallback(async () => {
        try {
          const r = await fetch(API + '/status', { headers: { accept: 'application/json' } })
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
          setBusy('config')
          setNotice('')
          try {
            const r = await fetch(API + '/config', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify(payload),
            })
            const j = await r.json().catch(() => ({}))
            if (j.rejected?.length) {
              setError(j.rejected.map((x) => `${x.key}：${x.why}`).join('；'))
            } else if (j.ok) {
              setError('')
              setNotice('改好了，立刻生效')
            } else {
              setError('一个都没改')
            }
            await load()
          } catch (err) {
            setError(String(err?.message ?? err))
          } finally {
            setBusy('')
          }
        },
        [load],
      )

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
        cooldownMinutes: cfg.cooldownMinutes ?? 10,
        breakerMinutes: cfg.breakerMinutes ?? 5,
        excludeSet: new Set(cfg.excludeProviders ?? []),
        ignoreCodes: (cfg.ignoreCodes ?? []).join('、'),
        chainSel: new Set((cfg.chain ?? []).map((e) => ck(e.provider, e.model))),
        imageOffloadEnabled: cfg.imageOffload?.enabled !== false,
        imageOffloadMaxImages: cfg.imageOffload?.maxImages ?? 4,
        imageOffloadMaxBytesKB: Math.round((cfg.imageOffload?.maxBytes ?? 524288) / 1024),
        autoContinueEnabled: cfg.autoContinue?.enabled !== false,
        autoContinueMax: cfg.autoContinue?.maxContinues ?? 3,
        autoContinueText: cfg.autoContinue?.promptText ?? '继续',
      }
      const setField = (key, value) => setForm({ ...cur, [key]: value })
      const recent = status.recent ?? []
      const agents = status.agents ?? []
      const counts = status.counters ?? {}
      const overrides = status.config?.overrides ?? {}
      const overrideKeys = Object.keys(overrides).filter((k) => overrides[k] !== null)
      const breakers = status.breakers ?? []
      const breakerText = breakers.length
        ? `${breakers.slice(0, 3).map((b) => `${b.provider}/${b.model}（${fmtAge(b.restMs)}后解禁）`).join('、')}${breakers.length > 3 ? ` 等 ${breakers.length} 个` : ''}`
        : '没有'

      const dirRows = dir.rows ?? []
      const dirKeys = new Set()
      for (const row of dirRows) for (const m of row.models ?? []) dirKeys.add(ck(row.provider, m))
      const extras = (cfg.chain ?? []).filter((e) => !dirKeys.has(ck(e.provider, e.model)))
      const excludedSet = cur.excludeSet ?? new Set()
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
        error ? h('div', { style: C.err }, error) : null,
        notice ? h('div', { style: C.ok }, notice) : null,

        h(
          Card,
          {
            title: '运行状态',
            right: h('span', { style: { ...C.sub, marginLeft: 'auto' } }, cfg.enabled ? '开着' : '关着'),
          },
          h(KV, {
            pairs: [
              ['版本', `${status.plugin?.name} v${status.plugin?.version}`],
              ['已运行', fmtAge(status.plugin?.uptimeMs)],
              ['累计切换', `${counts.switchesTotal ?? 0} 次`],
              ['记着的会话', `${counts.agentsTracked ?? 0} 条`],
              ['认识的 provider', (status.providers ?? []).length ? `${(status.providers ?? []).length} 个` : '—'],
              ['熔断中', breakerText],
              ['设置页覆盖', overrideKeys.length ? `${overrideKeys.length} 项（${overrideKeys.join('、')}）` : '没有（全按默认）'],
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
          { title: '配置' },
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
            h('span', { style: C.sub }, '次；切走后过'),
            h('input', { style: { ...C.input, minWidth: 56 }, type: 'number', min: 0, max: 1440, value: cur.cooldownMinutes, onChange: (ev) => setField('cooldownMinutes', ev.target.value) }),
            h('span', { style: C.sub }, '分钟回主模型'),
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
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            h(
              'div',
              { style: C.row },
              h('span', { style: C.sub }, '备选模型（勾了才可能切过去；先勾的先试，一个都没勾就只靠自动找同模型备用源）'),
              h('button', { style: { ...C.btn, fontSize: 11, padding: '2px 8px' }, disabled: dir.busy, onClick: () => void loadDir() }, dir.busy ? '刷新中…' : '刷新目录'),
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
                              return h(
                                'label',
                                { key: k, style: C.chip },
                                h('input', { type: 'checkbox', checked: (cur.chainSel ?? new Set()).has(k), onChange: () => toggleChain(row.provider, m) }),
                                m,
                              )
                            }),
                          ),
                    )
                  }),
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
                onClick: () =>
                  void saveConfig({
                    enabled: Boolean(cur.enabled),
                    autoChain: Boolean(cur.autoChain),
                    maxSwitches: Number(cur.maxSwitches) || 0,
                    cooldownMinutes: Number(cur.cooldownMinutes) || 0,
                    breakerMinutes: Number(cur.breakerMinutes) || 0,
                    excludeProviders: [...(cur.excludeSet ?? [])],
                    ignoreCodes: String(cur.ignoreCodes ?? ''),
                    imageOffload: {
                      enabled: Boolean(cur.imageOffloadEnabled),
                      maxImages: Number(cur.imageOffloadMaxImages) || 0,
                      maxBytes: (Number(cur.imageOffloadMaxBytesKB) || 0) * 1024,
                    },
                    autoContinue: {
                      enabled: Boolean(cur.autoContinueEnabled),
                      maxContinues: Number(cur.autoContinueMax) || 0,
                      promptText: String(cur.autoContinueText ?? '继续') || '继续',
                    },
                    chain: chainPayload,
                  }),
              },
              '保存',
            ),
            h('button', { style: C.btn, onClick: () => setForm(null) }, '还原'),
            h('span', { ...C.sub, marginLeft: 'auto' }, '保存写进数据目录的覆盖层，立刻生效，不用重启'),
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
