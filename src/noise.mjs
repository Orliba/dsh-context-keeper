/**
 * Noise-free compression: hide the model's own thinking from what the model is
 * SENT, without deleting anything from the durable session log.
 *
 * How DSH lets a plugin do this without cutting the session (v1.1):
 *   - a plugin appends one ignorable record (`appendPluginRecord`) whose type
 *     lives in the plugin namespace: `plugin:context-keeper/noise-strip`;
 *   - the same plugin registers a pure `MessageProjection` for that type with
 *     `ctx.sessions.registerMessageProjection`;
 *   - the projection returns replacement `Message` values for the named
 *     assistant nodes. `Session.deriveMessages()` (and therefore every later
 *     request) reads the projected messages; UI history and the `.zstd` log
 *     keep the original reasoning.
 *
 * The projection must be pure: same event + same context → same messages, at
 * append time, on live creation, on restore and on fork.
 *
 * Invariants kept here:
 *   - only `assistant/message` surface nodes may be targeted;
 *   - targets are strictly increasing surface-node sequences;
 *   - a targeted node must actually still carry a reasoning block (so replaying
 *     an older log never silently no-ops);
 *   - the adapter replay envelope (`source.replayState.blocks`) is filtered in
 *     lockstep with `content[]` because it is index-aligned with the blocks
 *     (see dsh-llm-deepseek/src/replay.ts: block count mismatch → replay degrades).
 */
import { roughTokens } from './budget.mjs'

/** Event type of the durable "drop reasoning" decision (plugin record grammar). */
export const NOISE_STRIP_TYPE = 'plugin:context-keeper/noise-strip'

/** Text used only when an assistant message consisted of reasoning alone. */
export const REASONING_OMITTED_TEXT = '（思考已省略）'

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Deep-freeze a freshly built plain value (shared frozen children are skipped). */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/**
 * Count the reasoning blocks of one message.
 * @param {unknown} message
 * @returns {{ blocks: number, chars: number, tokens: number }}
 */
export function countReasoning(message) {
  const content = message?.content
  if (!Array.isArray(content)) return { blocks: 0, chars: 0, tokens: 0 }
  let blocks = 0
  let chars = 0
  let tokens = 0
  for (const block of content) {
    if (block?.type !== 'reasoning') continue
    blocks++
    if (typeof block.text === 'string') {
      chars += block.text.length
      tokens += roughTokens(block.text)
    }
  }
  return { blocks, chars, tokens }
}

/**
 * Return a copy of `message` without its reasoning blocks. When nothing is left
 * (an attempt that produced only thinking) a tiny placeholder text block keeps
 * the message structurally valid for providers that reject empty content.
 *
 * @param {any} message
 * @returns {{ message: any, blocks: number, chars: number, tokens: number }}
 */
export function stripReasoning(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const kept = []
  const keptIndexes = []
  let blocks = 0
  let chars = 0
  let tokens = 0

  content.forEach((block, index) => {
    if (block?.type === 'reasoning') {
      blocks++
      if (typeof block.text === 'string') {
        chars += block.text.length
        tokens += roughTokens(block.text)
      }
      return
    }
    kept.push(block)
    keptIndexes.push(index)
  })

  if (blocks === 0) return { message, blocks: 0, chars: 0, tokens: 0 }

  const placeholder = kept.length === 0
  const next = { ...message, content: placeholder ? [{ type: 'text', text: REASONING_OMITTED_TEXT }] : kept }

  if (isRecord(message?.source)) {
    const source = { ...message.source }
    const replay = source.replayState
    if (placeholder) {
      // The placeholder text block has no index-aligned replay metadata.
      delete source.replayState
    } else if (isRecord(replay) && Array.isArray(replay.blocks) && replay.blocks.length === content.length) {
      source.replayState = { ...replay, blocks: keptIndexes.map((index) => replay.blocks[index]) }
    }
    next.source = source
  }

  return { message: deepFreeze(next), blocks, chars, tokens }
}

/**
 * Plan which assistant messages to strip.
 *
 * The newest assistant message on the surface is KEPT by default: an in-flight
 * tool loop may be continuing from that turn, and some providers (Anthropic
 * extended thinking) require the latest assistant turn's thinking to stay with
 * its tool calls. Older, completed turns are safe to strip.
 *
 * @param {{ seq: number, message: unknown }[]} assistantMessages surface-ordered, assistant/message only
 * @param {{ keepLatest?: boolean }} [options]
 * @returns {{ targets: { seq: number, blocks: number, chars: number, tokens: number }[], blocks: number, chars: number, tokens: number, kept: number[] }}
 */
export function planNoiseStrip(assistantMessages, options = {}) {
  const { keepLatest = true } = options
  const items = Array.isArray(assistantMessages) ? assistantMessages : []
  const lastSeq = items.length > 0 ? items[items.length - 1].seq : undefined

  const targets = []
  const kept = []
  for (const { seq, message } of items) {
    const counted = countReasoning(message)
    if (counted.blocks === 0) continue
    if (keepLatest && seq === lastSeq) {
      kept.push(seq)
      continue
    }
    targets.push({ seq, ...counted })
  }

  const total = { blocks: 0, chars: 0, tokens: 0 }
  for (const t of targets) {
    total.blocks += t.blocks
    total.chars += t.chars
    total.tokens += t.tokens
  }
  return { targets, ...total, kept }
}

/**
 * Pure replay definition registered via `ctx.sessions.registerMessageProjection`.
 *
 * Event data: `{ targets: number[] }` — strictly increasing sequences of current
 * surface nodes that must be `assistant/message` events still carrying reasoning
 * in their effective (already projected) message.
 */
export const noiseStripProjection = {
  type: NOISE_STRIP_TYPE,
  /**
   * @param {any} event committed or candidate `plugin:context-keeper/noise-strip` event
   * @param {{ nodes: readonly number[], events: readonly any[], baseSeq: number, messages: Map<number, any> }} context
   * @returns {Map<number, any>} replacement messages keyed by target seq
   */
  project(event, context) {
    const data = event?.data
    if (!isRecord(data) || !Array.isArray(data.targets) || data.targets.length === 0) {
      throw new Error('context-keeper/noise-strip: data.targets must be a nonempty array of surface sequences')
    }
    const nodes = new Set(context.nodes ?? [])
    const replacements = new Map()
    let previous = -1

    for (const seq of data.targets) {
      if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0) || seq <= previous) {
        throw new Error('context-keeper/noise-strip: targets must be strictly increasing non-negative safe integers')
      }
      previous = seq
      if (!nodes.has(seq)) {
        throw new Error(`context-keeper/noise-strip: target seq ${seq} is not a current surface node`)
      }
      const source = context.events[seq - context.baseSeq]
      if (source?.type !== 'assistant/message') {
        throw new Error(`context-keeper/noise-strip: target seq ${seq} must be an assistant/message event`)
      }
      const base = context.messages?.get?.(seq) ?? source.data?.message
      if (!isRecord(base) || !Array.isArray(base.content)) {
        throw new Error(`context-keeper/noise-strip: target seq ${seq} carries no message content`)
      }
      if (!base.content.some((block) => block?.type === 'reasoning')) {
        throw new Error(`context-keeper/noise-strip: target seq ${seq} has no reasoning left to strip`)
      }
      const stripped = stripReasoning(base)
      replacements.set(seq, stripped.message)
    }

    return replacements
  },
}
