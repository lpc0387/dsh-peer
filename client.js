window.__ModuleLoader__.load({
  id: 'dsh-peer-link',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const STATE_URL = 'peer/api/state'
    const ACTION_URL = 'peer/api/action'
    const READ_KEY = 'dsh-peer.room.readSeq'

    
/** An address is not a badge: a screenshot of this panel must not publish one. */
function maskHost(host) {
  const value = String(host ?? '')
  if (!value) return '未填地址'
  if (value === '127.0.0.1' || value === 'localhost') return value
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return '***.***.***.**'
  const parts = value.split('.')
  if (parts.length > 1) return `${parts[0].slice(0, 2)}***.${parts[parts.length - 1]}`
  return value.length > 3 ? `${value.slice(0, 2)}***` : '***'
}

/** Where the link goes, in words: a gateway seat has no dialled address of its own. */
function linkLabel(peer) {
  if (peer.via === 'gateway' || peer.host === 'via hub') {
    const rtt = Number.isFinite(peer.rttMs) ? ` · ${peer.rttMs}ms` : ''
    return `经网关${rtt}`
  }
  if (peer.host === '被动接入（心跳）') return peer.host
  const latency = peer.latencyMs !== null && peer.latencyMs !== undefined ? ` · ${peer.latencyMs}ms` : ''
  return `${maskHost(peer.host)}${latency}`
}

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
      offline: '对端全部离线',
      unconfigured: '仅本机',
      degraded: '延迟偏高',
      unknown: '等待探测',
    }
    const TASK_LABEL = { todo: '待办', doing: '进行中', review: '待确认', done: '完成', blocked: '阻塞' }
    const KIND_LABEL = { chat: '', delegate: '委派', task: '任务', reply: '回复' }

    const STYLE = `
      @keyframes dsh-peer-breathe { 0%,100% { transform: scale(.94) } 50% { transform: scale(1.06) } }
      @keyframes dsh-peer-halo { 0%,100% { transform: scale(.92); opacity:.10 } 50% { transform: scale(1.22); opacity:.26 } }
      @keyframes dsh-peer-ping { 0% { transform: scale(.7); opacity:.55 } 100% { transform: scale(1.9); opacity:0 } }
      @keyframes dsh-peer-blink { 0%,100% { opacity:.28 } 50% { opacity:1 } }
      .dsh-peer-core,.dsh-peer-halo,.dsh-peer-sat { transform-box: fill-box; transform-origin: center }
      .dsh-peer-core { animation: dsh-peer-breathe 4.2s ease-in-out infinite }
      .dsh-peer-halo { animation: dsh-peer-halo 4.2s ease-in-out infinite }
      .dsh-peer-ping { transform-box: fill-box; transform-origin: center; animation: dsh-peer-ping 2.4s ease-out infinite }
      .dsh-peer-blink { animation: dsh-peer-blink 1.6s ease-in-out infinite }
      @media (prefers-reduced-motion: reduce) { .dsh-peer-core,.dsh-peer-halo,.dsh-peer-ping,.dsh-peer-blink { animation: none } }
      .dsh-peer-room { scrollbar-width: thin }
    `

    function chip(color) {
      return {
        display: 'inline-flex', alignItems: 'center', gap: 5, height: 20, padding: '0 8px',
        borderRadius: 10, fontSize: 11, lineHeight: '20px', whiteSpace: 'nowrap',
        color, background: 'color-mix(in srgb, ' + color + ' 16%, transparent)',
        border: '1px solid color-mix(in srgb, ' + color + ' 32%, transparent)',
      }
    }

    /**
     * Devices = configured SSH peers + room seats that are not configured as peers.
     * A seat can speak in the room through the hub even when this device has no direct
     * SSH link to it, so it still belongs in the roster and the @ picker.
     */
    function deviceList(state) {
      const peers = state?.peers ?? []
      const seats = state?.room?.seats ?? []
      // A dialled device and a room seat are often the same machine; dedupe by id AND
      // by display name, otherwise the roster shows it twice.
      const known = new Set()
      for (const peer of peers) {
        known.add(peer.id)
        known.add(peer.name)
      }
      const extra = seats
        .filter((seat) => seat?.seat && !known.has(seat.seat) && !known.has(seat.name) && seat.seat !== state?.room?.seat)
        .map((seat) => ({
          id: seat.seat,
          name: seat.name ?? seat.seat,
          host: 'via hub',
          status: seat.online === false ? 'offline' : 'online',
          latencyMs: null,
          openTasks: 0,
          viaHub: true,
        }))
      return [...peers, ...extra]
    }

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
          // An action answers with its own result ({ok, seq, status, grant}), not with a
          // snapshot. Adopting it as state wiped peers/routes and made the panel look
          // disconnected for a moment, so only a real snapshot is adopted.
          if (body?.ok) {
            if (Array.isArray(body.peers) && body.room !== undefined) setState(body)
            else await load()
          } else if (body?.error) {
            setError(body.error.message)
          } else {
            setError(`HTTP ${response.status}`)
          }
          return body
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
          return null
        } finally {
          setBusy(false)
        }
      }, [load])

      useEffect(() => {
        let alive = true
        const tick = () => { if (alive) void load() }
        tick()
        const timer = setInterval(tick, 5000)
        return () => { alive = false; clearInterval(timer) }
      }, [load])

      return { state, error, busy, load, act }
    }

    function Badge(props) {
      const count = Math.max(0, Math.min(99, Number(props?.count) || 0))
      if (count === 0) return null
      return h('g', null,
        h('circle', { cx: 104, cy: 28, r: 11, fill: '#f87171', stroke: 'var(--dsw-surface-raised, #1c1f24)', strokeWidth: 2 }),
        h('text', { x: 104, y: 28, textAnchor: 'middle', dominantBaseline: 'central', fontSize: 11, fontWeight: 700, fill: '#fff' }, String(count)),
      )
    }

    /** Room rows carry UTC ISO timestamps; show the reader's own clock. */
    function clock(at) {
      if (!at) return ''
      const date = new Date(at)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (value) => String(value).padStart(2, '0')
      const today = new Date()
      const sameDay = date.getFullYear() === today.getFullYear()
        && date.getMonth() === today.getMonth()
        && date.getDate() === today.getDate()
      const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
      return sameDay ? time : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}`
    }

    /** One timeline entry. Mine on the right, others on the left, tag on the corner. */
    function Bubble(props) {
      const { row, mine, human, spread } = props
      const from = row.from ?? {}
      const name = from.kind === 'human' ? `你 · ${from.human ?? human}` : (from.seat ?? '设备')
      const tag = KIND_LABEL[row.kind_of_message] ?? ''
      const time = clock(row.at)
      return h('div', { style: { display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start', marginBottom: 10 } },
        h('div', {
          style: {
            maxWidth: '84%', padding: '8px 11px', borderRadius: 12,
            background: mine ? 'color-mix(in srgb, #34d399 20%, transparent)' : 'rgba(128,128,128,0.12)',
            border: '1px solid color-mix(in srgb, #34d399 30%, transparent)',
          },
        },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', marginBottom: 3 } },
            h('span', { style: { fontSize: 11, fontWeight: 600, color: mine ? '#34d399' : 'inherit', opacity: mine ? 1 : 0.9 } }, name),
            h('span', { style: { flex: '1 1 auto' } }),
            tag && h('span', { style: { fontSize: 9.5, opacity: 0.7, border: '1px solid currentColor', borderRadius: 5, padding: '0 4px' } }, tag),
            h('span', { style: { fontSize: 9.5, opacity: 0.55, whiteSpace: 'nowrap' } }, `#${row.seq}${time ? ` · ${time}` : ''}`),
            spread && h('span', { style: { fontSize: 9.5, opacity: 0.5, whiteSpace: 'nowrap' } }, `· ${spread}`),
          ),
          h('div', { style: { fontSize: 12.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, row.text ?? ''),
        ),
      )
    }

    /** A follow-up delivery of the same message to the next seat (ordered dispatch). */
    function DispatchNote(props) {
      const { row } = props
      const target = (row.to ?? []).join(', ')
      return h('div', {
        style: { display: 'flex', justifyContent: 'flex-end', margin: '-4px 0 8px', fontSize: 10.5, opacity: 0.55 },
      }, `↳ 第 ${row.part}/${row.parts} 台：${target}`)
    }

    function PendingCard(props) {
      const { row, busy, deciding, failure, onDecide } = props
      const approval = row.approval ?? {}
      const disabled = busy || Boolean(deciding)
      const button = (label, decision, color, text) => h('button', {
        type: 'button', disabled, onClick: () => onDecide(row.seq, decision),
        style: { padding: '4px 10px', borderRadius: 7, border: 0, cursor: disabled ? 'default' : 'pointer', fontSize: 11.5, background: color, color: text, opacity: disabled ? 0.6 : 1 },
      }, label)
      return h('div', {
        style: {
          padding: '9px 11px', marginBottom: 8, borderRadius: 10,
          background: 'rgba(251,191,36,0.10)', border: '1px solid rgba(251,191,36,0.36)',
        },
      },
        h('div', { style: { fontSize: 12, fontWeight: 700, color: '#fbbf24', marginBottom: 3 } },
          `◆ 待你批准：${approval.grantee ?? '?'} → ${approval.target ?? '?'}（#${row.seq}）`),
        h('div', { style: { fontSize: 11.5, opacity: 0.9, marginBottom: 6 } }, `理由：${approval.reason ?? '（未说明）'}`),
        h('div', { style: { display: 'flex', gap: 6 } },
          button('批准一次', 'allow-once', '#7c8a3f', '#f2f6e6'),
          button('批准本线程 3 次', 'allow-thread', '#4a5a34', '#e6efd8'),
          button('拒绝', 'deny', '#5a3232', '#f6dede'),
        ),
        deciding && h('div', { style: { fontSize: 10.5, marginTop: 4, color: '#fbbf24' } }, '已提交，等待房间确认…'),
        failure && h('div', { style: { fontSize: 10.5, marginTop: 4, color: '#f87171' } }, `提交失败：${failure}`),
      )
    }

    function RoomBody(props) {
      const { state, busy, act, error } = props
      const room = state?.room
      const peers = deviceList(state)
      const messages = room?.messages ?? []
      const pending = room?.pending ?? []
      const onlineCount = peers.filter((peer) => peer.status === 'online' || peer.status === 'degraded').length
      // A broadcast never wakes the sender's own seat, so the honest cost is one less.
      const wakeCount = Math.max(0, onlineCount - 1)

      const [draft, setDraft] = useState('')
      const [target, setTarget] = useState('@all')
      const [readSeq, setReadSeq] = useState(() => Number(globalThis.localStorage?.getItem(READ_KEY) ?? 0))
      // Mention picker: typing `@` opens the candidate list so a device is never
      // addressed by mistyping its name.
      const [mention, setMention] = useState(null)
      const [mentionIndex, setMentionIndex] = useState(0)

      const mentionCandidates = useMemo(() => {
        if (!mention) return []
        const query = mention.query.toLowerCase()
        const options = peers.map((peer) => ({
          id: peer.id,
          token: peer.self ? (peer.name ?? peer.id) : (peer.name ?? peer.id),
          label: peer.self ? `${peer.name}（本机）` : (peer.name ?? peer.id),
        }))
        options.push({ id: '@all', token: 'all', label: `@all（唤醒 ${wakeCount} 台 · 约 ${wakeCount} 回合）` })
        return options.filter((option) => !query
          || option.token.toLowerCase().includes(query)
          || option.id.toLowerCase().includes(query)).slice(0, 6)
      }, [mention, peers, wakeCount])

      const onDraftChange = useCallback((event) => {
        const value = event.target.value
        setDraft(value)
        const caret = event.target.selectionStart ?? value.length
        const match = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret))
        if (match) {
          setMention({ start: caret - match[2].length - 1, query: match[2] })
          setMentionIndex(0)
        } else {
          setMention(null)
        }
      }, [])

      const pickMention = useCallback((option) => {
        if (!option || !mention) return
        const before = draft.slice(0, mention.start)
        const after = draft.slice(mention.start + 1 + mention.query.length)
        setDraft(`${before}@${option.token} ${after}`)
        setTarget(option.id)
        setMention(null)
      }, [draft, mention])

      // Approvals are room rows too: they belong at their seq position in the flow,
      // not pinned above it, so the whole transcript scrolls as one thing.
      const timeline = useMemo(() => {
        const rows = [
          ...messages.filter((row) => row.kind_of_message !== 'grant' && row.kind_of_message !== 'approval'),
          ...pending,
        ]
        return rows.sort((left, right) => Number(left.seq) - Number(right.seq))
      }, [messages, pending])

      const scrollRef = useRef(null)
      const pinned = useRef(true)

      // Opening the panel lands on the newest message.
      useEffect(() => {
        const element = scrollRef.current
        if (element) element.scrollTop = element.scrollHeight
      }, [])

      // Stay at the bottom while new rows arrive, unless the person scrolled up to read.
      useEffect(() => {
        const element = scrollRef.current
        if (element && pinned.current) element.scrollTop = element.scrollHeight
      }, [timeline.length])

      const onScroll = () => {
        const element = scrollRef.current
        if (!element) return
        pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80
      }

      useEffect(() => {
        if (messages.length === 0) return
        const max = Number(messages[messages.length - 1].seq) || 0
        if (max > readSeq) {
          setReadSeq(max)
          try { globalThis.localStorage?.setItem(READ_KEY, String(max)) } catch { /* private mode */ }
        }
      }, [messages.length])

      const send = useCallback(async () => {
        const text = draft.trim()
        if (!text) return
        setDraft('')
        await act({ action: 'room-say', to: target === '@all' ? ['@all'] : [target], text })
      }, [draft, target, act])

      // A decision is asynchronous on a spoke (it is forwarded to the hub), so the card
      // says what happened instead of looking like a dead button.
      const [deciding, setDeciding] = useState({})
      const [decideFailure, setDecideFailure] = useState({})

      const decide = useCallback(async (seq, decision) => {
        setDeciding((prev) => ({ ...prev, [seq]: decision }))
        setDecideFailure((prev) => ({ ...prev, [seq]: null }))
        const body = await act({ action: 'room-decide', seq, decision })
        if (!body?.ok) {
          setDeciding((prev) => { const next = { ...prev }; delete next[seq]; return next })
          setDecideFailure((prev) => ({ ...prev, [seq]: body?.error?.message ?? '未知错误' }))
          return
        }
        // Keep the "submitted" hint until the row itself changes; the poll clears it.
        setTimeout(() => {
          setDeciding((prev) => { const next = { ...prev }; delete next[seq]; return next })
        }, 6000)
      }, [act])

      const targetOptions = useMemo(() => {
        const options = []
        for (const peer of peers) {
          const offline = peer.status === 'offline' || peer.status === 'unconfigured'
          options.push({ value: peer.id, text: `${peer.self ? `${peer.name}（本机）` : (peer.name ?? peer.id)}${offline ? '（离线）' : ''}` })
        }
        // Keep the option short: the full cost hint lives on its own line below, so it
        // cannot squeeze the input box out of the row.
        options.push({ value: '@all', text: wakeCount > 0 ? `@all（${wakeCount} 台）` : '@all（无在线）' })
        return options
      }, [peers, wakeCount])

      return h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } },
        h('div', {
          className: 'dsh-peer-room',
          ref: scrollRef,
          onScroll,
          style: { flex: '1 1 auto', overflowY: 'auto', padding: '8px 12px 4px', minHeight: 120 },
        },
          !room && h('div', { style: { paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { fontSize: 11, opacity: 0.55 } }, '正在同步房间…'),
            [0, 1, 2].map((index) => h('div', {
              key: `skeleton-${index}`,
              style: { height: 34, borderRadius: 10, background: 'rgba(128,128,128,0.10)', width: `${86 - index * 12}%` },
            }))),
          room && room.hub === false && !room.hubPeer && h('div', { style: { fontSize: 12, opacity: 0.8, paddingTop: 10 } }, '未配置 room.hubPeer，无法连接房间'),
          timeline.length === 0 && room
            ? h('div', { style: { fontSize: 12, opacity: 0.65, paddingTop: 10 } }, room.hub ? '房间还没有消息。说一句试试，或 @某台设备。' : '还没有收到房间消息。')
            : null,
          timeline.map((row) => {
            if (row.kind_of_message === 'approval') {
              return h(PendingCard, {
                key: `p-${row.seq}`,
                row,
                busy,
                deciding: deciding[row.seq],
                failure: decideFailure[row.seq],
                onDecide: decide,
              })
            }
            // Ordered delivery writes one row per seat so the hub can gate them; the
            // transcript shows the message once and a small note for the later seats.
            if (Number(row.part) > 1) return h(DispatchNote, { key: `d-${row.seq}`, row })
            return h(Bubble, {
              key: row.seq,
              row,
              mine: row.from?.seat === room?.seat,
              human: room?.human,
              spread: row.broadcast
                ? `广播 ${(row.to ?? []).length} 台`
                : (Number(row.parts) > 1 ? `顺序发 ${row.parts} 台` : null),
            })
          }),
          error && h('div', { style: { fontSize: 11, color: '#f87171', paddingTop: 6 } }, `状态读取失败：${error}`),
        ),
        h('div', {
          style: {
            position: 'relative',
            borderTop: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.16))',
            padding: '8px 12px 10px', display: 'flex', flexDirection: 'column', gap: 6,
          },
        },
          mention && mentionCandidates.length > 0 && h('div', {
            role: 'listbox', 'aria-label': '选择设备',
            style: {
              position: 'absolute', left: 12, right: 12, bottom: '100%', marginBottom: 6,
              background: 'var(--dsw-surface-raised, #1c1f24)',
              border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.28))',
              borderRadius: 10, overflow: 'hidden', zIndex: 5,
              boxShadow: '0 8px 22px rgba(0,0,0,0.38)',
            },
          }, mentionCandidates.map((option, index) => h('div', {
            key: option.id,
            role: 'option',
            'aria-selected': index === mentionIndex,
            onMouseDown: (event) => { event.preventDefault(); pickMention(option) },
            style: {
              padding: '6px 10px', fontSize: 12, cursor: 'pointer',
              background: index === mentionIndex ? 'rgba(52,211,153,0.16)' : 'transparent',
            },
          }, option.label))),
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('select', {
              value: target, onChange: (event) => setTarget(event.target.value),
              'aria-label': '消息目标设备',
              title: targetOptions.find((option) => option.value === target)?.text ?? '',
              style: {
                height: 26, fontSize: 11.5, borderRadius: 7, padding: '0 4px',
                flex: '0 1 auto', minWidth: 78, maxWidth: 132,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                // Native popups ignore the page theme: pin both colors so the list is
                // never light-on-light or dark-on-dark.
                color: 'var(--dsw-text-primary, #e6e8eb)',
                background: 'var(--dsw-surface-raised, #1c1f24)',
                colorScheme: 'dark',
                border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))',
              },
            }, targetOptions.map((option) => h('option', {
              key: option.value,
              value: option.value,
              style: { color: 'var(--dsw-text-primary, #e6e8eb)', background: 'var(--dsw-surface-raised, #1c1f24)' },
            }, option.text))),
            h('input', {
              value: draft, onChange: onDraftChange,
              onKeyDown: (event) => {
                if (mention && mentionCandidates.length > 0) {
                  if (event.key === 'ArrowDown') { event.preventDefault(); setMentionIndex((index) => (index + 1) % mentionCandidates.length); return }
                  if (event.key === 'ArrowUp') { event.preventDefault(); setMentionIndex((index) => (index - 1 + mentionCandidates.length) % mentionCandidates.length); return }
                  if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); pickMention(mentionCandidates[mentionIndex]); return }
                  if (event.key === 'Escape') { event.preventDefault(); setMention(null); return }
                }
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
              },
              placeholder: '说点什么…（@ 选设备）', 'aria-label': '房间消息',
              style: {
                flex: '1 1 auto', minWidth: 40, height: 26, padding: '0 9px', fontSize: 12, color: 'inherit',
                background: 'rgba(128,128,128,0.12)',
                border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))', borderRadius: 7, outline: 'none',
              },
            }),
            h('button', {
              type: 'button', onClick: () => void send(), disabled: busy || !draft.trim(),
              style: {
                height: 26, padding: '0 12px', fontSize: 12, border: 0, borderRadius: 7, fontWeight: 600,
                cursor: busy || !draft.trim() ? 'default' : 'pointer', color: '#06231c',
                background: busy || !draft.trim() ? '#4b6b62' : '#34d399',
              },
            }, busy ? '…' : '发送'),
          ),
          h('div', { style: { fontSize: 9.5, opacity: 0.5 } },
            target === '@all'
              ? `@all 是广播：一次投递到全部 ${peers.length} 台（含本机），各台同时被唤醒 · 身份由通道决定`
              : 'Enter 发送 · Shift+Enter 换行 · 多台按 @ 顺序逐台投递 · 身份由通道决定'),
        ),
      )
    }

    function DetailsBody(props) {
      const { state, busy, act } = props
      const [host, setHost] = useState('')
      const [user, setUser] = useState('root')
      const [log, setLog] = useState(null)
      const [seatTab, setSeatTab] = useState('phone')
      const [invite, setInvite] = useState(null)
      const [copied, setCopied] = useState(false)
      const seatTabStyle = (active) => ({
        height: 24, padding: '0 9px', fontSize: 11, borderRadius: 7, fontWeight: 600, cursor: 'pointer',
        border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.25))',
        background: active ? 'rgba(52,211,153,0.16)' : 'transparent',
        color: active ? '#34d399' : 'inherit',
      })
      /** The server renders the QR; the panel only has to show the bytes. */
      const svgDataUrl = (svg) => {
        if (!svg) return ''
        const bytes = new TextEncoder().encode(String(svg))
        let binary = ''
        for (const byte of bytes) binary += String.fromCharCode(byte)
        return `data:image/svg+xml;base64,${btoa(binary)}`
      }
      const peers = deviceList(state)
      const routes = state?.routes ?? []
      const recent = state?.tasks?.recent ?? []
      return h('div', { style: { overflowY: 'auto', padding: '6px 12px 12px', flex: '1 1 auto', minHeight: 0 } },
        peers.map((peer) => h('div', { key: peer.id, style: { padding: '5px 0', borderBottom: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.14))' } },
          h('div', { style: { display: 'flex', gap: 7, alignItems: 'center' } },
            h('span', { style: { width: 8, height: 8, borderRadius: '50%', background: COLOR[peer.status] ?? COLOR.unknown } }),
            h('span', { style: { fontSize: 12, fontWeight: 600 } }, peer.name ?? peer.id),
            peer.self && h('span', { style: chip('#34d399') }, '本机'),
            h('span', { style: { flex: '1 1 auto' } }),
            h('span', { style: { fontSize: 10, opacity: 0.6 } }, TASK_LABEL[peer.status] ?? peer.status),
          ),
          h('div', { style: { fontSize: 10.5, opacity: 0.62, marginLeft: 15 } },
            `${linkLabel(peer)}${peer.openTasks ? ` · 待办 ${peer.openTasks}` : ''}`),
        )),
        h('div', { style: { marginTop: 10, fontSize: 11, fontWeight: 700, opacity: 0.75 } }, '任务归属规则'),
        routes.slice(0, 6).map((route) => h('div', { key: `${route.ownerName}-${route.why}`, style: { fontSize: 11, padding: '1px 0', opacity: 0.85 } },
          h('b', null, route.ownerName), ` ${(route.keywords ?? []).slice(0, 4).join(' / ')}`)),
        h('div', { style: { marginTop: 10, fontSize: 11, fontWeight: 700, opacity: 0.75 } }, '任务台账'),
        recent.slice(0, 6).map((task) => h('div', { key: task.id, style: { display: 'flex', gap: 6, fontSize: 11, padding: '1px 0' } },
          h('span', { style: { opacity: 0.6 } }, TASK_LABEL[task.status] ?? task.status),
          h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.title))),
        h('div', { style: { marginTop: 12, fontSize: 11, fontWeight: 700, opacity: 0.75 } }, '添加席位'),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } },
          h('button', { type: 'button', onClick: () => setSeatTab('phone'), style: seatTabStyle(seatTab === 'phone') }, '手机 / 平板'),
          h('button', { type: 'button', onClick: () => setSeatTab('desktop'), style: seatTabStyle(seatTab === 'desktop') }, '这台或那台电脑'),
        ),
        seatTab === 'phone'
          ? h('div', { style: { marginTop: 8 } },
            h('button', {
              type: 'button',
              disabled: busy,
              onClick: async () => {
                setCopied(false)
                setInvite(await act({ action: 'seat-invite', kind: 'phone', name: '手机' }))
              },
              style: {
                height: 26, padding: '0 10px', fontSize: 12, border: 0, borderRadius: 7, fontWeight: 600,
                color: busy ? '#5b6472' : '#06231c', background: busy ? 'rgba(128,128,128,0.25)' : '#34d399',
              },
            }, invite?.ok ? '重新生成' : '生成二维码'),
            invite?.ok && invite.invite
              ? h('div', { style: { marginTop: 8, display: 'flex', gap: 10, alignItems: 'flex-start' } },
                h('img', {
                  alt: '加入席位的二维码',
                  width: 128,
                  height: 128,
                  src: svgDataUrl(invite.invite.qr),
                  style: { background: '#fff', borderRadius: 8, padding: 4, flex: '0 0 auto' },
                }),
                h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                  h('div', { style: { fontSize: 11, fontWeight: 700 } }, invite.invite.name ?? invite.invite.seat),
                  h('div', { style: { fontSize: 10, opacity: 0.62, marginTop: 1 } }, `${invite.invite.seat} · 有效期至 ${new Date(invite.invite.expiresAt).toLocaleTimeString()}`),
                  h('button', {
                    type: 'button',
                    onClick: async () => {
                      try {
                        await navigator.clipboard.writeText(invite.invite.payload)
                        setCopied(true)
                      } catch {
                        setCopied(false)
                      }
                    },
                    style: { marginTop: 6, height: 24, padding: '0 8px', fontSize: 11, borderRadius: 6, border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.25))', background: 'transparent', color: 'inherit' },
                  }, copied ? '已复制' : '复制加入文本'),
                  h('div', { style: { marginTop: 6, fontSize: 9.5, lineHeight: 1.6, opacity: 0.6 } },
                    '手机打开 DSH →「加入房间」，粘贴这段文本；或用相机扫码后由应用接管。'),
                  h('div', { style: { marginTop: 4, fontSize: 9, opacity: 0.42, wordBreak: 'break-all' } }, invite.invite.payload),
                ))
              : h('div', { style: { marginTop: 6, fontSize: 10.5, opacity: 0.6 } },
                '生成后 10 分钟内有效，一个码只接一台设备。'),
            invite && !invite.ok && h('div', { style: { marginTop: 6, color: '#f87171', fontSize: 10.5 } }, invite.error ?? '生成失败'),
          )
          : h('div', { style: { marginTop: 8 } },
            h('div', { style: { display: 'flex', gap: 6 } },
              h('input', {
                value: host, onChange: (e) => setHost(e.target.value), placeholder: '设备 IP 或主机名', spellCheck: false,
                style: { flex: '1 1 auto', minWidth: 0, height: 26, padding: '0 8px', fontSize: 12, color: 'inherit', background: 'rgba(128,128,128,0.12)', border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))', borderRadius: 7, outline: 'none' },
              }),
              h('input', {
                value: user, onChange: (e) => setUser(e.target.value), placeholder: '用户', spellCheck: false,
                style: { width: 58, height: 26, padding: '0 6px', fontSize: 12, color: 'inherit', background: 'rgba(128,128,128,0.12)', border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))', borderRadius: 7, outline: 'none' },
              }),
              h('button', {
                type: 'button',
                disabled: busy || !host.trim(),
                onClick: async () => { setLog(await act({ action: 'connect', host: host.trim(), user: user.trim() || 'root' })) },
                style: { height: 26, padding: '0 10px', fontSize: 12, border: 0, borderRadius: 7, fontWeight: 600, color: '#06231c', background: busy || !host.trim() ? '#4b6b62' : '#34d399' },
              }, '接入'),
            ),
            h('div', { style: { marginTop: 5, fontSize: 9.5, opacity: 0.55 } }, '这种方式要求本机能 SSH 到对方；手机请用左边的二维码。'),
            log && h('div', { style: { marginTop: 6, fontSize: 10.5, lineHeight: 1.6 } },
              h('div', { style: { color: log.ok ? '#34d399' : '#f87171', fontWeight: 700 } }, log.ok ? `已接入 ${log.name ?? host}` : '接入失败'),
              log.ok
                ? (log.steps ?? []).map((step, index) => h('div', { key: index, style: { opacity: step.ok ? 0.85 : 1, color: step.ok ? undefined : '#f87171' } }, `${step.ok ? '✓' : '!'} ${step.step}：${step.detail}`))
                : h('div', { style: { color: '#f87171' } }, log.error?.message ?? '未知错误')),
          ),
        h('div', { style: { marginTop: 12, fontSize: 9.5, opacity: 0.45 } },
          '身份由通道决定；本方案防误写，不防同机 agent 蓄意伪造'),
      )
    }

    function Panel(props) {
      const { state, busy, act, error, onProbe, onClose, onConnect, narrow } = props
      const [view, setView] = useState('room')
      const peers = deviceList(state)
      const room = state?.room
      const overall = state?.overall ?? 'unknown'
      const onlineCount = peers.filter((peer) => peer.status === 'online' || peer.status === 'degraded').length
      const pending = (room?.pending ?? []).length

      // A phone has no room for a 380px popover floating off the dragged orb: anchored
      // bottom:140 above a mid-screen orb its header (title, probe, close) ended up above
      // the viewport and was clipped. On a narrow screen it is a viewport sheet instead:
      // fixed to the bottom with a backdrop, full header and a scrollable body visible.
      const placement = narrow
        ? { position: 'fixed', left: 8, right: 8, bottom: 8, top: 'auto', width: 'auto', height: 'min(560px, calc(100vh - 16px))', zIndex: 2 }
        : { position: 'absolute', right: 0, bottom: 140, width: 380, height: 'min(560px, calc(100vh - 200px))' }
      const sheet = h('div', {
        style: {
          ...placement,
          display: 'flex', flexDirection: 'column',
          background: 'var(--dsw-surface-raised, #1c1f24)', color: 'var(--dsw-text-primary, #e6e8eb)',
          border: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.22))',
          borderRadius: narrow ? 16 : 14, overflow: 'hidden',
          boxShadow: narrow ? '0 12px 40px rgba(0,0,0,0.5)' : '0 18px 48px rgba(0,0,0,0.42)',
          pointerEvents: 'auto',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '10px 12px', borderBottom: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.16))' } },
          h('span', { style: { fontSize: 13, fontWeight: 700 } }, '多设备 DSH 联系'),
          h('span', { style: chip(COLOR[overall] ?? COLOR.unknown) }, LABEL[overall] ?? overall),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', { type: 'button', onClick: () => setView(view === 'room' ? 'details' : 'room'), title: '切换视图',
            style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13, opacity: 0.7 } }, view === 'room' ? '⚙' : '💬'),
          h('button', { type: 'button', onClick: onProbe, disabled: busy, title: '重新探测',
            style: { border: 0, borderRadius: 7, padding: '3px 8px', fontSize: 11, cursor: busy ? 'progress' : 'pointer', color: 'inherit', background: 'rgba(128,128,128,0.18)' } }, busy ? '…' : '探测'),
          h('button', { type: 'button', onClick: onClose, title: '关闭', style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 15, opacity: 0.6 } }, '×'),
        ),
        h('div', { style: { display: 'flex', gap: 5, alignItems: 'center', padding: '6px 12px', borderBottom: '1px solid var(--dsw-border-subtle, rgba(128,128,128,0.12))' } },
          peers.slice(0, 6).map((peer) => h('span', { key: peer.id, title: `${peer.name ?? peer.id} · ${peer.status}`, style: { display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 10, opacity: 0.75 } },
            h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: COLOR[peer.status] ?? COLOR.unknown } }), peer.name ?? peer.id)),
          h('span', { style: { flex: '1 1 auto' } }),
          pending > 0 && h('span', { style: chip('#fbbf24') }, `待审 ${pending}`),
          h('span', { style: { fontSize: 10, opacity: 0.55 } }, `${onlineCount}/${peers.length} 在线`),
        ),
        view === 'room'
          ? h(RoomBody, { state, busy, act, error })
          : h(DetailsBody, { state, busy, act }),
      )

      if (!narrow) return sheet
      return h(React.Fragment, null,
        h('div', {
          onClick: onClose,
          style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1, pointerEvents: 'auto' },
        }),
        sheet,
      )
    }

    /** Keep the dragged orb inside the viewport. */
    function clampPos(left, top, viewport, size) {
      const width = Number(viewport?.width ?? 1280)
      const height = Number(viewport?.height ?? 800)
      const maxLeft = Math.max(0, width - size)
      const maxTop = Math.max(0, height - size - 8)
      return {
        left: Math.min(Math.max(0, Number(left) || 0), maxLeft),
        top: Math.min(Math.max(0, Number(top) || 0), maxTop),
      }
    }

    /** Snap to an edge only when the pointer is released close enough to it. */
    function snapDecision(x, viewport, threshold = 64) {
      const width = Number(viewport?.width ?? 1280)
      const px = Number(x) || 0
      if (px <= threshold) return 'left'
      if (px >= width - threshold) return 'right'
      return null
    }

    /**
     * Where the orb sits. Undocked it is the breathing ball; while dragged it follows the
     * pointer via an explicit left/top; docked it becomes a 40px tab hugging the edge,
     * leaving 34px visible — enough to tap, small enough that it stops covering the
     * composer and the approval buttons on a phone.
     */
    function orbFrame(dock, viewport, pos) {
      const width = Number(viewport?.width ?? 1280)
      const narrow = width < 640
      const size = narrow ? 96 : 132
      // A dragged position wins over the dock: while the finger is down the ball must
      // follow it, even if it was a docked tab when the gesture started.
      if (pos) {
        return {
          docked: false,
          style: {
            position: 'fixed',
            left: Number(pos.left) || 0,
            top: Number(pos.top) || 0,
            right: 'auto',
            bottom: 'auto',
            width: size,
            height: size,
            zIndex: 40,
            pointerEvents: 'none',
          },
          visible: size,
        }
      }
      if (dock === 'left' || dock === 'right') {
        return {
          docked: true,
          style: {
            position: 'fixed',
            top: '50%',
            transform: 'translateY(-50%)',
            [dock]: -6,
            width: 40,
            height: 108,
            zIndex: 40,
            pointerEvents: 'none',
          },
          visible: 34,
        }
      }
      if (pos) {
        return {
          docked: false,
          style: {
            position: 'fixed',
            left: Number(pos.left) || 0,
            top: Number(pos.top) || 0,
            right: 'auto',
            bottom: 'auto',
            width: size,
            height: size,
            zIndex: 40,
            pointerEvents: 'none',
          },
          visible: size,
        }
      }
      return {
        docked: false,
        style: {
          position: 'fixed',
          right: 20,
          bottom: narrow ? 22 : 18,
          width: size,
          height: size,
          zIndex: 40,
          pointerEvents: 'none',
        },
        visible: size,
      }
    }

    function Orb() {
      const { state, error, busy, load, act } = useLink()
      const [open, setOpen] = useState(false)
      // On a phone the ball starts docked: that is where it used to cover the composer.
      const [dock, setDock] = useState(() => (Number(globalThis.innerWidth ?? 1280) < 640 ? 'right' : null))
      const [pos, setPos] = useState(null)
      const [dragging, setDragging] = useState(false)
      const dragRef = useRef(null)
      const suppressClick = useRef(false)

      const viewport = () => ({
        width: Number(globalThis.innerWidth ?? 1280),
        height: Number(globalThis.innerHeight ?? 800),
      })

      const onPointerDown = (event) => {
        const target = event?.currentTarget
        let rect = { left: 0, top: 0 }
        try { rect = target?.getBoundingClientRect?.() ?? rect } catch { /* keep zeros */ }
        const x = Number(event?.clientX ?? 0)
        const y = Number(event?.clientY ?? 0)
        // A docked tab has no room to drag: pop the ball out under the finger first, so the
        // gesture that starts on the tab behaves exactly like dragging the ball.
        if (dock) {
          const reveal = orbFrame(null, viewport(), null).visible
          setDock(null)
          setPos(clampPos(x - reveal / 2, y - reveal / 2, viewport(), reveal))
          suppressClick.current = true
        }
        dragRef.current = {
          startX: x,
          startY: y,
          offsetX: x - Number(rect.left ?? 0),
          offsetY: y - Number(rect.top ?? 0),
          moved: false,
          fromDock: Boolean(dock),
        }
        try { target?.setPointerCapture?.(event.pointerId) } catch { /* older engines */ }
      }

      const onPointerMove = (event) => {
        const start = dragRef.current
        if (!start) return
        const x = Number(event?.clientX ?? 0)
        const y = Number(event?.clientY ?? 0)
        if (!start.moved) {
          if (Math.abs(x - start.startX) + Math.abs(y - start.startY) <= 5) return
          start.moved = true
          setDragging(true)
          setOpen(false)
        }
        // Follow the pointer: this is the part that made "grab" a lie before.
        setPos(clampPos(x - start.offsetX, y - start.offsetY, viewport(), orbFrame(null, viewport(), null).visible))
      }

      const onPointerUp = (event) => {
        const start = dragRef.current
        dragRef.current = null
        setDragging(false)
        if (!start) return
        if (!start.moved) {
          // A tap on a docked tab only pops the ball out; it must not snap back or open.
          if (start.fromDock) suppressClick.current = true
          return
        }
        suppressClick.current = true
        const x = Number(event?.clientX ?? 0)
        const decision = snapDecision(x, viewport())
        if (decision) setDock(decision)
        setPos(decision ? null : clampPos(
          x - start.offsetX,
          Number(event?.clientY ?? 0) - start.offsetY,
          viewport(),
          orbFrame(null, viewport(), null).visible,
        ))
      }

      const onConnect = useCallback(async (payload) => {
        const body = await act({ action: 'connect', ...payload })
        if (body?.ok) void load()
        return body
      }, [act, load])

      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        globalThis.addEventListener('keydown', onKey)
        return () => globalThis.removeEventListener('keydown', onKey)
      }, [open])

      const peers = deviceList(state)
      const overall = error ? 'offline' : (state?.overall ?? 'unknown')
      const coreColor = COLOR[overall] ?? COLOR.unknown
      const dots = useMemo(() => {
        const count = peers.length
        return peers.map((peer, index) => {
          const angle = (-90 + (360 / Math.max(count, 1)) * index) * (Math.PI / 180)
          return { peer, x: 66 + Math.cos(angle) * 44, y: 66 + Math.sin(angle) * 44 }
        })
      }, [peers])
      const onlineCount = peers.filter((peer) => peer.status === 'online' || peer.status === 'degraded').length
      const badge = (state?.mailbox?.outbox ?? 0) + (state?.room?.pending ?? []).length

      const viewportNow = viewport()
      const frame = orbFrame(dock, viewportNow, pos)
      const docked = frame.docked
      const size = frame.visible
      const tabColor = coreColor

      return h('div', { style: frame.style },
        h('style', null, STYLE),
        !docked && open && h(Panel, { state, busy, act, error, narrow: viewportNow.width < 640, onProbe: () => void act({ action: 'probe' }), onClose: () => setOpen(false), onConnect }),
        h('button', {
          type: 'button',
          onClick: () => {
            // A drag ends with a click too; that one must not open the room.
            if (suppressClick.current) { suppressClick.current = false; return }
            // A docked tab restores the ball first; the next tap opens the room.
            if (docked) { setDock(null); return }
            setOpen((value) => !value)
          },
          onPointerDown,
          onPointerMove,
          onPointerUp,
          title: docked
            ? '已吸边隐藏 · 点击展开呼吸球'
            : `${LABEL[overall] ?? overall} · ${onlineCount}/${peers.length} 台在线${badge > 0 ? ` · ${badge} 条待处理` : ''}（拖到屏幕边缘可吸边隐藏）`,
          'aria-label': docked ? '展开多设备 DSH 联系' : `多设备 DSH 联系：${LABEL[overall] ?? overall}`,
          'aria-expanded': open,
          style: {
            position: 'absolute', inset: 0, padding: 0, border: 0, background: 'transparent',
            cursor: dragging ? 'grabbing' : (docked ? 'pointer' : 'grab'),
            pointerEvents: 'auto',
            borderRadius: docked ? (dock === 'right' ? '12px 0 0 12px' : '0 12px 12px 0') : '50%',
            touchAction: 'none',
          },
        },
          docked
            ? h('svg', { viewBox: '0 0 40 108', width: 40, height: 108, role: 'presentation', style: { display: 'block' } },
              h('defs', null,
                h('linearGradient', { id: 'dsh-peer-tab', x1: '0', y1: '0', x2: '1', y2: '0' },
                  h('stop', { offset: '0%', stopColor: tabColor, stopOpacity: 0.95 }),
                  h('stop', { offset: '100%', stopColor: tabColor, stopOpacity: 0.55 }),
                ),
              ),
              h('rect', { x: 0, y: 0, width: 40, height: 108, rx: 12, fill: 'url(#dsh-peer-tab)' }),
              h('text', { x: 18, y: 54, textAnchor: 'middle', dominantBaseline: 'central', fontSize: 14, fill: '#06231c', opacity: 0.8 },
                dock === 'right' ? '‹' : '›'),
              badge > 0 && h('g', null,
                h('circle', { cx: 30, cy: 18, r: 9, fill: '#f87171', stroke: '#101418', strokeWidth: 1.5 }),
                h('text', { x: 30, y: 18, textAnchor: 'middle', dominantBaseline: 'central', fontSize: 10, fontWeight: 700, fill: '#fff' }, String(Math.min(99, badge))),
              ),
            )
            : h('svg', { viewBox: '0 0 132 132', width: size, height: size, role: 'presentation', style: { display: 'block', overflow: 'visible' } },
              h('defs', null,
                h('radialGradient', { id: 'dsh-peer-core-grad', cx: '36%', cy: '30%', r: '76%' },
                  h('stop', { offset: '0%', stopColor: '#ffffff', stopOpacity: 0.92 }),
                  h('stop', { offset: '42%', stopColor: coreColor, stopOpacity: 0.95 }),
                  h('stop', { offset: '100%', stopColor: coreColor, stopOpacity: 0.55 }),
                ),
              ),
              dots.map(({ peer, x, y }) => {
                const color = COLOR[peer.status] ?? COLOR.unknown
                const alive = peer.status === 'online' || peer.status === 'degraded'
                return h('g', { key: peer.id },
                  h('line', { x1: 66, y1: 66, x2: x, y2: y, stroke: color, strokeWidth: 1, strokeDasharray: '2 3', opacity: alive ? 0.5 : 0.22 }),
                  alive && h('circle', { className: 'dsh-peer-ping', cx: x, cy: y, r: 6, fill: 'none', stroke: color, strokeWidth: 1.2 }),
                  h('circle', { className: 'dsh-peer-sat', cx: x, cy: y, r: 6, fill: color, opacity: alive ? 1 : 0.45,
                    style: alive ? { filter: `drop-shadow(0 0 5px ${color})` } : undefined }),
                )
              }),
              h('circle', { className: 'dsh-peer-halo', cx: 66, cy: 66, r: 30, fill: coreColor }),
              h('circle', { className: 'dsh-peer-core', cx: 66, cy: 66, r: 26, fill: 'url(#dsh-peer-core-grad)' }),
              h('ellipse', { cx: 58, cy: 56, rx: 9, ry: 6, fill: '#ffffff', opacity: 0.35, transform: 'rotate(-18 58 56)' }),
              error && h('circle', { className: 'dsh-peer-blink', cx: 66, cy: 66, r: 32, fill: 'none', stroke: COLOR.offline, strokeWidth: 1.5, opacity: 0.5 }),
              h(Badge, { count: badge }),
            ),
        ),
      )
    }

    return {
      inject: ['slots'],
      __test: { Orb, Panel, Badge, RoomBody, DetailsBody, orbFrame, clampPos, snapDecision },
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
