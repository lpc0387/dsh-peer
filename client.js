window.__ModuleLoader__.load({
  id: 'dsh-peer-link',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    // Document-relative so a mounted deployment keeps working without a leading slash.
    const STATE_URL = 'peer/api/state'
    const ACTION_URL = 'peer/api/action'

    const COLOR = {
      online: '#34d399',
      degraded: '#fbbf24',
      offline: '#f87171',
      unconfigured: '#94a3b8',
      unknown: '#64748b',
      partial: '#fbbf24',
    }

    const LABEL = {
      online: '全部在线',
      partial: '部分在线',
      offline: '全部离线',
      unconfigured: '未配置',
      degraded: '延迟偏高',
      unknown: '等待探测',
    }

    const STATE_LABEL = {
      todo: '待办',
      doing: '进行中',
      review: '待确认',
      done: '完成',
      blocked: '阻塞',
    }

    const STYLE = `
      @keyframes dsh-peer-breathe {
        0%, 100% { transform: scale(0.94); }
        50% { transform: scale(1.06); }
      }
      @keyframes dsh-peer-halo {
        0%, 100% { transform: scale(0.92); opacity: 0.10; }
        50% { transform: scale(1.22); opacity: 0.26; }
      }
      @keyframes dsh-peer-ping {
        0% { transform: scale(0.7); opacity: 0.55; }
        100% { transform: scale(1.9); opacity: 0; }
      }
      @keyframes dsh-peer-blink {
        0%, 100% { opacity: 0.28; }
        50% { opacity: 1; }
      }
      .dsh-peer-core, .dsh-peer-halo, .dsh-peer-sat { transform-box: fill-box; transform-origin: center; }
      .dsh-peer-core { animation: dsh-peer-breathe 4.2s ease-in-out infinite; }
      .dsh-peer-halo { animation: dsh-peer-halo 4.2s ease-in-out infinite; }
      .dsh-peer-ping { transform-box: fill-box; transform-origin: center; animation: dsh-peer-ping 2.4s ease-out infinite; }
      .dsh-peer-blink { animation: dsh-peer-blink 1.6s ease-in-out infinite; }
      .dsh-peer-wrap:hover .dsh-peer-core { animation-duration: 1.6s; }
      @media (prefers-reduced-motion: reduce) {
        .dsh-peer-core, .dsh-peer-halo, .dsh-peer-ping, .dsh-peer-blink { animation: none; }
      }
    `

    function chipStyle(color, text) {
      return {
        display: 'inline-flex', alignItems: 'center', gap: 5, height: 20, padding: '0 8px',
        borderRadius: 10, fontSize: 11, lineHeight: '20px', whiteSpace: 'nowrap',
        color, background: 'color-mix(in srgb, ' + color + ' 16%, transparent)',
        border: '1px solid color-mix(in srgb, ' + color + ' 32%, transparent)',
      }
    }

    /** Browser-side probe: the Host route answers the full aggregate snapshot. */
    function useLink() {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        try {
          const response = await fetch(STATE_URL, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setState(await response.json())
          setError(null)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }, [])

      const act = useCallback(async (payload) => {
        setBusy(true)
        try {
          const response = await fetch(ACTION_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => null)
          if (body?.ok) setState(body)
          else if (body?.error) setError(body.error.message)
          return body
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
          return null
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(() => {
        let alive = true
        const tick = () => { if (alive) void load() }
        tick()
        const timer = setInterval(tick, 6000)
        return () => { alive = false; clearInterval(timer) }
      }, [load])

      return { state, error, busy, load, act }
    }

    /** One satellite per peer device, spread evenly around the core. */
    function satellites(peers) {
      const count = peers.length
      return peers.map((peer, index) => {
        const angle = (-90 + (360 / Math.max(count, 1)) * index) * (Math.PI / 180)
        const radius = 44
        return { peer, x: 66 + Math.cos(angle) * radius, y: 66 + Math.sin(angle) * radius }
      })
    }

    function PeerRow(props) {
      const { peer } = props
      const color = COLOR[peer.status] ?? COLOR.unknown
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0',
          borderBottom: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.16))',
        },
      },
        h('span', {
          style: {
            width: 8, height: 8, borderRadius: '50%', flex: '0 0 auto',
            background: color, boxShadow: `0 0 6px ${color}`,
          },
        }),
        h('span', { style: { flex: '1 1 auto', minWidth: 0 } },
          h('span', {
            style: { display: 'block', fontSize: 12.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title: `${peer.name} · ${peer.host || '未填地址'}`,
          }, peer.name),
          h('span', { style: { display: 'block', fontSize: 11, opacity: 0.62, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            peer.host || '未填地址',
            peer.latencyMs !== null ? ` · ${peer.latencyMs}ms` : '',
            peer.version ? ` · ${peer.version}` : '',
            peer.openTasks > 0 ? ` · 待办 ${peer.openTasks}` : '',
            peer.lastError ? ` · ${peer.lastError}` : ''),
          (peer.linkPeers ?? []).length > 0
            ? h('span', {
              style: {
                display: 'block', fontSize: 10.5, opacity: 0.55,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              },
            }, `↳ 它还连着：${(peer.linkPeers ?? []).map((item) => item.name ?? item.id).join('、')}`)
            : null,
        ),
      )
    }

    function Panel(props) {
      const { state, busy, onProbe, onClose, onConnect } = props
      const [host, setHost] = useState('')
      const [user, setUser] = useState('root')
      const [log, setLog] = useState(null)
      const [connecting, setConnecting] = useState(false)
      const submit = useCallback(async (event) => {
        event?.preventDefault?.()
        const target = host.trim()
        if (!target) return
        setConnecting(true)
        setLog(null)
        try {
          const body = await onConnect({ host: target, user: user.trim() || 'root' })
          setLog(body)
        } finally {
          setConnecting(false)
        }
      }, [host, user, onConnect])
      const peers = state?.peers ?? []
      const routes = state?.routes ?? []
      const recent = state?.tasks?.recent ?? []
      const overall = state?.overall ?? 'unknown'
      return h('div', {
        style: {
          position: 'absolute', right: 0, bottom: 140, width: 344, maxHeight: '62vh',
          display: 'flex', flexDirection: 'column',
          background: 'var(--dsw-surface-raised, #1c1f24)',
          color: 'var(--dsw-text-primary, #e6e8eb)',
          border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))',
          borderRadius: 14, overflow: 'hidden',
          boxShadow: '0 18px 48px rgba(0,0,0,0.42)',
          pointerEvents: 'auto',
        },
      },
        h('div', {
          style: { display: 'flex', alignItems: 'center', gap: 8, padding: '11px 13px', borderBottom: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.16))' },
        },
          h('span', { style: { fontSize: 13, fontWeight: 700 } }, '多设备 DSH 联系'),
          h('span', { style: chipStyle(COLOR[overall] ?? COLOR.unknown) }, LABEL[overall] ?? overall),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', {
            type: 'button',
            onClick: onProbe,
            disabled: busy,
            title: '重新探测所有设备',
            style: {
              border: 0, borderRadius: 7, padding: '3px 8px', fontSize: 11, cursor: busy ? 'progress' : 'pointer',
              color: 'inherit', background: 'rgba(128,128,128,0.18)', opacity: busy ? 0.6 : 1,
            },
          }, busy ? '探测中' : '探测'),
          h('button', {
            type: 'button', onClick: onClose, title: '关闭',
            style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 15, opacity: 0.6, padding: '0 2px' },
          }, '×'),
        ),
        h('form', {
          onSubmit: submit,
          style: {
            display: 'flex', gap: 6, padding: '9px 13px',
            borderBottom: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.16))',
          },
        },
          h('input', {
            value: host,
            onChange: (event) => setHost(event.target.value),
            placeholder: '设备 IP，如 hub.example.com',
            spellCheck: false,
            'aria-label': '要接入的设备 IP',
            style: {
              flex: '1 1 auto', minWidth: 0, height: 26, padding: '0 8px', fontSize: 12,
              color: 'inherit', background: 'rgba(128,128,128,0.12)',
              border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))',
              borderRadius: 7, outline: 'none',
            },
          }),
          h('input', {
            value: user,
            onChange: (event) => setUser(event.target.value),
            placeholder: '用户',
            spellCheck: false,
            'aria-label': 'SSH 用户',
            style: {
              width: 58, height: 26, padding: '0 6px', fontSize: 12,
              color: 'inherit', background: 'rgba(128,128,128,0.12)',
              border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))',
              borderRadius: 7, outline: 'none',
            },
          }),
          h('button', {
            type: 'submit',
            disabled: connecting || host.trim().length === 0,
            style: {
              height: 26, padding: '0 10px', fontSize: 12, border: 0, borderRadius: 7,
              fontWeight: 600, color: '#06231c',
              cursor: connecting || host.trim().length === 0 ? 'default' : 'pointer',
              background: connecting ? '#4b6b62' : '#34d399',
              opacity: connecting || host.trim().length === 0 ? 0.7 : 1,
            },
          }, connecting ? '接入中' : '接入'),
        ),
        log && h('div', { style: { padding: '8px 13px 0', fontSize: 11, lineHeight: 1.65 } },
          h('div', { style: { fontWeight: 700, marginBottom: 3, color: log.ok ? COLOR.online : COLOR.offline } },
            log.ok ? `已接入 ${log.name ?? host}` : '接入失败'),
          log.ok
            ? (log.steps ?? []).map((step, index) => h('div', {
              key: `${index}-${step.step}`,
              style: { opacity: step.ok ? 0.86 : 1, color: step.ok ? undefined : COLOR.offline },
            }, `${step.ok ? '✓' : '!'} ${step.step}：${step.detail}`))
            : h('div', { style: { color: COLOR.offline } }, log.error?.message ?? '未知错误'),
        ),
        h('div', { style: { overflowY: 'auto', padding: '4px 13px 12px' } },
          peers.length === 0
            ? h('div', { style: { fontSize: 12, opacity: 0.7, padding: '10px 0' } },
              '还没有配置对端设备。在 profile 的 cordis.patch.yml 里给 dsh-peer 填 peers 列表。')
            : peers.map((peer) => h(PeerRow, { key: peer.id, peer })),
          state?.self
            ? h('div', { style: { fontSize: 11, opacity: 0.6, paddingTop: 8 } },
              `本机：${state.self.name}（${(state.self.tags ?? []).slice(0, 4).join(' / ')}）`)
            : null,

          routes.length > 0 && h('div', { style: { marginTop: 12 } },
            h('div', { style: { fontSize: 11, fontWeight: 700, opacity: 0.75, marginBottom: 5 } }, '任务归属规则'),
            routes.slice(0, 6).map((route) => h('div', {
              key: route.owner + route.why,
              style: { display: 'flex', gap: 6, fontSize: 11.5, padding: '2px 0', opacity: 0.85 },
            },
              h('span', { style: { flex: '0 0 auto', fontWeight: 600 } }, route.ownerName),
              h('span', { style: { opacity: 0.7, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                (route.keywords ?? []).slice(0, 5).join(' / ')),
            )),
          ),

          recent.length > 0 && h('div', { style: { marginTop: 12 } },
            h('div', { style: { fontSize: 11, fontWeight: 700, opacity: 0.75, marginBottom: 5 } }, '任务台账'),
            recent.slice(0, 6).map((task) => h('div', {
              key: task.id,
              style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, padding: '2px 0' },
            },
              h('span', {
                style: {
                  flex: '0 0 auto', width: 6, height: 6, borderRadius: '50%',
                  background: task.status === 'done' ? COLOR.online : task.status === 'blocked' ? COLOR.offline : COLOR.degraded,
                },
              }),
              h('span', {
                style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: task.title,
              }, task.title),
              h('span', { style: { flex: '0 0 auto', opacity: 0.6 } }, STATE_LABEL[task.status] ?? task.status),
            )),
          ),
        ),
      )
    }

    /** Unread answers waiting for an upstream dialler; zero hides the badge. */
    function Badge(props) {
      const count = Math.max(0, Math.min(99, Number(props?.count) || 0))
      if (count === 0) return null
      return h('g', null,
        h('circle', {
          cx: 104, cy: 28, r: 11, fill: '#f87171',
          stroke: 'var(--dsw-surface-raised, #1c1f24)', strokeWidth: 2,
        }),
        h('text', {
          x: 104, y: 28, textAnchor: 'middle', dominantBaseline: 'central',
          fontSize: 11, fontWeight: 700, fill: '#ffffff',
        }, String(count)),
      )
    }

    function Orb() {
      const { state, error, busy, load, act } = useLink()
      const [open, setOpen] = useState(false)
      const rootRef = useRef(null)

      const onConnect = useCallback(async (payload) => {
        const body = await act({ action: 'connect', ...payload })
        if (body?.ok) void load()
        return body
      }, [act, load])

      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const peers = state?.peers ?? []
      const overall = error ? 'offline' : (state?.overall ?? 'unknown')
      const coreColor = COLOR[overall] ?? COLOR.unknown
      const dots = useMemo(() => satellites(peers), [peers])
      const onlineCount = peers.filter((peer) => peer.status === 'online' || peer.status === 'degraded').length

      return h('div', {
        ref: rootRef,
        className: 'dsh-peer-wrap',
        style: { position: 'fixed', right: 20, bottom: 18, width: 132, height: 132, zIndex: 40, pointerEvents: 'none' },
      },
        h('style', null, STYLE),
        open && h(Panel, { state, busy, onProbe: () => void act({ action: 'probe' }), onClose: () => setOpen(false), onConnect }),
        h('button', {
          type: 'button',
          onClick: () => setOpen((value) => !value),
          title: `${LABEL[overall] ?? overall} · ${onlineCount}/${peers.length} 台在线${(state?.mailbox?.outbox ?? 0) > 0 ? ` · ${state.mailbox.outbox} 条对端消息` : ''}`,
          'aria-label': `多设备 DSH 联系：${LABEL[overall] ?? overall}`,
          'aria-expanded': open,
          style: {
            position: 'absolute', inset: 0, padding: 0, border: 0, background: 'transparent',
            cursor: 'pointer', pointerEvents: 'auto', borderRadius: '50%',
          },
        },
          h('svg', { viewBox: '0 0 132 132', width: 132, height: 132, role: 'presentation', style: { display: 'block', overflow: 'visible' } },
            h('defs', null,
              h('radialGradient', { id: 'dsh-peer-core-grad', cx: '36%', cy: '30%', r: '76%' },
                h('stop', { offset: '0%', stopColor: '#ffffff', stopOpacity: 0.92 }),
                h('stop', { offset: '42%', stopColor: coreColor, stopOpacity: 0.95 }),
                h('stop', { offset: '100%', stopColor: coreColor, stopOpacity: 0.55 }),
              ),
            ),
            // satellites first, so the core sits on top of the connectors
            dots.map(({ peer, x, y }) => {
              const color = COLOR[peer.status] ?? COLOR.unknown
              const alive = peer.status === 'online' || peer.status === 'degraded'
              return h('g', { key: peer.id },
                h('line', {
                  x1: 66, y1: 66, x2: x, y2: y,
                  stroke: color, strokeWidth: 1, strokeDasharray: '2 3',
                  opacity: alive ? 0.5 : 0.22,
                }),
                alive && h('circle', { className: 'dsh-peer-ping', cx: x, cy: y, r: 6, fill: 'none', stroke: color, strokeWidth: 1.2 }),
                h('circle', {
                  className: 'dsh-peer-sat', cx: x, cy: y, r: 6,
                  fill: color, opacity: alive ? 1 : 0.45,
                  style: alive ? { filter: `drop-shadow(0 0 5px ${color})` } : undefined,
                }),
              )
            }),
            h('circle', { className: 'dsh-peer-halo', cx: 66, cy: 66, r: 30, fill: coreColor }),
            h('circle', { className: 'dsh-peer-core', cx: 66, cy: 66, r: 26, fill: 'url(#dsh-peer-core-grad)' }),
            h('ellipse', { cx: 58, cy: 56, rx: 9, ry: 6, fill: '#ffffff', opacity: 0.35, transform: 'rotate(-18 58 56)' }),
            error && h('circle', { className: 'dsh-peer-blink', cx: 66, cy: 66, r: 32, fill: 'none', stroke: COLOR.offline, strokeWidth: 1.5, opacity: 0.5 }),
            h(Badge, { count: state?.mailbox?.outbox ?? 0 }),
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      // Exposed for the offline UI test only; the module loader ignores extra keys.
      __test: { Orb, Panel, Badge },
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-peer-orb',
          order: 70,
        }, Orb))
      },
    }
  },
})
