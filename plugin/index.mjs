/**
 * dsh-context-keeper — host plugin.
 *
 * v2 shipped one persistent system-prompt section (how to reason well) and an
 * offline analyzer. v3 adds context-budget awareness without ever putting a
 * changing number into the prompt (that would invalidate the provider's prefix
 * cache on every request — the opposite of saving tokens). Everything dynamic
 * goes through two human commands instead:
 *
 *   /context-watch   read the current session's occupancy and band
 *   /noise-strip     hide earlier reasoning blocks from what the model is sent
 *                    (no model call, same session; durable log untouched)
 *   /handoff         pack the current progress into a portable file + archive
 *   /handoff smart   the same, plus a model-curated section 9 that decides
 *                    what a fresh session really must keep
 *
 * The watch/handoff commands read the session file DSH already writes to disk
 * and call a model zero times (except `/handoff smart`). See
 * docs/distill-design-v3.md.
 *
 * ## Failure behaviour
 *
 * Every service is read through a guarded accessor. A harness build without
 * `systemPrompt`, `commands`, `sessions` or `llm` degrades to "that feature is
 * off" with one warning — it never takes the host down.
 */
import { readdirSync, readFileSync, statSync, accessSync, constants, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_RULE_TEXT } from './rule.mjs'
import { readSessionDetail } from '../src/session.mjs'
import { computeBudget, formatBudget, roughTokens } from '../src/budget.mjs'
import { writeHandoff } from '../src/handoff.mjs'
import { NOISE_STRIP_TYPE, noiseStripProjection, planNoiseStrip } from '../src/noise.mjs'
import { buildDigest, buildSmartHandoffPrompt, insertSmartSection } from '../src/smart-handoff.mjs'

/**
 * Plugin record writer, resolved at load time from the running DSH installation.
 * Absent on hosts that predate plugin records: /noise-strip then reports that
 * the feature is off instead of failing to activate the whole plugin.
 */
let appendPluginRecord
try {
  const sessionModule = await import('@deepseek-ai/dsh-session')
  if (typeof sessionModule?.appendPluginRecord === 'function') appendPluginRecord = sessionModule.appendPluginRecord
} catch {
  appendPluginRecord = undefined
}

/** Stable section name: used for dedupe, config targeting, and log lines. */
export const SECTION_NAME = 'context-keeper:how-to-reason'
/** The short, static context-budget nudge section name. */
export const SECTION_NAME_BUDGET = 'context-keeper:context-budget'

/**
 * Where the reasoning section sits in the assembled prompt.
 * `PLAN_POLICY` is 500 and `TEAM_POLICY` 600, tool instructions start at 1000.
 */
export const SECTION_ORDER = 650
/** The budget nudge sits just after the reasoning rule, still before tools. */
export const SECTION_ORDER_BUDGET = 660

/**
 * Services this plugin reads. `commands` is required for the two v3 commands;
 * `systemPrompt` for the rule sections. Both are provided by the shipped base.
 * Logging is NOT a service (`console` is a Node global).
 */
export const inject = ['systemPrompt', 'commands']

/**
 * The static context-budget nudge. Deliberately static: no numbers, so it never
 * invalidates the prefix cache. Kept short because it is paid on every request.
 */
export const DEFAULT_BUDGET_NUDGE = `## Context budget
When a conversation gets long or near the limit, say so and suggest \`/noise-strip\` (hides earlier thinking blocks from the model; no model call, same session) or \`/handoff\` (packs progress for a new session; \`/handoff smart\` lets a model pick what to keep). Do not quietly push a long session until it is auto-compacted.`

/**
 * Mount the plugin.
 * @param {any} ctx - Cordis context carrying the injected services.
 * @param {object} [config]
 * @param {string} [config.text] - Replace the default rule text.
 * @param {number} [config.order] - Override the reasoning section order.
 * @param {boolean} [config.enabled] - Set false to register nothing.
 * @param {number} [config.maxChars] - Truncate the rendered rule at this length.
 * @param {boolean} [config.contextNudge] - Register the static budget nudge (default true).
 * @param {boolean} [config.commands] - Register /context-watch, /noise-strip and /handoff (default true).
 * @param {string} [config.sessionsRoot] - Override the DSH sessions root for command lookups.
 * @param {string} [config.handoffDir] - Override the handoff output directory.
 * @param {boolean} [config.keepLatestReasoning] - Keep the newest assistant message's reasoning during /noise-strip (default true).
 * @param {number} [config.smartTimeoutMs] - Timeout for the `/handoff smart` model call (default 180000).
 * @param {(session: any, type: string, data: any) => number} [config.appendPluginRecord] - Override the plugin-record writer (tests, or a host whose loader cannot resolve `@deepseek-ai/dsh-session`).
 */
export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  registerSections(ctx, config)
  registerNoiseProjection(ctx)
  registerCommands(ctx, config)
}

/**
 * Register the pure replay definition behind /noise-strip.
 *
 * The projection has to exist before any session is derived from the log, so
 * it is registered through a child `inject(['sessions'])` scope: cordis starts
 * it as soon as the sessions service is active (and re-runs if the service
 * restarts), without adding `sessions` to this plugin's own static `inject`
 * list — a build without that service still gets the prompt sections and the
 * other commands. A plain context without `inject` (unit-test fakes) registers
 * directly when a `sessions` service is visible.
 */
function registerNoiseProjection(ctx) {
  const register = (sessions, how) => {
    if (sessions === undefined) return
    if (typeof sessions?.registerMessageProjection !== 'function') {
      warn(`[context-keeper] ctx.sessions.registerMessageProjection() is unavailable in this harness build (${how}); /noise-strip is off.`)
      return
    }
    try {
      sessions.registerMessageProjection(noiseStripProjection)
    } catch (error) {
      const message = messageOf(error)
      // The child scope re-runs when a service restarts; a duplicate on the
      // same store is harmless and must not spam warnings.
      if (!message.includes('already registered')) {
        warn(`[context-keeper] could not register the noise-strip projection: ${message}`)
      }
    }
  }

  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['sessions'], (inner) => {
        register(inner?.sessions ?? service(inner, 'sessions'), 'inject')
      })
      return
    } catch (error) {
      warn(`[context-keeper] inject(['sessions']) failed, falling back to a direct read: ${messageOf(error)}`)
    }
  }
  register(service(ctx, 'sessions'), 'direct')
}

/** Register the static prompt sections, degrading if systemPrompt is absent. */
function registerSections(ctx, config) {
  const systemPrompt = service(ctx, 'systemPrompt')
  if (typeof systemPrompt?.section !== 'function') {
    warn('[context-keeper] systemPrompt.section() is unavailable in this harness build; prompt rules were not installed.')
    return
  }

  const text = resolveText(config)
  if (text !== '') {
    const order = Number.isFinite(config.order) ? config.order : SECTION_ORDER
    systemPrompt.section({ name: SECTION_NAME, order, interpolate: false, text })
  }

  if (config.contextNudge !== false) {
    systemPrompt.section({
      name: SECTION_NAME_BUDGET,
      order: SECTION_ORDER_BUDGET,
      interpolate: false,
      text: DEFAULT_BUDGET_NUDGE,
    })
  }
}

/** 注册两个人工命令；命令注册表缺失时降级、不抛错。 */
function registerCommands(ctx, config) {
  const commands = service(ctx, 'commands')
  if (typeof commands?.register !== 'function') {
    if (config.commands !== false) {
      warn('[context-keeper] ctx.commands.register() is unavailable; /context-watch and /handoff are off.')
    }
    return
  }
  if (config.commands === false) return

  // description 显示在 / 菜单那一行；命令名只能小写，可读性放这里。
  commands.register({
    name: 'context-watch',
    description: '查看上下文预算：占用比例、剩余空间、增长速度与上次压缩',
    handler: (invocation) => runContextWatch(ctx, config, invocation),
  })
  commands.register({
    name: 'noise-strip',
    description: '省去历史回复里的思考块：不调模型、不切会话，只留对话与产出',
    handler: (invocation) => runNoiseStrip(ctx, config, invocation),
  })
  commands.register({
    name: 'handoff',
    description: '把当前进度打包成交接包（含逐字归档），便于开新会话接着做；加 smart 由模型精编该保留的内容',
    handler: (invocation) => runHandoff(ctx, config, invocation),
  })
}

/**
 * Does `/noise-strip <rawInput>` ask to strip even the newest assistant message?
 * Default keeps it; only an explicit `all` drops it too.
 */
function wantsStripAll(rawInput) {
  const raw = String(rawInput ?? '').trim().toLowerCase()
  return raw === 'all' || raw === '全部' || raw === '--all'
}

/**
 * `/noise-strip [all]`: append a durable plugin record that makes the model stop
 * seeing earlier reasoning blocks. No model call; the durable log keeps them.
 */
async function runNoiseStrip(ctx, config, invocation) {
  const session = invocation?.agent?.session
  if (!session || typeof session !== 'object') {
    return { kind: 'error', text: '只能在会话内使用 /noise-strip（拿不到当前会话对象）。' }
  }
  const writer = typeof config.appendPluginRecord === 'function' ? config.appendPluginRecord : appendPluginRecord
  if (typeof writer !== 'function') {
    return { kind: 'error', text: '当前 DSH 版本不支持插件记录接口（appendPluginRecord 不可用），/noise-strip 无法写入压缩记录。' }
  }
  if (session.surface === undefined || session.surface === null) {
    return { kind: 'error', text: '当前会话没有 surface 视图，无法定位要压缩的回复。' }
  }

  const assistant = []
  let nodes = []
  try {
    nodes = Array.from(session.surface.nodes ?? [])
  } catch (error) {
    return { kind: 'error', text: `读取会话 surface 失败：${messageOf(error)}` }
  }
  for (const seq of nodes) {
    const event = sessionEventAt(session, seq)
    if (event?.type !== 'assistant/message') continue
    const message = effectiveMessage(session, event)
    if (message) assistant.push({ seq, message })
  }

  const keepLatest = !wantsStripAll(invocation?.rawInput) && config.keepLatestReasoning !== false
  const plan = planNoiseStrip(assistant, { keepLatest })

  if (plan.targets.length === 0) {
    if (plan.kept.length > 0) {
      return {
        kind: 'success',
        text: `只找到最近一条回复里的思考块（seq ${plan.kept.join('、')}），已按策略保留（正在进行的工具循环需要它）。\n想连它一起去掉，用 \`/noise-strip all\`。`,
      }
    }
    return { kind: 'success', text: '历史里已经没有可以省去的思考块了。' }
  }

  let recordSeq
  try {
    recordSeq = writer(session, NOISE_STRIP_TYPE, { targets: plan.targets.map((t) => t.seq) })
  } catch (error) {
    return { kind: 'error', text: `写入压缩记录失败：${messageOf(error)}` }
  }

  const lines = [
    `已省去 ${plan.targets.length} 段思考（${plan.blocks} 个思考块，约 ${plan.chars} 字符 / 约 ${plan.tokens} tokens）：`,
    `  对话 seq：${plan.targets.map((t) => t.seq).join('、')}`,
    `  压缩记录 seq：${typeof recordSeq === 'number' ? recordSeq : '?'}`,
    '下一次请求起生效；不切会话，不调模型。原记录仍保留在日志/归档里，只是不再发给模型。',
  ]
  if (plan.kept.length > 0) lines.push(`最近一条回复（seq ${plan.kept.join('、')}）的思考按策略保留；要用 \`/noise-strip all\` 才能去掉。`)
  return { kind: 'success', text: lines.join('\n') }
}

/** Read the committed event at `seq` from the live session. */
function sessionEventAt(session, seq) {
  try {
    if (typeof session.eventAt === 'function') return session.eventAt(seq)
    return session.log?.[seq]
  } catch {
    return undefined
  }
}

/** The message a surface event contributes, with registered projections applied. */
function effectiveMessage(session, event) {
  try {
    if (typeof session.deriveEventMessage === 'function') return session.deriveEventMessage(event)
  } catch {
    // fall through to the raw durable message
  }
  switch (event?.type) {
    case 'user/message':
      return event.data ?? null
    case 'assistant/message':
    case 'system/message':
    case 'developer/message':
      return event.data?.message ?? null
    case 'tool/result':
      return event.data?.message ?? null
    default:
      return null
  }
}

/**
 * `/context-watch`: resolve the current session file, estimate occupancy from
 * its content, and report the band. No model call.
 */
async function runContextWatch(ctx, config, invocation) {
  const located = locateSession(ctx, config, invocation)
  if (located.error) return { kind: 'error', text: located.error }
  let detail
  try {
    detail = readSessionDetail(located.file)
  } catch (error) {
    return { kind: 'error', text: `读取会话失败：${messageOf(error)}` }
  }
  const heuristicTokens = detailTokens(detail)
  const rc = detail.requestContext ?? {}
  const budget = computeBudget({ heuristicTokens, contextWindow: rc.contextWindow })
  const turns = Math.max(1, detail.turns || detail.assistantTexts.length || 1)
  const perTurnGrowth = Math.round(heuristicTokens / turns)
  const lines = formatBudget(budget, { perTurnGrowth, compactions: detail.compactions })
  lines.push('（数字为按字符的估算加上官方窗口；精确值以 DSH 的上下文环为准）')
  return { kind: 'success', text: lines.join('\n') }
}

/** `/handoff`: write the package + archive for the current session. No model call. */
async function runHandoff(ctx, config, invocation) {
  const smart = wantsSmartHandoff(invocation?.rawInput)
  const located = locateSession(ctx, config, invocation)
  if (located.error) return { kind: 'error', text: located.error }
  let detail
  try {
    detail = readSessionDetail(located.file)
  } catch (error) {
    return { kind: 'error', text: `读取会话失败：${messageOf(error)}` }
  }
  const dir = resolveHandoffDir(config, detail)
  let result
  let fellBack = false
  try {
    result = writeHandoff(detail, { dir })
  } catch (error) {
    // Never fail the whole command on a directory problem (e.g. the workspace
    // sits outside the host's write permission and mkdir throws EPERM). Retry at
    // the package fallback so the user still gets a package, and say where.
    try {
      const fallback = packageHandoffDir()
      result = writeHandoff(detail, { dir: fallback })
      fellBack = true
    } catch (error2) {
      return {
        kind: 'error',
        text:
          `写入交接包失败：${messageOf(error)}\n` +
          `备用位置也失败：${messageOf(error2)}\n` +
          `提示：把会话切到一个可写的工作区（或设置 config.handoffDir）再试。`,
      }
    }
  }
  const s = result.materials.stats
  const smartOutcome = smart ? await attachSmartHandoff(ctx, config, invocation, result) : null
  const smartOk = smartOutcome?.ok === true
  const text = [
    fellBack ? '注意：当前工作区不可写，已退到插件目录保存。' : '',
    '交接包已生成：',
    `  交接包（读这份，含编号第 1–${smartOk ? 9 : 8} 节）：${result.packagePath}`,
    `  逐字归档（备查）：${result.archivePath}`,
    `  规模：${s.turns} 轮 / ${s.users} 条用户消息 / ${s.toolCalls} 次工具调用 / ${s.errors} 次报错 / 复用 ${s.compactions} 段已有摘要`,
    smartOutcome
      ? smartOk
        ? `  模型精编：已写入第 9 节（${smartOutcome.summary}）`
        : `  模型精编未生成：${smartOutcome.error}\n  （交接包仍是完整机械版，第 1–8 节照常可用）`
      : '',
    '',
    `开新会话粘贴：接着上次继续；详细交接见 ${result.packagePath}，先读第 1、6${smartOk ? '、9' : ''} 节。`,
  ]
    .filter((l) => l !== '')
    .join('\n')
  return { kind: 'success', text }
}

/** Does `/handoff <rawInput>` ask for the model-curated section? */
function wantsSmartHandoff(rawInput) {
  const raw = String(rawInput ?? '').trim().toLowerCase()
  return raw === 'smart' || raw === '--smart' || raw === '精编' || raw.startsWith('smart ') || raw.startsWith('--smart ')
}

/**
 * Ask the session's routed model to pick what the handoff must keep, then
 * splice its Markdown answer into the package as section 9. Never throws: a
 * failed model call leaves the deterministic package intact and returns
 * `{ ok: false, error }`.
 */
async function attachSmartHandoff(ctx, config, invocation, result) {
  const started = Date.now()
  let timer = null
  let onParentAbort = null
  try {
    const llm = service(ctx, 'llm')
    if (typeof llm?.stream !== 'function') throw new Error('当前宿主没有 llm 服务')
    const route = resolveModelRoute(invocation)
    if (!route.provider || !route.model) throw new Error('当前会话还没有可用的 provider/model 路由（先跑一轮对话）')

    const digestChars = Number.isFinite(config.smartDigestChars) && config.smartDigestChars > 0 ? config.smartDigestChars : 36000
    const entries = collectDigestEntries(invocation?.agent?.session)
    const digest = buildDigest(entries, { budgetChars: digestChars })
    const prompt = buildSmartHandoffPrompt({ materials: result.materials, digest })

    const timeoutMs = Number.isFinite(config.smartTimeoutMs) && config.smartTimeoutMs > 0 ? config.smartTimeoutMs : 180000
    const controller = new AbortController()
    timer = setTimeout(() => controller.abort(new Error(`模型精编超过 ${Math.round(timeoutMs / 1000)}s 未返回`)), timeoutMs)
    if (typeof timer?.unref === 'function') timer.unref()
    const parentSignal = invocation?.signal
    if (parentSignal?.aborted) controller.abort(parentSignal.reason)
    else if (typeof parentSignal?.addEventListener === 'function') {
      onParentAbort = () => controller.abort(parentSignal.reason)
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }

    const { text, usage } = await streamModelText(llm, {
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: controller.signal,
    })
    if (text === '') throw new Error('模型没有返回文字内容')

    const seconds = (Date.now() - started) / 1000
    const packageText = readFileSync(result.packagePath, 'utf8')
    writeFileSync(
      result.packagePath,
      insertSmartSection(packageText, text, { model: route.model, seconds, usage }),
      'utf8',
    )
    return { ok: true, summary: `${route.model}，${seconds.toFixed(1)}s${usageSummary(usage)}` }
  } catch (error) {
    return { ok: false, error: modelErrorText(error) }
  } finally {
    if (timer) clearTimeout(timer)
    if (onParentAbort && invocation?.signal?.removeEventListener) {
      invocation.signal.removeEventListener('abort', onParentAbort)
    }
  }
}

/** Provider/model route of the session: latest request header, then agent options. */
function resolveModelRoute(invocation) {
  const agent = invocation?.agent
  let header
  try {
    header = agent?.session?.requestHeader?.()
  } catch {
    header = undefined
  }
  const config = header?.config
  const pick = (...values) => {
    for (const v of values) if (typeof v === 'string' && v.trim() !== '') return v.trim()
    return ''
  }
  return {
    provider: pick(config?.provider, agent?.options?.provider),
    model: pick(config?.model, agent?.options?.model),
  }
}

/** Surface-ordered `{ seq, message }` entries from the live session (projections applied). */
function collectDigestEntries(session) {
  if (!session || typeof session !== 'object') return []
  let nodes = []
  try {
    nodes = Array.from(session.surface?.nodes ?? [])
  } catch {
    return []
  }
  const entries = []
  for (const seq of nodes) {
    const event = sessionEventAt(session, seq)
    if (!event) continue
    const message = effectiveMessage(session, event)
    if (message) entries.push({ seq, message })
  }
  return entries
}

/** Consume one `llm.stream()` call, returning its concatenated text and usage. */
async function streamModelText(llm, options) {
  let text = ''
  let usage
  let finish
  for await (const chunk of llm.stream(options)) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'usage' && chunk.usage) usage = chunk.usage
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    const failure = finish.failure
    const detail = typeof failure?.message === 'string' && failure.message !== '' ? failure.message : String(finish.kind)
    throw new Error(`模型调用${finish.kind === 'aborted' ? '被中止' : '失败'}：${detail}`)
  }
  return { text: text.trim(), usage }
}

function usageSummary(usage) {
  if (!usage || typeof usage !== 'object') return ''
  const bits = []
  if (Number.isFinite(usage.inputTokens)) bits.push(`输入 ${usage.inputTokens}`)
  if (Number.isFinite(usage.outputTokens)) bits.push(`输出 ${usage.outputTokens}`)
  if (Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0) bits.push(`缓存命中 ${usage.cacheReadTokens}`)
  return bits.length > 0 ? `，用量 ${bits.join(' / ')}` : ''
}

function modelErrorText(error) {
  const message = messageOf(error)
  if (error?.name === 'AbortError') return '模型调用被中止'
  return message
}

/**
 * Resolve the current session's on-disk file.
 * Layered: agent.session.id -> DSH_SESSION_ID; sessions root from config -> DSH_HOME.
 * @returns {{ file: string } | { error: string }}
 */
function locateSession(ctx, config, invocation) {
  const id =
    invocation?.agent?.session?.id ||
    (typeof process.env.DSH_SESSION_ID === 'string' ? process.env.DSH_SESSION_ID : '')
  const root = resolveSessionsRoot(config)
  if (!root) {
    return { error: '找不到会话目录（请设置 config.sessionsRoot 或环境变量 DSH_HOME）。' }
  }
  if (!id) return { error: '无法确定当前会话 id（agent.session.id 与 DSH_SESSION_ID 都为空）。' }
  const file = findSessionFile(root, id)
  if (!file) return { error: `在 ${root} 下找不到会话 ${id} 的 session.v*.jsonl.zstd 文件。` }
  return { file }
}

/** Walk the sessions root for a session dir matching `id`; return its newest log. */
export function findSessionFile(root, id) {
  let dirs = []
  try {
    for (const ws of readdirSync(root)) {
      const wsPath = join(root, ws)
      let entries = []
      try {
        entries = readdirSync(wsPath)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry === id || entry.includes(id.replace(/^session-/, ''))) dirs.push(join(wsPath, entry))
      }
    }
  } catch {
    return null
  }
  let best = null
  let bestVer = -1
  for (const dir of dirs) {
    let files = []
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    for (const f of files) {
      const m = /^session\.v(\d+)\.jsonl\.zstd$/.exec(f)
      if (!m) continue
      const ver = Number(m[1])
      if (ver > bestVer) {
        bestVer = ver
        best = join(dir, f)
      }
    }
  }
  return best
}

function resolveSessionsRoot(config) {
  if (typeof config.sessionsRoot === 'string' && config.sessionsRoot.trim() !== '') return config.sessionsRoot.trim()
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return join(home.trim(), 'sessions')
  return ''
}

function resolveHandoffDir(config, detail) {
  if (typeof config.handoffDir === 'string' && config.handoffDir.trim() !== '') return config.handoffDir.trim()
  // Preferred: INSIDE the current session's workspace (<cwd>/.context-keeper/handoff),
  // so a new session on the same workspace can read it without permission prompts.
  // Only use it when its nearest existing parent is writable; otherwise fall back.
  const cwd = detail?.session?.cwd
  if (typeof cwd === 'string' && cwd.trim() !== '') {
    const inWorkspace = join(cwd.trim(), '.context-keeper', 'handoff')
    if (isWritableTarget(inWorkspace)) return inWorkspace
  }
  return packageHandoffDir()
}

/** <package>/handoff — always inside our own (writable) project tree. */
function packageHandoffDir() {
  try {
    return fileURLToPath(new URL('../handoff', import.meta.url))
  } catch {
    return 'handoff'
  }
}

/**
 * Can we create `dir`? Walk up to the nearest existing ancestor and probe it
 * without writing. This avoids trying mkdir on a directory the host process may
 * not write (e.g. a workspace whose ACL rejects grantWrite -> mkdir EPERM).
 * @param {string} dir
 * @returns {boolean}
 */
function isWritableTarget(dir) {
  try {
    let p = dir
    for (let i = 0; i < 40 && p; i++) {
      try {
        if (statSync(p).isDirectory()) {
          accessSync(p, constants.W_OK)
          return true
        }
      } catch {
        // not existing at this level; keep walking up
      }
      const parent = join(p, '..')
      if (parent === p) break
      p = parent
    }
  } catch {
    // ignore, treat as not writable
  }
  return false
}

/** Rough token estimate of everything a request would carry from this session. */
function detailTokens(detail) {
  let total = 0
  for (const u of detail.users) total += roughTokens(u.text)
  for (const a of detail.assistantTexts) total += roughTokens(a.text)
  for (const r of detail.toolResults) total += roughTokens(r.text)
  return total
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function warn(message) {
  const w = globalThis.console?.warn
  if (typeof w === 'function') w.call(globalThis.console, message)
}

/**
 * Read a declared service without letting an undeclared or absent one throw.
 *
 * Cordis refuses `ctx.prop` for a service the plugin did not declare in
 * `inject`; `ctx.reflect.get(prop, true)` is the documented read that skips
 * the inject gate, so the optional v1.1 services (`sessions`, `llm`) stay off
 * on hosts that do not provide them instead of blocking activation.
 * @param {any} ctx
 * @param {string} prop
 * @returns {any}
 */
function service(ctx, prop) {
  try {
    const direct = ctx?.[prop]
    if (direct !== undefined) return direct
  } catch {
    // undeclared on the cordis context — try the reflection read below
  }
  try {
    return ctx?.reflect?.get?.(prop, true)
  } catch {
    return undefined
  }
}

/**
 * Pick the rule text and clamp it to a sane length.
 * @param {object} config
 * @returns {string}
 */
function resolveText(config) {
  const raw = typeof config.text === 'string' ? config.text : DEFAULT_RULE_TEXT
  const max = Number.isFinite(config.maxChars) ? config.maxChars : 2000
  const trimmed = String(raw).trim()
  if (trimmed === '') return ''
  if (trimmed.length <= max) return trimmed
  const head = trimmed.slice(0, max)
  const cut = head.lastIndexOf('\n\n')
  return cut > max * 0.5 ? head.slice(0, cut) : head
}

export { DEFAULT_RULE_TEXT }
