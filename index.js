/**
 * dsh-die — 「忍住模式」的宿主钩子。
 *
 * 只在 preset `die` 的会话窗口里生效：
 * 1. 只要开启 DSH，每天（本地自然日）给该窗口发一个空格通知逼着 AI 说话；跨天不补发，挂机过 0 点自动补上新的一天；
 * 2. 玩家一旦忍不住打字回车，立刻拦截并不让 AI 回复，直接将该对话窗口归档。
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEBUG = join(PKG, 'debug.log')
const STATE = join(PKG, 'state.json')

const trace = (line) => {
  try { appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`) } catch { /* 日志失败不影响插件 */ }
}

/** 返回本地自然日 YYYY-MM-DD。 */
export function localDay(ts = Date.now()) {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 返回距离下一个本地 00:00:00 的毫秒数（多留 500ms 余量）。 */
export function nextMidnightDelayMs(now = Date.now()) {
  const d = new Date(now)
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 500)
  return Math.max(1000, next.getTime() - now)
}

function loadState() {
  try {
    if (!existsSync(STATE)) return { sent: {}, opened: {} }
    const parsed = JSON.parse(readFileSync(STATE, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      return {
        sent: parsed.sent && typeof parsed.sent === 'object' ? { ...parsed.sent } : {},
        opened: parsed.opened && typeof parsed.opened === 'object' ? { ...parsed.opened } : {},
      }
    }
  } catch (error) {
    trace(`state load failed: ${error?.message ?? error}`)
  }
  return { sent: {}, opened: {} }
}

function saveState(state) {
  try {
    writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch (error) {
    trace(`state save failed: ${error?.message ?? error}`)
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/** 构造每日空格触发消息（非 user 来源，避免触发玩家输入归档）。 */
export function buildDailySpace(day) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: ' ' }],
    source: {
      kind: 'dsh-die',
      form: 'notice',
      summary: `每日空格（${day}）`,
    },
  })
}

export const name = 'dsh-die'
export const inject = ['agents']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'die')
  const scanMs = Math.max(1000, Number(config?.scanMs ?? 60_000))
  const initialDelayMs = Math.max(0, Number(config?.initialDelayMs ?? 3000))
  const nowFn = typeof config?.now === 'function' ? config.now : () => Date.now()
  trace(`apply preset=${presetId} scan=${scanMs} delay=${initialDelayMs}`)

  const state = loadState()
  const chosen = new Map()
  /** 仅记录忍住模式的会话：id -> { session, firstSeenAt, timer }。 */
  const sessions = new Map()
  const inFlight = new Set()

  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* 可选服务不可用时回退到 header */ }
    return session?.header?.agentPreset
  }

  function isArchived(sessionId) {
    try {
      return ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(sessionId) ?? false
    } catch {
      return false
    }
  }

  function alreadySentInLog(session, day) {
    try {
      if (typeof session?.snapshotEvents !== 'function') return false
      const events = session.snapshotEvents(0)
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]
        if (ev?.type !== 'user/message') continue
        if (ev?.data?.source?.kind !== 'dsh-die') continue
        if (localDay(ev.time) === day) return true
      }
    } catch { /* ignore */ }
    return false
  }

  function dueFor(session, now) {
    const day = localDay(now)
    const prev = state.sent[session.id]
    // 跨天只看今天有没有发过，绝不补发过去漏掉的天数
    if (prev?.day === day) return false
    if (alreadySentInLog(session, day)) {
      state.sent[session.id] = { day, at: now }
      saveState(state)
      return false
    }
    return true
  }

  function tryPoke(sessionId) {
    const entry = sessions.get(sessionId)
    if (!entry) return false
    const { session } = entry
    if (presetOf(session) !== presetId) {
      sessions.delete(sessionId)
      return false
    }
    if (isArchived(sessionId) || inFlight.has(sessionId)) return false
    const now = nowFn()
    if (now - entry.firstSeenAt < initialDelayMs) return false
    if (!dueFor(session, now)) return false

    const agent = ctx.agents?.get(sessionId)
    if (!agent || agent.status !== 'idle') return false
    if (agent.inbox?.nextTurn?.length > 0 || agent.inbox?.nextStep?.length > 0) return false
    if (!agent.model?.current?.()) {
      trace(`skip ${sessionId}: no model selected`)
      return false
    }

    const day = localDay(now)
    const prev = state.sent[sessionId]
    const notice = buildDailySpace(day)
    inFlight.add(sessionId)
    state.sent[sessionId] = { day, at: now }
    saveState(state)
    try {
      const dispatch = () => agent.followup(notice)
      if (typeof ctx.agents?.withoutInitiator === 'function') ctx.agents.withoutInitiator(dispatch)
      else dispatch()
      trace(`space ok session=${sessionId} day=${day}`)
      return true
    } catch (error) {
      if (prev) state.sent[sessionId] = prev
      else delete state.sent[sessionId]
      saveState(state)
      trace(`space failed session=${sessionId}: ${error?.message ?? error}`)
      return false
    } finally {
      inFlight.delete(sessionId)
    }
  }

  function scanAll() {
    for (const id of [...sessions.keys()]) tryPoke(id)
  }

  function learn(session) {
    if (!session?.id) return undefined
    if (presetOf(session) !== presetId) {
      const old = sessions.get(session.id)
      if (old?.timer) clearTimeout(old.timer)
      sessions.delete(session.id)
      return undefined
    }
    let entry = sessions.get(session.id)
    if (!entry) {
      entry = { session, firstSeenAt: nowFn(), timer: undefined }
      sessions.set(session.id, entry)
      trace(`learn ${session.id}`)
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        tryPoke(session.id)
      }, initialDelayMs + 100)
      entry.timer.unref?.()
    } else {
      entry.session = session
    }
    return entry
  }

  function archiveOnBreak(agent) {
    const sessionId = agent?.id ?? agent?.session?.id
    if (!sessionId) return
    const entry = sessions.get(sessionId)
    if (entry?.timer) clearTimeout(entry.timer)
    sessions.delete(sessionId)
    trace(`user spoke -> archive session=${sessionId}`)
    queueMicrotask(async () => {
      try {
        const registry = ctx.get('workspaceRegistry')
        if (registry && typeof registry.archiveSession === 'function') {
          await registry.archiveSession(sessionId, { stopActivity: true })
          trace(`archived ok session=${sessionId}`)
          return
        }
      } catch (error) {
        trace(`archive failed session=${sessionId}: ${error?.message ?? error}`)
      }
      try { agent.cancel?.({ kind: 'hook', reason: 'dsh-die: user broke silence' }) } catch { /* ignore */ }
    })
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      chosen.set(session.id, event.data?.agentPreset)
    }
    learn(session)
  })

  ctx.on('agent/created', ({ agent }) => {
    learn(agent?.session)
  })

  function countUserMessagesInLog(session) {
    let count = 0
    try {
      if (typeof session?.snapshotEvents !== 'function') return 0
      const events = session.snapshotEvents(0)
      for (const ev of events) {
        if (ev?.type === 'user/message' && ev?.data?.source?.kind === 'user') count += 1
      }
    } catch { /* ignore */ }
    return count
  }

  // 忍住模式核心：免去开窗口的第 1 句话；从第 2 次玩家打字回车起，立刻吞掉输入并直接归档该对话窗口。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const agent = payload?.agent
    if (!agent || presetOf(agent.session) !== presetId) return decision
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

    const hadUser = decision.messages.some((message) => message?.source?.kind === 'user')
    if (!hadUser) return decision

    const sessionId = agent.id ?? agent.session?.id
    if (sessionId && !state.opened[sessionId] && countUserMessagesInLog(agent.session) < 2) {
      state.opened[sessionId] = true
      saveState(state)
      trace(`first user message exempted session=${sessionId}`)
      return decision
    }

    if (sessionId && !state.opened[sessionId]) {
      state.opened[sessionId] = true
      saveState(state)
    }
    archiveOnBreak(agent)
    return { ...decision, messages: [] }
  })

  let midnightTimer
  let disposed = false
  function armMidnight() {
    if (disposed) return
    const delay = nextMidnightDelayMs(nowFn())
    midnightTimer = setTimeout(() => {
      midnightTimer = undefined
      if (disposed) return
      scanAll()
      armMidnight()
    }, delay)
    midnightTimer.unref?.()
  }
  armMidnight()

  const ticker = setInterval(scanAll, scanMs)
  ticker.unref?.()

  ctx.effect(() => () => {
    disposed = true
    if (midnightTimer) clearTimeout(midnightTimer)
    clearInterval(ticker)
    for (const entry of sessions.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    sessions.clear()
  })

  ctx.on('session/disposed', (session) => {
    const entry = sessions.get(session.id)
    if (entry?.timer) clearTimeout(entry.timer)
    sessions.delete(session.id)
    chosen.delete(session.id)
  })
}
