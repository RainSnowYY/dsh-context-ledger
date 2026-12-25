/**
 * dsh-context-ledger — 客户端
 *
 * 挂在每一轮回复下面（conversation.chat.turnTail），一行小字：
 *   账单 · 本步 194.0K · 干活 0.5% · 本场 2.34B · 12010 步
 * 点开是一张卡：三个数 + 曲线 + 一句带数字的话。
 *
 * 三条硬规矩（都来自这个仓库踩过的坑）：
 *   1. 字号最小 0.9em，不许再小（他 2026-11-08 的要求）
 *   2. 不用裸 <button>，一律可点的 div/span（坑 #26：裸 button 在回复区点不动）
 *   3. 注册插槽必须给 id（坑 #2：不给直接抛错）
 *   读不到就明说读不到，不显示 0。
 */

window.__ModuleLoader__.load({
  id: 'dsh-context-ledger',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useCallback } = React
    const API = '/plugins/dsh-context-ledger'

    const FS = { body: '1em', small: '0.95em', min: '0.9em' }
    const MUTED = 'rgba(128,128,128,0.85)'
    const LINE = 'rgba(128,128,128,0.22)'
    const FILL = 'rgba(128,128,128,0.10)'

    /* ---------------- 数字格式：不写小数点后一堆零 ----------------
       单位用 K / M / B（他 2026-11-14 说的：万看不习惯）。
       千位以下给整数；十亿以上折成 B，免得写成 2335M 那种长数。 */
    function fmtTok(n) {
      const v = Number(n) || 0
      if (!v) return '0'
      if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B'
      if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M'
      if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K'
      return String(Math.round(v))
    }
    function fmtPct(x, d) {
      const v = (Number(x) || 0) * 100
      return v.toFixed(d === undefined ? 1 : d) + '%'
    }
    function fmtPrice(n) {
      const v = Number(n) || 0
      if (!v) return '0'
      if (v >= 1) return v.toFixed(2)
      if (v >= 0.01) return v.toFixed(3)
      return String(Number(v.toPrecision(2)))
    }
    function fmtMoney(v) {
      if (v === null || v === undefined) return null
      const n = Number(v)
      if (!Number.isFinite(n)) return null
      if (n >= 100) return n.toFixed(0)
      if (n >= 1) return n.toFixed(2)
      return n.toFixed(3)
    }

    /* ---------------- 每场只取一次（翻页时几百个尾巴不各发一个请求） ---------------- */
    const CACHE = new Map()
    const TTL = 2000

    function load(sessionId, force) {
      if (!sessionId) return Promise.resolve(null)
      const hit = CACHE.get(sessionId)
      if (!force && hit && Date.now() - hit.at < TTL) return hit.p
      const p = fetch(API + '/ledger?sessionId=' + encodeURIComponent(sessionId))
        .then((r) => r.json())
        .catch(() => null)
      CACHE.set(sessionId, { at: Date.now(), p })
      return p
    }

    /* ---------------- 曲线：只画"最后 60 步"，够看趋势 ---------------- */
    function Spark({ steps }) {
      const rows = steps.slice(-60)
      if (rows.length < 2) return null
      let max = 0
      for (const r of rows) max = Math.max(max, r.total)
      if (!max) return null
      const pts = rows
        .map((r, i) => {
          const x = (i / (rows.length - 1)) * 100
          const y = 30 - (r.total / max) * 28
          return x.toFixed(2) + ',' + y.toFixed(2)
        })
        .join(' ')
      return React.createElement(
        'svg',
        {
          viewBox: '0 0 100 32',
          preserveAspectRatio: 'none',
          style: { width: '100%', height: 32, display: 'block', marginTop: 8, overflow: 'visible' },
          'aria-hidden': true,
        },
        React.createElement('polyline', {
          points: pts,
          fill: 'none',
          stroke: 'currentColor',
          strokeOpacity: 0.45,
          strokeWidth: 1,
          vectorEffect: 'non-scaling-stroke',
          strokeLinejoin: 'round',
        }),
      )
    }

    function Stat({ label, value, sub }) {
      return React.createElement(
        'div',
        { style: { flex: '1 1 0', minWidth: 0 } },
        React.createElement('div', { style: { fontSize: FS.min, color: MUTED } }, label),
        React.createElement(
          'div',
          { style: { fontSize: '1.05em', marginTop: 2, fontVariantNumeric: 'tabular-nums' } },
          value,
        ),
        sub
          ? React.createElement(
              'div',
              { style: { fontSize: FS.min, color: MUTED, marginTop: 2 } },
              sub,
            )
          : null,
      )
    }

    /* ---------------- 主体 ---------------- */
    function TurnTail(props) {
      const sessionId = props && props.sessionId
      const seq = Number(props && props.seq) || 0
      const [data, setData] = useState(null)
      const [open, setOpen] = useState(false)
      const [cfg, setCfg] = useState(null)

      useEffect(() => {
        let alive = true
        load(sessionId).then((d) => {
          if (alive) setData(d)
        })
        fetch(API + '/config')
          .then((r) => r.json())
          .then((c) => {
            if (alive) setCfg(c && c.config)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [sessionId])

      const refresh = useCallback(() => {
        load(sessionId, true).then((d) => setData(d))
      }, [sessionId])

      if (cfg && cfg.showBar === false) return null

      const steps = (data && data.steps) || []
      const mine = seq ? steps.filter((s) => s.seq <= seq) : steps
      const last = mine.length ? mine[mine.length - 1] : null
      const first = mine.length ? mine[0] : null

      let sum = { steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      for (const s of mine) {
        sum.input += s.input
        sum.output += s.output
        sum.cacheRead += s.cacheRead
        sum.cacheWrite += s.cacheWrite
        sum.total += s.total
      }
      const ctx = sum.input + sum.cacheRead
      sum.steps = mine.length
      const cacheRatio = ctx ? sum.cacheRead / ctx : 0
      const workRatio = sum.total ? sum.output / sum.total : 0
      const taxRatio = 1 - workRatio

      // 钱由宿主侧逐步算好（每一步用它自己的模型定价），前端只负责加总
      const price = data && data.price
      let money = null
      for (const s of mine) {
        if (typeof s.cost === 'number' && Number.isFinite(s.cost)) {
          money = (money === null ? 0 : money) + s.cost
        }
      }
      if (money !== null) money = Math.round(money * 1e6) / 1e6

      // 读不到数据：明说，不显示 0
      if (!data) {
        return React.createElement(
          'div',
          { style: { fontSize: FS.min, color: MUTED, marginTop: 6 } },
          '账单 · 读取中…',
        )
      }
      if (data.missing || !steps.length) {
        return React.createElement(
          'div',
          { style: { fontSize: FS.min, color: MUTED, marginTop: 6 } },
          '账单 · 这一场读不到 token（宿主没给 usage，或会话还没走完一步）',
        )
      }

      const last50 = mine.slice(-50)
      let avg50 = 0
      for (const s of last50) avg50 += s.total
      avg50 = last50.length ? Math.round(avg50 / last50.length) : 0
      const base = first ? first.total : 0

      // 钱放最前面：不藏进展开里
      const barText =
        '账单' +
        (money !== null ? ' ¥' + fmtMoney(money) : '') +
        ' · 本步 ' +
        fmtTok(last ? last.total : 0) +
        ' · 干活 ' +
        fmtPct(last ? last.output / last.total : 0) +
        ' · 本场 ' +
        fmtTok(sum.total) +
        ' · ' +
        sum.steps +
        ' 步'

      /* 结论只给一句，带数字 —— 不给"建议优化"这种空话 */
      let advice
      if (sum.steps < 8) {
        advice = '会话还短，等几步之后这条线才有意思。'
      } else if (taxRatio > 0.9) {
        advice =
          '最近 ' +
          last50.length +
          ' 步平均 ' +
          fmtTok(avg50) +
          '／步，本场第一步只有 ' +
          fmtTok(base) +
          '。多出来的 ' +
          fmtTok(Math.max(0, avg50 - base)) +
          ' 是在给历史付钱，不是在干活。'
      } else {
        advice = '干活占比 ' + fmtPct(workRatio) + '，这一场还算健康。'
      }

      return React.createElement(
        'div',
        { style: { marginTop: 6, fontSize: FS.min, lineHeight: 1.7 } },
        // 一行小字：点一下展开
        React.createElement(
          'span',
          {
            onClick: () => {
              const next = !open
              setOpen(next)
              if (next) refresh()
            },
            style: { color: MUTED, cursor: 'pointer', userSelect: 'none', whiteSpace: 'normal' },
            title: '点开看这一场的账',
          },
          barText,
          React.createElement('span', { style: { opacity: 0.6, marginLeft: 4 } }, open ? '▲' : '▼'),
        ),

        open
          ? React.createElement(
              'div',
              {
                style: {
                  marginTop: 8,
                  padding: '10px 12px',
                  border: '1px solid ' + LINE,
                  background: FILL,
                  borderRadius: 8,
                  fontSize: FS.small,
                },
              },
              React.createElement(
                'div',
                { style: { display: 'flex', gap: 12 } },
                React.createElement(Stat, {
                  label: '这一步',
                  value: fmtTok(last ? last.total : 0),
                  sub: last ? '输出 ' + fmtTok(last.output) : '',
                }),
                React.createElement(Stat, {
                  label: '这一场',
                  value: fmtTok(sum.total),
                  sub: sum.steps + ' 步',
                }),
                React.createElement(Stat, {
                  label: '干活占比',
                  value: fmtPct(workRatio),
                  sub: '其余为历史重发',
                }),
                money !== null
                  ? React.createElement(Stat, {
                      label: '这一场约',
                      value:
                        (price && price.currency && price.currency !== 'CNY'
                          ? price.currency + ' '
                          : '¥') + fmtMoney(money),
                      sub: (price && price.source) || '按价目表',
                    })
                  : React.createElement(Stat, {
                      label: '这一场约',
                      value: '—',
                      sub: '这个模型没价',
                    }),
              ),

              React.createElement(Spark, { steps: mine }),

              React.createElement(
                'div',
                { style: { marginTop: 8, color: MUTED } },
                '缓存重发 ' + fmtTok(sum.cacheRead) + '，占上下文 ' + fmtPct(cacheRatio) + '。',
                '缓存读通常只有正常输入的一成价 —— 所以实付远低于上面的总量。',
              ),

              React.createElement('div', { style: { marginTop: 6 } }, advice),

              React.createElement(
                'div',
                { style: { marginTop: 6, color: MUTED } },
                price
                  ? '按 ' +
                      ((last && last.model) || (data.model && data.model.model) || '当前模型') +
                      ' 官方两档（每百万）：' +
                      (price.peak
                        ? '峰 ¥' +
                          fmtPrice(price.peak.input) +
                          ' / ' +
                          fmtPrice(price.peak.cacheRead) +
                          ' / ' +
                          fmtPrice(price.peak.output)
                        : '') +
                      (price.offpeak
                        ? '　谷 ¥' +
                          fmtPrice(price.offpeak.input) +
                          ' / ' +
                          fmtPrice(price.offpeak.cacheRead) +
                          ' / ' +
                          fmtPrice(price.offpeak.output)
                        : '') +
                      '　· 本步按' +
                      ((last && last.tier === 'offpeak') ? '谷时' : '峰时')
                  : data.modelSource === 'none'
                    ? '日志里没读到模型名（这场可能被压缩过），所以不敢给价。插件页 → 账单 → 手动填。'
                    : '日志里读到的是「' +
                      ((last && last.model) || data.fallbackModel || '未知') +
                      '」，价目表里没有它。插件页 → 账单 → 手动填。',
              ),
              data.modelSource === 'assumed'
                ? React.createElement(
                    'div',
                    { style: { marginTop: 4, color: MUTED } },
                    '日志里没读到模型名，按价目表里唯一那个模型「' + (data.fallbackModel || '') + '」算的。',
                  )
                : null,
              data.tally && (data.tally.peak || data.tally.offpeak)
                ? React.createElement(
                    'div',
                    { style: { marginTop: 4, color: MUTED } },
                    '这一场：峰时 ' +
                      data.tally.peak +
                      ' 步 / 谷时 ' +
                      data.tally.offpeak +
                      ' 步' +
                      (data.tally.unknown ? ' / ' + data.tally.unknown + ' 步没价' : '') +
                      '（按每一步发出那一刻的 UTC 时间判峰谷）',
                  )
                : null,

              data.truncated
                ? React.createElement(
                    'div',
                    { style: { marginTop: 6, color: MUTED } },
                    '这场太长了，只算了最后 900 步。',
                  )
                : null,
            )
          : null,
      )
    }

    /* ---------------- 设置页：看价 + 换价，不用手填 ---------------- */
    function Input(props) {
      return React.createElement('input', {
        type: 'number',
        min: 0,
        step: '0.001',
        value: props.value,
        placeholder: '0',
        onChange: (e) => props.onChange(e.target.value),
        style: {
          width: 96,
          padding: '4px 8px',
          borderRadius: 6,
          border: '1px solid ' + LINE,
          background: FILL,
          color: 'inherit',
          fontSize: FS.small,
          fontVariantNumeric: 'tabular-nums',
        },
      })
    }

    function ConfigPage() {
      const [st, setSt] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      const [zipPath, setZipPath] = useState('')

      const load = () => {
        fetch(API + '/config')
          .then((r) => r.json())
          .then((d) => {
            if (d && d.ok) setSt(d)
            else setMsg('读不到配置')
          })
          .catch((e) => setMsg('读不到配置：' + String((e && e.message) || e)))
      }
      useEffect(() => {
        load()
      }, [])

      const save = (patch) => {
        if (!st) return
        setBusy(true)
        fetch(API + '/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch || st.config),
        })
          .then((r) => r.json())
          .then((d) => {
            setBusy(false)
            if (d && d.ok) {
              setSt({ ...st, config: d.config, pricing: d.pricing })
              setMsg('已保存 ' + new Date().toLocaleTimeString())
            } else setMsg('保存失败：' + ((d && d.error) || '未知'))
          })
          .catch((e) => {
            setBusy(false)
            setMsg('保存失败：' + String((e && e.message) || e))
          })
      }

      const doImport = () => {
        if (busy) return
        setBusy(true)
        setMsg('正在折算…')
        fetch(API + '/import-prices', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: zipPath }),
        })
          .then((r) => r.json())
          .then((d) => {
            setBusy(false)
            if (d && d.ok) {
              const models = Object.keys(d.pricing.models || {}).join('、')
              setMsg('已重新折算：' + models + ' · 这份账单合计 ¥' + d.pricing.totalCost)
              load()
            } else setMsg('失败：' + ((d && d.error) || '未知'))
          })
          .catch((e) => {
            setBusy(false)
            setMsg('失败：' + String((e && e.message) || e))
          })
      }

      if (!st) {
        return React.createElement(
          'div',
          { style: { padding: '8px 0', fontSize: FS.small, color: MUTED } },
          msg || '读取中…',
        )
      }

      const cfg = st.config || {}
      const pricing = st.pricing || { models: {} }
      const models = pricing.models || {}
      const mode = cfg.priceMode || 'auto'

      const radio = (value, label, hint) =>
        React.createElement(
          'div',
          {
            onClick: () => setSt({ ...st, config: { ...cfg, priceMode: value } }),
            style: { cursor: 'pointer', userSelect: 'none', margin: '8px 0', fontSize: FS.small },
          },
          React.createElement('span', {
            style: {
              display: 'inline-block',
              width: 13,
              height: 13,
              borderRadius: '50%',
              border: '1px solid ' + LINE,
              background: mode === value ? 'currentColor' : 'transparent',
              marginRight: 8,
              verticalAlign: '-2px',
              opacity: mode === value ? 0.75 : 1,
            },
          }),
          label,
          hint
            ? React.createElement(
                'span',
                { style: { fontSize: FS.min, color: MUTED, marginLeft: 8 } },
                hint,
              )
            : null,
        )

      const row = (label, hint, node) =>
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12, margin: '10px 0' } },
          React.createElement(
            'div',
            { style: { width: 150, fontSize: FS.small } },
            label,
            hint
              ? React.createElement(
                  'div',
                  { style: { fontSize: FS.min, color: MUTED, marginTop: 2 } },
                  hint,
                )
              : null,
          ),
          node,
        )

      const clickable = (label, onClick, tone) =>
        React.createElement(
          'div',
          {
            onClick: busy ? undefined : onClick,
            style: {
              display: 'inline-block',
              padding: '6px 16px',
              borderRadius: 6,
              border: '1px solid ' + LINE,
              background: FILL,
              cursor: busy ? 'default' : 'pointer',
              fontSize: FS.small,
              opacity: busy ? 0.6 : 1,
            },
          },
          label,
        )

      return React.createElement(
        'div',
        { style: { padding: '8px 0', maxWidth: 680 } },
        React.createElement('div', { style: { fontSize: '1.05em', marginBottom: 4 } }, '账单 · 设置'),
        React.createElement(
          'div',
          { style: { fontSize: FS.min, color: MUTED, marginBottom: 14, lineHeight: 1.8 } },
          '只读宿主会话里的 token 计数，不读消息正文、不联网、不落盘任何对话内容。',
          '单价不用你填——按模型自动查下面这张表。',
        ),

        React.createElement(
          'div',
          { onClick: () => setSt({ ...st, config: { ...cfg, showBar: !cfg.showBar } }), style: { cursor: 'pointer', userSelect: 'none', margin: '10px 0 16px', fontSize: FS.small } },
          React.createElement('span', {
            style: {
              display: 'inline-block',
              width: 14,
              height: 14,
              borderRadius: 3,
              border: '1px solid ' + LINE,
              background: cfg.showBar ? 'currentColor' : 'transparent',
              marginRight: 8,
              verticalAlign: '-2px',
              opacity: cfg.showBar ? 0.75 : 1,
            },
          }),
          '在每条回复下面显示这一行账单',
        ),

        React.createElement('div', { style: { fontSize: FS.small, marginTop: 4 } }, '怎么算钱'),
        radio('auto', '自动', '按当前模型查价目表（推荐）'),
        radio('manual', '手动', '自己定死三个价'),
        radio('off', '不算', '只看 token'),

        mode === 'manual'
          ? React.createElement(
              'div',
              { style: { marginTop: 8 } },
              row('输入价', '每 100 万 token', Input({ value: (cfg.manual || {}).input, onChange: (v) => setSt({ ...st, config: { ...cfg, manual: { ...(cfg.manual || {}), input: v } } }) })),
              row('缓存读价', '每 100 万 token', Input({ value: (cfg.manual || {}).cacheRead, onChange: (v) => setSt({ ...st, config: { ...cfg, manual: { ...(cfg.manual || {}), cacheRead: v } } }) })),
              row('输出价', '每 100 万 token', Input({ value: (cfg.manual || {}).output, onChange: (v) => setSt({ ...st, config: { ...cfg, manual: { ...(cfg.manual || {}), output: v } } }) })),
            )
          : null,

        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 14 } },
          clickable(busy ? '保存中…' : '保存', () => save()),
          React.createElement('span', { style: { fontSize: FS.min, color: MUTED } }, msg),
        ),

        /* ---- 价目表 ---- */
        React.createElement(
          'div',
          { style: { marginTop: 24, paddingTop: 14, borderTop: '1px solid ' + LINE, fontSize: FS.small } },
          '价目表',
        ),
        React.createElement(
          'div',
          { style: { fontSize: FS.min, color: MUTED, margin: '4px 0 8px', lineHeight: 1.8 } },
          '来源：' + (pricing.source || '内置'),
          pricing.derivedAt ? ' · 折算于 ' + pricing.derivedAt : '',
          pricing.totalCost ? ' · 那份账单合计 ¥' + pricing.totalCost : '',
          '。峰＝UTC 周一到周五 01:00-04:00 / 06:00-10:00，其余（含周末）算谷；谷价正好是峰价一半。',
        ),
        Object.keys(models).length
          ? React.createElement(
              'div',
              { style: { fontSize: FS.min, fontVariantNumeric: 'tabular-nums' } },
              Object.keys(models).map((k) =>
                React.createElement(
                  'div',
                  { key: k, style: { padding: '4px 0', borderBottom: '1px solid ' + LINE } },
                  React.createElement('span', { style: { display: 'inline-block', width: 170 } }, k),
                  models[k].peak || models[k].offpeak
                    ? '峰 ¥' +
                      fmtPrice((models[k].peak || {}).input) +
                      ' / ' +
                      fmtPrice((models[k].peak || {}).cacheRead) +
                      ' / ' +
                      fmtPrice((models[k].peak || {}).output) +
                      '　谷 ¥' +
                      fmtPrice((models[k].offpeak || {}).input) +
                      ' / ' +
                      fmtPrice((models[k].offpeak || {}).cacheRead) +
                      ' / ' +
                      fmtPrice((models[k].offpeak || {}).output) +
                      '（每百万 输入/缓存/输出）'
                    : '¥' +
                      fmtPrice(models[k].input) +
                      ' / ' +
                      fmtPrice(models[k].cacheRead) +
                      ' / ' +
                      fmtPrice(models[k].output) +
                      '（每百万）',
                ),
              ),
            )
          : React.createElement('div', { style: { fontSize: FS.min, color: MUTED } }, '表是空的。'),

        /* ---- 换价 ---- */
        React.createElement(
          'div',
          { style: { marginTop: 18, fontSize: FS.small } },
          '单价变了怎么办',
        ),
        React.createElement(
          'div',
          { style: { fontSize: FS.min, color: MUTED, margin: '4px 0 8px', lineHeight: 1.8 } },
          '去 DeepSeek 开放平台 → 用量导出，下一份 usage_data_*.zip，丢进下载夹，然后点下面这个。',
          '它会从账单里重新折算，不用手算。路径留空＝自动找下载夹里最新的那份。',
        ),
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 6, flexWrap: 'wrap' } },
          React.createElement('input', {
            type: 'text',
            value: zipPath,
            placeholder: '（留空＝自动找下载夹最新的 usage_data_*.zip）',
            onChange: (e) => setZipPath(e.target.value),
            style: {
              flex: '1 1 260px',
              minWidth: 200,
              padding: '4px 8px',
              borderRadius: 6,
              border: '1px solid ' + LINE,
              background: FILL,
              color: 'inherit',
              fontSize: FS.min,
            },
          }),
          clickable('从账单重新读', doImport),
        ),
        React.createElement(
          'div',
          { style: { fontSize: FS.min, color: MUTED, marginTop: 10, lineHeight: 1.8 } },
          '配置文件：' + (st.file || '') + '　价目表：' + (st.pricingFile || ''),
        ),
      )
    }

    /* 真正的错误边界：必须是 class，否则抓不到子组件渲染错误（函数组件里的 try/catch 没用） */
    class PageBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null }
      }
      static getDerivedStateFromError(e) {
        return { err: String((e && e.message) || e) }
      }
      componentDidCatch() {
        /* 吃掉，不让它把整个插件页拖白 */
      }
      render() {
        if (this.state && this.state.err) {
          return React.createElement(
            'div',
            { style: { padding: 12, fontSize: FS.small, color: MUTED } },
            '账单页渲染出错：' + this.state.err,
          )
        }
        return this.props.children
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.get('slots')
        if (!slots) return

        try {
          slots.inject('conversation.chat.turnTail', () =>
            slots.register(
              {
                name: 'conversation.chat.turnTail',
                id: 'context-ledger-tail',
                order: 31,
                inject: (sessionId) => ({ sessionId }),
              },
              TurnTail,
            ),
          )
        } catch (e) {
          /* 插槽没起来不能把整个客户端拖死 */
        }

        try {
          slots.inject('plugins.tab', () =>
            slots.register(
              { name: 'plugins.tab', id: 'context-ledger-tab', label: '账单', order: 41 },
              () =>
                React.createElement(
                  PageBoundary,
                  null,
                  React.createElement(ConfigPage, null),
                ),
            ),
          )
        } catch (e) {
          /* 同上 */
        }
      },
    }
  },
})
