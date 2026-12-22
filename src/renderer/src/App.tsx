import { providerLabel, modelEfforts } from '@shared/models'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ChevronDown, CircleDollarSign, FolderOpen, KeyRound, Menu, PanelRight, PanelRightClose, ShieldCheck, WifiOff, X } from 'lucide-react'
import type { AgentEvent, ApprovalDecision, ApprovalRequest, JobSummary, PendingQuestion, PublicSettings, Session, SessionSummary, SlashCommandInfo, SubagentRecord, SubagentSummary } from '@shared/types'
import { findModel, hasPrice, setLiveModels, type Effort } from '@shared/models'
import { Sidebar } from './components/Sidebar'
import { Chat, type LiveState } from './components/Chat'
import { Composer } from './components/Composer'
import { ApprovalCard } from './components/ApprovalCard'
import { QuestionCard } from './components/QuestionCard'
import { SidePanel, type PanelTab } from './components/SidePanel'
import { TodoPill } from './components/Todos'
import { DEFAULT_PANEL_WIDTH, PanelResizer, clampPanel } from './components/PanelResizer'
import { ModelOptions, SettingsModal, type SettingsTab } from './components/SettingsModal'
import { Welcome } from './components/Welcome'
import { ProjectPicker } from './components/ProjectPicker'
import { SubagentBanner } from './components/SubagentBanner'
import { MigrationPrompt } from './components/MigrationPrompt'
import { addUsageRecord, basename, cleanErr, fmtCost, isActive, mergeAppended, primaryModifier, shortcutLabel } from './lib'

interface Notice {
  id: number
  level: 'info' | 'warn' | 'error'
  message: string
}

const MAIN = 'main'
const LAST_SESSION_KEY = 'forge.desktop.last-session'

export function App() {
  const [initializing, setInitializing] = useState(true)
  const [settings, setSettings] = useState<PublicSettings | null>(null)
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [current, setCurrent] = useState<Session | null>(null)
  const [runningIds, setRunningIds] = useState<Set<string>>(new Set())
  const [lives, setLives] = useState<Record<string, LiveState | null>>({})
  const [runningTools, setRunningTools] = useState<Record<string, string | null>>({})
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([])
  const [questions, setQuestions] = useState<PendingQuestion[]>([])
  const [progress, setProgress] = useState<Record<string, string[]>>({})
  const [notices, setNotices] = useState<Notice[]>([])
  const [showSettings, setShowSettings] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>(undefined)
  const [showPanel, setShowPanel] = useState(() => window.innerWidth >= 1280)
  const [panelTab, setPanelTab] = useState<PanelTab>('changes')
  const [panelWidth, setPanelWidth] = useState<number | null>(null)
  const [winWidth, setWinWidth] = useState(() => window.innerWidth)
  const [resizing, setResizing] = useState(false)
  const [modelsByProfile, setModelsByProfile] = useState<Record<string, string[] | null>>({})
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [newModels, setNewModels] = useState<string[]>([])
  const announced = useRef(0)
  const activeProfileId = current?.profileId ?? settings?.defaultProfileId ?? null
  const availableModels = activeProfileId ? modelsByProfile[activeProfileId] ?? null : null
  useEffect(() => {
    if (!activeProfileId) return
    let active = true
    void window.forge.profileModels(activeProfileId).then(ids => { if (active) setModelsByProfile(old => ({ ...old, [activeProfileId]: ids })) }).catch(() => {})
    return () => { active = false }
  }, [activeProfileId, settings, catalogVersion])

  // models and prices the main process discovered (newer than the ones built into this window)
  const loadCatalog = useCallback(async () => {
    try {
      const c = await window.forge.modelCatalog()
      setLiveModels(c.models)
      setNewModels(c.added)
      setCatalogVersion((v) => v + 1)
    } catch {
      /* older PC build: the bundled list stays */
    }
  }, [])
  useEffect(() => {
    void loadCatalog()
    return window.forge.onConfigChanged((what) => {
      if (what === 'models') void loadCatalog()
    })
  }, [loadCatalog])

  const [refreshKey, setRefreshKey] = useState(0)
  const [subagents, setSubagents] = useState<SubagentSummary[]>([])
  const [jobs, setJobs] = useState<JobSummary[]>([])
  const [viewId, setViewId] = useState<string | null>(null)
  const [viewRec, setViewRec] = useState<SubagentRecord | null>(null)
  const [commands, setCommands] = useState<SlashCommandInfo[]>([])
  const mobile = window.forge.mobile
  const [drawer, setDrawer] = useState(false)
  const [picking, setPicking] = useState(false)
  const [online, setOnline] = useState(true)

  // side panel width: saved in settings, follows drags, always leaves room for the chat
  useEffect(() => {
    const onResize = (): void => setWinWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const effectivePanelWidth = clampPanel(panelWidth ?? settings?.panelWidth ?? DEFAULT_PANEL_WIDTH, winWidth)

  const currentIdRef = useRef<string | null>(null)
  currentIdRef.current = current?.id ?? null
  const viewIdRef = useRef<string | null>(null)
  viewIdRef.current = viewId
  const liveRef = useRef<Record<string, LiveState | null>>({})
  const rafRef = useRef<number | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const scrollPos = useRef<Record<string, number>>({})
  const noticeId = useRef(0)

  const pushNotice = useCallback((level: Notice['level'], message: string) => {
    const id = ++noticeId.current
    setNotices((n) => [...n.slice(-4), { id, level, message }])
  }, [])

  // once the window has settled (opening a conversation clears its notices)
  useEffect(() => {
    if (initializing || window.forge.mobile || newModels.length <= announced.current) return
    const names = newModels.slice(announced.current)
    announced.current = newModels.length
    pushNotice('info', `New model${names.length > 1 ? 's' : ''} available: ${names.join(', ')}`)
  }, [initializing, newModels, pushNotice])

  const refreshSessions = useCallback(async () => {
    const list = await window.forge.listSessions()
    setSessions(list)
    // keep the open session's title in sync (it is set from the first message in the main process)
    setCurrent((s) => {
      const row = s && list.find((x) => x.id === s.id)
      return s && row && row.title !== s.title ? { ...s, title: row.title } : s
    })
  }, [])

  const loadSubagents = useCallback(async (sessionId: string) => {
    try {
      const list = await window.forge.listSubagents(sessionId)
      if (currentIdRef.current === sessionId) setSubagents(list)
    } catch {
      /* older PC build without subagents */
    }
  }, [])

  const loadJobs = useCallback(async (sessionId: string) => {
    try {
      const list = await window.forge.listJobs(sessionId)
      if (currentIdRef.current === sessionId) setJobs(list)
    } catch {
      /* older PC build without background jobs */
    }
  }, [])

  /** Runs, approvals and questions may have started elsewhere (on the PC or another phone). */
  const syncRunState = useCallback(async () => {
    const [ids, pending, qs] = await Promise.all([window.forge.runningSessions(), window.forge.pendingApprovals(), window.forge.pendingQuestions().catch(() => null)])
    setRunningIds(new Set(ids))
    setApprovals(pending)
    // a failed read must not hide a card that is already shown
    if (qs) setQuestions(qs)
  }, [])

  const openSession = useCallback(
    async (id: string) => {
      const s = await window.forge.getSession(id)
      currentIdRef.current = s?.id ?? null
      setCurrent(s)
      liveRef.current = {}
      setLives({})
      setRunningTools({})
      setNotices([])
      setViewId(null)
      setViewRec(null)
      setSubagents([])
      setJobs([])
      scrollPos.current = {}
      stickRef.current = true
      if (s) {
        void loadSubagents(s.id)
        void loadJobs(s.id)
        // a question or approval may be waiting whose event this device never received
        void syncRunState().catch(() => {})
      }
    },
    [loadSubagents, loadJobs, syncRunState]
  )

  const openAgent = useCallback(async (agentId: string) => {
    const el = scrollRef.current
    if (el) scrollPos.current[viewIdRef.current ?? MAIN] = el.scrollTop
    try {
      const rec = await window.forge.getSubagent(agentId)
      if (!rec) return
      setViewRec(rec)
      setViewId(agentId)
      setDrawer(false)
    } catch (e) {
      pushNotice('error', cleanErr(e))
    }
  }, [pushNotice])

  const returnMain = useCallback(() => {
    const el = scrollRef.current
    if (el && viewIdRef.current) scrollPos.current[viewIdRef.current] = el.scrollTop
    setViewId(null)
    setViewRec(null)
  }, [])

  // restore the scroll position of the conversation being shown
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const saved = scrollPos.current[viewId ?? MAIN]
    if (saved === undefined) {
      el.scrollTop = el.scrollHeight
      stickRef.current = true
    } else {
      el.scrollTop = saved
      stickRef.current = el.scrollHeight - saved - el.clientHeight < 80
    }
  }, [viewId, current?.id, viewRec?.id])

  // initial load
  useEffect(() => {
    void (async () => {
      const st = await window.forge.getSettings()
      setSettings(st)
      const list = await window.forge.listSessions()
      setSessions(list)
      let saved: string | null = null
      if (!mobile) {
        try { saved = localStorage.getItem(LAST_SESSION_KEY) } catch { /* storage may be unavailable */ }
      }
      const selected = list.find((s) => s.id === saved) ?? list[0]
      if (selected) await openSession(selected.id)
      await syncRunState()
      if (!st.hasApiKey && !mobile) setShowSettings(true)
    })().catch(e => pushNotice('error', cleanErr(e))).finally(() => setInitializing(false))
  }, [openSession, syncRunState, mobile, pushNotice])

  useEffect(() => {
    if (current?.id && !mobile) {
      try { localStorage.setItem(LAST_SESSION_KEY, current.id) } catch { /* session data remains in the main process */ }
    }
  }, [current?.id, mobile])

  // the session list changed on another device
  useEffect(() => {
    return window.forge.onSessionsChanged(() => {
      void (async () => {
        const list = await window.forge.listSessions()
        setSessions(list)
        const id = currentIdRef.current
        if (id && !list.some((x) => x.id === id)) {
          if (list[0]) await openSession(list[0].id)
          else setCurrent(null)
        }
      })()
    })
  }, [openSession])

  // settings changed (e.g. a profile renamed on this PC from another window, or plugins installed)
  useEffect(() => {
    return window.forge.onConfigChanged((what) => {
      if (what === 'settings') void window.forge.getSettings().then(setSettings)
      if (what === 'plugins' && currentIdRef.current) void window.forge.listCommands(current?.projectDir ?? null).then(setCommands).catch(() => undefined)
    })
  }, [current?.projectDir])

  // slash commands of the open project
  useEffect(() => {
    void window.forge
      .listCommands(current?.projectDir ?? null)
      .then(setCommands)
      .catch(() => setCommands([]))
  }, [current?.projectDir])

  // phone: after a reconnect, catch up on whatever happened while offline
  useEffect(() => {
    if (!mobile) return
    let wasOnline = true
    return mobile.onConnection((ok) => {
      setOnline(ok)
      if (ok && !wasOnline) {
        void (async () => {
          void loadCatalog()
          setSettings(await window.forge.getSettings())
          // first, so that a later failure cannot leave a waiting question hidden
          await syncRunState()
          await refreshSessions()
          const id = currentIdRef.current ?? (await window.forge.listSessions())[0]?.id
          if (id && !currentIdRef.current) await openSession(id)
          else if (id) {
            setCurrent(await window.forge.getSession(id))
            void loadSubagents(id)
          }
          if (viewIdRef.current) setViewRec(await window.forge.getSubagent(viewIdRef.current))
          liveRef.current = {}
          setLives({})
        })().catch(() => {})
      }
      wasOnline = ok
    })
  }, [mobile, refreshSessions, syncRunState, loadSubagents, loadCatalog, openSession])

  // phone: a notification was tapped
  useEffect(() => {
    if (!mobile?.onOpenTarget) return
    return mobile.onOpenTarget((t) => {
      setDrawer(false)
      if (t.sessionId !== currentIdRef.current) void openSession(t.sessionId)
      else returnMain()
      void syncRunState()
    })
  }, [mobile, openSession, returnMain, syncRunState])

  const flushLive = useCallback(() => {
    rafRef.current = null
    const out: Record<string, LiveState | null> = {}
    for (const [k, v] of Object.entries(liveRef.current)) out[k] = v ? { ...v, blocks: v.blocks.map((b) => ({ ...b })) } : null
    setLives(out)
  }, [])
  const scheduleFlush = useCallback(() => {
    if (rafRef.current === null) rafRef.current = requestAnimationFrame(flushLive)
  }, [flushLive])

  // agent events (main agent and subagents)
  useEffect(() => {
    return window.forge.onAgentEvent((sessionId: string, ev: AgentEvent) => {
      if (ev.type === 'run_start') setRunningIds((s) => new Set(s).add(sessionId))
      if (ev.type === 'run_end') {
        setRunningIds((s) => {
          const n = new Set(s)
          n.delete(sessionId)
          return n
        })
        setApprovals((a) => a.filter((r) => r.sessionId !== sessionId || !!r.agentId))
        void refreshSessions()
      }
      if (ev.type === 'question') setQuestions((q) => (q.some((x) => x.id === ev.question.id) ? q : [...q, ev.question]))
      if (ev.type === 'question_resolved') setQuestions((q) => q.filter((x) => x.id !== ev.question.id))
      if (ev.type === 'approval') setApprovals((a) => (a.some((r) => r.requestId === ev.request.requestId) ? a : [...a, ev.request]))
      if (ev.type === 'approval_resolved') setApprovals((a) => a.filter((r) => r.requestId !== ev.requestId))
      if (sessionId !== currentIdRef.current) return
      const agentId = 'agentId' in ev ? ev.agentId : undefined
      const key = agentId ?? MAIN
      switch (ev.type) {
        case 'stream_start':
          liveRef.current[key] = { model: ev.model, blocks: [] }
          scheduleFlush()
          break
        case 'block_start':
          liveRef.current[key]?.blocks.push({ index: ev.index, type: ev.blockType, text: '', name: ev.name, id: ev.id })
          scheduleFlush()
          break
        case 'text_delta':
        case 'thinking_delta': {
          const b = liveRef.current[key]?.blocks.find((x) => x.index === ev.index)
          if (b) b.text += ev.text
          scheduleFlush()
          break
        }
        case 'input_delta': {
          const b = liveRef.current[key]?.blocks.find((x) => x.index === ev.index)
          if (b) b.text += ev.partial
          scheduleFlush()
          break
        }
        case 'messages_appended': {
          if (ev.messages.some((m) => m.role === 'assistant')) {
            liveRef.current[key] = null
            setLives((l) => ({ ...l, [key]: null }))
          }
          const hasResults = ev.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'))
          if (agentId) {
            let gap = false
            setViewRec((r) => {
              if (!r || r.id !== agentId) return r
              const messages = mergeAppended(r.messages, ev.messages, ev.startIndex)
              if (!messages) {
                gap = true
                return r
              }
              return { ...r, messages, usageRecords: addUsageRecord(r.usageRecords, ev.usage) }
            })
            // missed an update (e.g. the view opened mid-stream): reload the subagent
            if (gap && viewIdRef.current === agentId) void window.forge.getSubagent(agentId).then((rec) => rec && viewIdRef.current === agentId && setViewRec(rec))
            if (hasResults && viewIdRef.current === agentId) setRefreshKey((k) => k + 1)
            break
          }
          if (ev.messages.length && ev.messages[0]!.role === 'user' && !ev.usage) void refreshSessions()
          let mainGap = false
          setCurrent((s) => {
            if (!s) return s
            const messages = mergeAppended(s.messages, ev.messages, ev.startIndex)
            if (!messages) {
              mainGap = true
              return s
            }
            return { ...s, messages, usage: addUsageRecord(s.usage, ev.usage), updatedAt: Date.now() }
          })
          if (mainGap) void window.forge.getSession(sessionId).then((s) => s && currentIdRef.current === s.id && setCurrent(s))
          if (hasResults) setRefreshKey((k) => k + 1)
          break
        }
        case 'tool_running':
          setRunningTools((t) => ({ ...t, [key]: ev.toolUseId }))
          break
        case 'tool_meta':
          if (agentId) setViewRec((r) => (r && r.id === agentId ? { ...r, toolMeta: { ...r.toolMeta, [ev.toolUseId]: ev.meta } } : r))
          else setCurrent((s) => (s ? { ...s, toolMeta: { ...s.toolMeta, [ev.toolUseId]: ev.meta } } : s))
          setRunningTools((t) => (t[key] === ev.toolUseId ? { ...t, [key]: null } : t))
          break
        case 'subagent_update': {
          const a = ev.agent
          setSubagents((list) => {
            const i = list.findIndex((x) => x.id === a.id)
            if (i === -1) return [...list, a]
            const next = list.slice()
            next[i] = a
            return next
          })
          setViewRec((r) => (r && r.id === a.id ? { ...r, ...a } : r))
          if (!isActive(a)) {
            liveRef.current[a.id] = null
            setRunningTools((t) => ({ ...t, [a.id]: null }))
            setCurrent((s) => (s ? { ...s, subagentCost: s.subagentCost } : s))
          }
          break
        }
        case 'todos_update':
          setCurrent((s) => (s ? { ...s, todos: ev.todos } : s))
          break
        case 'job_update': {
          const j = ev.job
          setJobs((list) => {
            const i = list.findIndex((x) => x.id === j.id)
            if (i === -1) return [...list, j]
            const next = list.slice()
            next[i] = j
            return next
          })
          break
        }
        case 'subagent_progress':
          setProgress((p) => ({ ...p, [ev.parentToolUseId]: [...(p[ev.parentToolUseId] ?? []), ev.text].slice(-200) }))
          break
        case 'notice':
          if (!agentId || viewIdRef.current === agentId || ev.level !== 'info') pushNotice(ev.level, agentId && viewIdRef.current !== agentId ? `Subagent: ${ev.message}` : ev.message)
          break
        case 'run_end':
          liveRef.current[MAIN] = null
          setLives((l) => ({ ...l, [MAIN]: null }))
          setRunningTools((t) => ({ ...t, [MAIN]: null }))
          setCurrent((s) => (s ? { ...s, lastStop: ev.status } : s))
          setRefreshKey((k) => k + 1)
          void window.forge.getSession(sessionId).then((s) => s && currentIdRef.current === s.id && setCurrent((c) => (c ? { ...c, subagentCost: s.subagentCost } : c)))
          if (ev.error) pushNotice(ev.status === 'stopped' ? 'warn' : ev.status === 'limit' || ev.status === 'max_steps' || ev.status === 'max_tokens' ? 'warn' : 'error', ev.error)
          else if (ev.status === 'stopped') pushNotice('warn', 'Stopped. Press Continue to resume, or send a new message.')
          break
      }
    })
  }, [pushNotice, refreshSessions, scheduleFlush])

  // auto-scroll while the user is at the bottom
  const shown = viewId ? viewRec : current
  useEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [shown?.messages.length, lives, approvals.length, notices.length, questions.length])

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!primaryModifier(e, window.forge.platform) || e.altKey || e.shiftKey || e.repeat) return
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault()
        void newSession()
      }
      if (e.key === ',') {
        e.preventDefault()
        setShowSettings(true)
      }
      if (e.key.toLowerCase() === 'b') {
        e.preventDefault()
        setShowPanel((p) => !p)
      }
    }
    const offMenu = window.forge.onMenuAction?.((action) => {
      if (action === 'new-session') void newSession()
      else if (action === 'settings') setShowSettings(true)
      else if (action === 'toggle-panel') setShowPanel((p) => !p)
    })
    window.addEventListener('keydown', onKey)
    return () => {
      offMenu?.()
      window.removeEventListener('keydown', onKey)
    }
  })

  const newSession = async (profileId?: string): Promise<void> => {
    try {
      const s = await window.forge.createSession(profileId ? { profileId } : undefined)
      await refreshSessions()
      setCurrent(s)
      liveRef.current = {}
      setLives({})
      setNotices([])
      setSubagents([])
      setJobs([])
      setViewId(null)
      setViewRec(null)
    } catch (e) {
      pushNotice('error', cleanErr(e))
    }
  }

  const ensureSession = async (): Promise<Session> => {
    if (initializing) throw new Error('Your conversation is still loading. Try again in a moment.')
    if (current) return current
    const s = await window.forge.createSession()
    setCurrent(s)
    await refreshSessions()
    return s
  }

  const send = async (text: string): Promise<void> => {
    try {
      const s = await ensureSession()
      stickRef.current = true
      setNotices([])
      await window.forge.send(s.id, text)
      void refreshSessions()
    } catch (e) {
      pushNotice('error', cleanErr(e))
    }
  }

  const patchSession = async (patch: Partial<Pick<Session, 'model' | 'effort' | 'projectDir' | 'profileId'>>): Promise<void> => {
    try {
      const s = await ensureSession()
      const updated = await window.forge.updateSession(s.id, patch)
      if (updated) setCurrent(updated)
      if (patch.projectDir !== undefined) setSettings(await window.forge.getSettings())
      void refreshSessions()
    } catch (e) {
      pushNotice('error', cleanErr(e))
    }
  }

  const pickProject = async (): Promise<void> => {
    if (mobile) return setPicking(true)
    const dir = await window.forge.pickDirectory()
    if (dir) await patchSession({ projectDir: dir })
  }

  const decide = useCallback((req: ApprovalRequest, d: ApprovalDecision) => {
    setApprovals((a) => a.filter((r) => r.requestId !== req.requestId))
    void window.forge.respondApproval(req.requestId, d)
  }, [])

  const running = !!current && runningIds.has(current.id)
  const subActive = subagents.some(isActive)
  const busy = initializing || running || subActive
  const sessionApprovals = approvals.filter((a) => a.sessionId === current?.id)
  const waitingToolIds = new Set(sessionApprovals.filter((a) => (a.agentId ?? null) === viewId).map((a) => a.toolUseId))
  const sessionQuestion = questions.find((q) => q.sessionId === current?.id && q.status === 'pending')
  const legacySub = Object.values(current?.toolMeta ?? {}).reduce((s, m) => s + (m.subagent?.cost ?? 0), 0)
  const sessionCost = (current?.usage ?? []).reduce((s, u) => s + (u.cost ?? 0), 0) + legacySub + (current?.subagentCost ?? 0)
  const hasMessages = (current?.messages.length ?? 0) > 0
  const canContinue = !!current && hasMessages && !!current.lastStop && current.lastStop !== 'completed'
  const disabledReason = initializing ? 'Loading your conversation…' : viewId
    ? 'You are viewing a subagent. Return to the main agent to send messages.'
    : !settings?.hasApiKey
      ? mobile
        ? 'Add your API key in Forge on your computer to start'
        : 'Add your API key in Settings to start'
      : null
  const modelInfo = current ? findModel(current.model) : undefined
  const isWin = window.forge.platform === 'win32'
  const isMac = window.forge.platform === 'darwin' && !mobile
  const agentsById = useMemo(() => Object.fromEntries(subagents.map((a) => [a.id, a])), [subagents])
  const jobsById = useMemo(() => Object.fromEntries(jobs.map((j) => [j.id, j])), [jobs])
  const openJobs = useCallback(() => {
    setShowPanel(true)
    setPanelTab('jobs')
  }, [])
  const openTodos = useCallback(() => {
    setShowPanel(true)
    setPanelTab('todos')
  }, [])
  const chain = useMemo(() => {
    const out: SubagentSummary[] = []
    let p = viewRec?.parentId ? agentsById[viewRec.parentId] : undefined
    for (let i = 0; p && i < 10; i++) {
      out.unshift(p)
      p = p.parentId ? agentsById[p.parentId] : undefined
    }
    return out
  }, [viewRec?.parentId, agentsById])
  const profiles = settings?.profiles ?? []
  const viewRunning = viewRec ? isActive(viewRec) : running
  const viewLive = lives[viewId ?? MAIN] ?? null
  const parentLabel = viewRec ? (viewRec.parentId ? `subagent “${agentsById[viewRec.parentId]?.description ?? viewRec.parentId.slice(0, 8)}”` : 'the main agent') : undefined

  return (
    <>
      <div className="aurora" />
      <div className="grid-overlay" />
      <div className={`app ${mobile ? 'mobile' : ''} ${drawer ? 'drawer-open' : ''}`}>
        <header className={`titlebar ${isWin ? 'win' : isMac ? 'mac' : ''}`}>
          {mobile && (
            <button className="icon-btn" onClick={() => setDrawer(!drawer)} title="Sessions" aria-label="Sessions">
              {drawer ? <X size={18} /> : <Menu size={18} />}
            </button>
          )}
          <div className="brand">
            <div className="brand-mark">F</div>
            Forge <small>· Claude coding agent</small>
          </div>
          <div className="titlebar-spacer" />
          {mobile && !online && (
            <span className="offline-pill">
              <WifiOff size={12} /> offline
            </span>
          )}
          <span className="muted no-drag approval-mode" title="Approval mode (change in Settings)">
            <ShieldCheck size={13} style={{ verticalAlign: -2 }} /> {settings?.approvalMode === 'auto' ? 'auto-approve' : settings?.approvalMode === 'auto-edits' ? 'auto edits' : settings?.approvalMode === 'read-only' ? 'read-only' : 'ask first'}
          </span>
          <button className={`icon-btn ${showPanel ? 'active' : ''}`} onClick={() => setShowPanel(!showPanel)} title={`Toggle side panel (${shortcutLabel('B', window.forge.platform)})`}>
            {showPanel ? <PanelRightClose size={16} /> : <PanelRight size={16} />}
          </button>
        </header>

        <Sidebar
          sessions={sessions}
          currentId={current?.id ?? null}
          runningIds={runningIds}
          settings={settings}
          onSelect={(id) => {
            setDrawer(false)
            void openSession(id)
          }}
          onNew={(profileId) => {
            setDrawer(false)
            void newSession(profileId)
          }}
          onRename={async (id, title) => {
            await window.forge.renameSession(id, title)
            if (current?.id === id) setCurrent({ ...current, title })
            void refreshSessions()
          }}
          onDelete={async (id) => {
            await window.forge.deleteSession(id)
            const list = await window.forge.listSessions()
            setSessions(list)
            if (current?.id === id) {
              if (list[0]) await openSession(list[0].id)
              else setCurrent(null)
            }
          }}
          onSettings={() => {
            setDrawer(false)
            setSettingsTab(undefined)
            setShowSettings(true)
          }}
        />
        {mobile && drawer && <div className="drawer-scrim" onClick={() => setDrawer(false)} />}

        <main className="main">
          <div className="toolbar">
            <span className="session-title" title={current?.title}>
              {current?.title ?? 'New session'}
            </span>
            <button className="chip" onClick={() => void pickProject()} title={current?.projectDir ?? 'Choose the folder the agent may read and modify'} disabled={busy || !!viewId}>
              <FolderOpen size={13} />
              <span className="truncate">{current?.projectDir ? basename(current.projectDir) : 'Choose project folder'}</span>
            </button>
            {profiles.length > 0 && (
              <label className="select profile-select" title={busy ? 'Stop the session (and its subagents) before switching the API profile' : 'API profile this session bills to'}>
                <KeyRound size={12} />
                <select value={current?.profileId ?? settings?.defaultProfileId ?? ''} disabled={busy || !!viewId} onChange={(e) => void patchSession({ profileId: e.target.value })} aria-label="API profile">
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id} disabled={p.unreadable}>
                      {p.name} · {providerLabel(p.provider ?? 'anthropic')}
                    </option>
                  ))}
                </select>
                <ChevronDown size={12} />
              </label>
            )}
            <label className="select" title="Model">
              <select value={current?.model ?? settings?.defaultModel ?? ''} disabled={busy || !!viewId} onChange={(e) => void patchSession({ model: e.target.value })}>
                <ModelOptions available={availableModels} provider={profiles.find(p => p.id === activeProfileId)?.provider ?? 'anthropic'} current={current?.model} />
              </select>
              <ChevronDown size={12} />
            </label>
            <div className="segmented" title="Thinking effort">
              {modelEfforts(current?.model ?? settings?.defaultModel ?? '').map((e) => (
                <button key={e} className={(current?.effort ?? settings?.defaultEffort) === e ? 'on' : ''} disabled={busy || !!viewId} onClick={() => void patchSession({ effort: e as Effort })}>
                  {e}
                </button>
              ))}
            </div>
            <span style={{ flex: 1 }} />
            <span className="cost-pill" title={hasPrice(modelInfo) ? `${modelInfo.label}: $${modelInfo.input}/MTok in, $${modelInfo.output}/MTok out. Includes subagents. Estimated from API-reported tokens.` : 'Estimated, subagents included'}>
              <CircleDollarSign size={13} /> {fmtCost(sessionCost, 3)}
            </span>
          </div>

          {viewRec && <SubagentBanner agent={viewRec} chain={chain} onReturn={returnMain} onOpen={(id) => void openAgent(id)} onError={(m) => pushNotice('error', m)} />}

          <div
            className={`chat-scroll ${viewRec ? 'agent-view' : ''}`}
            ref={scrollRef}
            onScroll={(e) => {
              const el = e.currentTarget
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
            }}
          >
            {viewRec ? (
              <Chat
                session={{ messages: viewRec.messages, usage: viewRec.usageRecords, toolMeta: viewRec.toolMeta }}
                live={viewLive}
                running={viewRunning}
                runningToolId={runningTools[viewRec.id] ?? null}
                waitingToolIds={waitingToolIds}
                progress={progress}
                agentsById={agentsById}
                onOpenAgent={(id) => void openAgent(id)}
                taskFrom={parentLabel}
                jobsById={jobsById}
                onOpenJobs={openJobs}
              />
            ) : !hasMessages && !running ? (
              <Welcome
                hasKey={!!settings?.hasApiKey}
                hasProject={!!current?.projectDir}
                onOpenSettings={() => setShowSettings(true)}
                onPickProject={() => void pickProject()}
                onSuggestion={(t) => void send(t)}
              />
            ) : (
              current && <Chat session={current} live={viewLive} running={running} runningToolId={runningTools[MAIN] ?? null} waitingToolIds={waitingToolIds} progress={progress} agentsById={agentsById} onOpenAgent={(id) => void openAgent(id)} jobsById={jobsById} onOpenJobs={openJobs} />
            )}
          </div>

          <div className="composer-wrap">
            <AnimatePresence>
              {sessionQuestion && (
                <QuestionCard
                  key={sessionQuestion.id}
                  question={sessionQuestion}
                  onSubmit={async (answers) => {
                    await window.forge.answerQuestion(sessionQuestion.id, answers)
                    setQuestions((q) => q.filter((x) => x.id !== sessionQuestion.id))
                  }}
                  onCancel={async () => {
                    await window.forge.cancelQuestion(sessionQuestion.id)
                    setQuestions((q) => q.filter((x) => x.id !== sessionQuestion.id))
                  }}
                />
              )}
            </AnimatePresence>
            <AnimatePresence>
              {sessionApprovals[0] && !sessionQuestion && (
                <ApprovalCard key={sessionApprovals[0].requestId} request={sessionApprovals[0]} queued={sessionApprovals.length - 1} onDecide={(d) => decide(sessionApprovals[0]!, d)} onOpenAgent={(id) => void openAgent(id)} />
              )}
            </AnimatePresence>
            <AnimatePresence>
              {notices.map((n) => (
                <motion.div key={n.id} className={`notice ${n.level}`} style={{ maxWidth: 900, width: '100%', margin: '0 auto' }} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                  <span className="grow">{n.message}</span>
                  <button className="icon-btn sm" onClick={() => setNotices((all) => all.filter((x) => x.id !== n.id))}>
                    ×
                  </button>
                </motion.div>
              ))}
            </AnimatePresence>
            {!viewRec && current && <TodoPill todos={current.todos} onOpen={openTodos} />}
            <Composer
              running={viewRec ? isActive(viewRec) : running}
              disabledReason={disabledReason}
              canContinue={!viewRec && canContinue}
              focusKey={`${current?.id ?? 'none'}:${viewId ?? MAIN}`}
              commands={viewRec ? [] : commands}
              stopTitle={viewRec ? 'Stop this subagent' : running && subActive ? 'Stop the run and all its subagents (Esc)' : undefined}
              onSend={(t) => void send(t)}
              onStop={() => {
                if (viewRec) void window.forge.cancelSubagent(viewRec.id)
                else if (current) void window.forge.stop(current.id)
              }}
              onContinue={() => {
                if (!current) return
                setNotices([])
                void window.forge.continueRun(current.id).catch((e) => pushNotice('error', cleanErr(e)))
              }}
            />
            {!viewRec && !running && subActive && current && (
              <div className="bg-agents-bar">
                <span className="pulse-dot" /> {subagents.filter(isActive).length} subagent{subagents.filter(isActive).length === 1 ? '' : 's'} still working in the background.
                <button className="link" onClick={() => (setShowPanel(true), setPanelTab('subagents'))}>
                  Show
                </button>
                <button className="link" onClick={() => current && void window.forge.stop(current.id)}>
                  Stop all
                </button>
              </div>
            )}
          </div>
        </main>

        <AnimatePresence initial={false}>
          {showPanel && mobile && (
            <motion.div key="sheet" className="mobile-sheet" initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }} transition={{ type: 'spring', stiffness: 380, damping: 36 }}>
              <div className="sheet-head">
                <span className="sheet-grip" />
                <button className="icon-btn" onClick={() => setShowPanel(false)} aria-label="Close panel">
                  <X size={16} />
                </button>
              </div>
              <SidePanel
                session={current}
                settings={settings}
                running={running}
                refreshKey={refreshKey}
                subagents={subagents}
                jobs={jobs}
                view={viewRec}
                tab={panelTab}
                onTab={setPanelTab}
                onOpenAgent={(id) => {
                  setShowPanel(false)
                  void openAgent(id)
                }}
              />
            </motion.div>
          )}
          {showPanel && !mobile && (
            <motion.div key="panel" initial={{ width: 0, opacity: 0 }} animate={{ width: 'auto', opacity: 1 }} exit={{ width: 0, opacity: 0 }} transition={{ duration: 0.22 }} style={{ display: 'flex', minHeight: 0, overflow: 'clip', position: 'relative', zIndex: 2 }}>
              <PanelResizer
                width={effectivePanelWidth}
                active={resizing}
                onStart={() => setResizing(true)}
                onResize={(w) => setPanelWidth(clampPanel(w, winWidth))}
                onEnd={(w) => {
                  setResizing(false)
                  const v = clampPanel(w, winWidth)
                  setPanelWidth(v)
                  void window.forge.updateSettings({ panelWidth: v }).then(setSettings).catch(() => undefined)
                }}
                onReset={() => {
                  setPanelWidth(DEFAULT_PANEL_WIDTH)
                  void window.forge.updateSettings({ panelWidth: DEFAULT_PANEL_WIDTH }).then(setSettings).catch(() => undefined)
                }}
              />
              <SidePanel session={current} settings={settings} running={running} refreshKey={refreshKey} subagents={subagents} jobs={jobs} view={viewRec} tab={panelTab} onTab={setPanelTab} onOpenAgent={(id) => void openAgent(id)} width={effectivePanelWidth} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <AnimatePresence>
        {picking && (
          <ProjectPicker
            current={current?.projectDir ?? null}
            onClose={() => setPicking(false)}
            onPick={(dir) => {
              setPicking(false)
              void patchSession({ projectDir: dir })
            }}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {showSettings && settings && (
          <SettingsModal
            settings={settings}
            availableModels={availableModels}
            projectDir={current?.projectDir ?? null}
            initialTab={settingsTab}
            onClose={() => setShowSettings(false)}
            onChange={setSettings}
            onModels={(ids, pid) => setModelsByProfile(old => ({ ...old, [pid]: ids }))}
          />
        )}
      </AnimatePresence>
      {settings && !mobile && settings.migration.needsName && !showSettings && <MigrationPrompt settings={settings} onDone={setSettings} />}
    </>
  )
}
