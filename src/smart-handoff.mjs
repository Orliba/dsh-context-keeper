/**
 * Model-curated handoff selection (v1.1): `/handoff smart` asks the session's
 * own routed model to decide what a fresh session really must keep.
 *
 * The deterministic package (sections 1–8) is always written first and stays
 * authoritative for paths/commands/errors. This module only builds the model
 * input (mechanical material summary + noise-free dialogue digest), the
 * instruction, and merges the model's Markdown answer back into the package
 * as an extra numbered section. It performs no I/O and makes no model calls,
 * so it is unit-testable on plain objects.
 */

/** Heading of the model-curated section appended by `/handoff smart`. */
export const SMART_SECTION_HEADING = '## 9. 模型精编（模型读完会话后挑出该保留的）'

const ROLE_LABEL = {
  user: '用户',
  assistant: '助手',
  tool: '工具结果',
  system: '系统',
  developer: '开发者',
}

/**
 * Clip a string to `max` chars with a visible remainder marker.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function clipText(text, max) {
  const s = typeof text === 'string' ? text : String(text ?? '')
  if (!Number.isFinite(max) || max <= 0 || s.length <= max) return s
  return `${s.slice(0, max)}…(+${s.length - max} 字)`
}

/**
 * Flatten one derived message into a digest view. Reasoning blocks are dropped
 * (this is the "noise-free" half of the feature); tool calls, tool results and
 * visible text stay.
 *
 * @param {number} seq
 * @param {any} message
 * @param {{ blockChars?: number }} [options]
 * @returns {{ seq: number, role: string, text: string } | null}
 */
export function describeMessage(seq, message, options = {}) {
  const { blockChars = 1400 } = options
  const content = message?.content
  if (!Array.isArray(content)) return null
  const role = typeof message.role === 'string' ? message.role : 'unknown'
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim()
      if (text !== '') parts.push(clipText(text, blockChars))
    } else if (block.type === 'tool-call') {
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
      parts.push(`→ 调用工具 ${block.name ?? '?'}(${clipText(String(rawArgs).replace(/\s+/g, ' '), 400)})`)
    } else if (block.type === 'image') {
      parts.push('[图片]')
    } else if (block.type === 'file') {
      parts.push(`[文件 ${block.name ?? ''}]`.trim())
    }
  }
  const text = parts.join('\n').trim()
  if (text === '') return null
  return { seq, role, text }
}

/**
 * Build the noise-free dialogue digest with `[#seq]` markers the model may cite.
 * When the digest exceeds `budgetChars`, the first view and the newest views are
 * kept, and the omitted middle is announced.
 *
 * @param {{ seq: number, message: any }[]} entries surface-ordered derived messages
 * @param {{ budgetChars?: number, blockChars?: number }} [options]
 * @returns {string}
 */
export function buildDigest(entries, options = {}) {
  const { budgetChars = 36000, blockChars = 1400 } = options
  const views = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const view = describeMessage(entry.seq, entry.message, { blockChars })
    if (view) views.push(view)
  }
  if (views.length === 0) return '（没有可作为交接材料的对话消息）'

  const render = (v) => `[#${v.seq}] ${ROLE_LABEL[v.role] ?? v.role}:\n${v.text}`
  const blocks = views.map(render)
  if (blocks.join('\n\n').length <= budgetChars) return blocks.join('\n\n')

  const head = blocks[0]
  const tail = []
  let used = head.length
  let index = blocks.length - 1
  for (; index >= 1; index--) {
    const cost = blocks[index].length + 2
    if (used + cost > budgetChars) break
    tail.unshift(blocks[index])
    used += cost
  }
  const omitted = index
  return [head, `…（省略较早的 ${omitted} 条消息，原文见逐字归档）…`, ...tail].join('\n\n')
}

/**
 * Compact text form of the mechanical handoff materials, given to the model as
 * section A of its input.
 * @param {any} m materials from buildMaterials()
 * @returns {string}
 */
export function summarizeMaterials(m) {
  const mat = m ?? {}
  const lines = []
  lines.push(`任务：${clipText(String(mat.intent ?? ''), 1200)}`)
  if (Array.isArray(mat.files) && mat.files.length > 0) {
    lines.push('涉及文件（按出现次数）：\n' + mat.files.slice(0, 15).map((f) => `- ${f.path} (×${f.count})`).join('\n'))
  }
  if (Array.isArray(mat.commands) && mat.commands.length > 0) {
    lines.push('跑过的命令：\n' + mat.commands.slice(0, 10).map((c) => `- ${c.cmd}`).join('\n'))
  }
  if (Array.isArray(mat.errors) && mat.errors.length > 0) {
    lines.push('工具报错：\n' + mat.errors.slice(0, 8).map((e) => `- [${e.tool}] ${e.text}`).join('\n'))
  }
  if (mat.earlyContext) lines.push(`DSH 早前检查点摘要：\n${clipText(String(mat.earlyContext), 2500)}`)
  lines.push(`最近一段回复：\n${clipText(String(mat.current ?? ''), 1500)}`)
  lines.push(`机械猜测的下一步：${String(mat.next ?? '')}`)
  return lines.join('\n\n')
}

/**
 * Instruction sent to the model together with the material summary and digest.
 * @param {{ materials?: any, digest?: string, targetChars?: number }} input
 * @returns {string}
 */
export function buildSmartHandoffPrompt(input) {
  const { materials, digest = '', targetChars = 2000 } = input ?? {}
  return [
    '你是长会话的交接编辑。新会话的模型只能靠你写的这份精编交接接着干活。',
    '',
    '【A. 机械整理的交接材料（可能不完整）】',
    summarizeMaterials(materials),
    '',
    '【B. 去掉思考过程后的对话记录（[#seq] 是事件编号，原文可在逐字归档里按编号查）】',
    String(digest),
    '',
    '【任务】',
    '读完上面的材料，判断哪些东西必须留下来，写成一份精编交接。只说后续干活真的用得上的；拿不准就宁精勿全。',
    '只输出 Markdown，不要开场白、不要总结你做了什么。固定使用这些小标题（没有内容的节省略）：',
    '### 任务与目标',
    '### 关键决定与结论（写清理由）',
    '### 产出与改动（文件、命令、结果）',
    '### 当前状态',
    '### 下一步',
    '### 必须保留的原话或证据（引用 [#seq]）',
    '',
    `要求：路径、命令、数字、报错原文保持原样；引用用 [#seq] 形式；总长不超过 ${targetChars} 字。`,
  ].join('\n')
}

/**
 * Splice the model-curated section into a rendered package (before `## 用法`)
 * and update the paste instruction to mention section 9.
 *
 * @param {string} packageText rendered package (renderPackage output)
 * @param {string} modelText model Markdown answer
 * @param {{ model?: string, seconds?: number, usage?: any }} [meta]
 * @returns {string}
 */
export function insertSmartSection(packageText, modelText, meta = {}) {
  const body = String(modelText ?? '').trim()
  const bits = []
  if (meta.model) bits.push(`模型 ${meta.model}`)
  if (Number.isFinite(meta.seconds)) bits.push(`用时 ${meta.seconds.toFixed(1)}s`)
  if (meta.usage) {
    const u = meta.usage
    const input = Number.isFinite(u.inputTokens) ? u.inputTokens : '?'
    const output = Number.isFinite(u.outputTokens) ? u.outputTokens : '?'
    bits.push(`用量 输入 ${input} / 输出 ${output}`)
  }
  const section = [
    SMART_SECTION_HEADING,
    ...(bits.length > 0 ? [`> ${bits.join(' · ')}`] : []),
    '',
    body,
    '',
    '',
  ].join('\n')

  const marker = '\n## 用法\n'
  const at = packageText.lastIndexOf(marker)
  let next =
    at >= 0
      ? packageText.slice(0, at + 1) + section + packageText.slice(at + 1)
      : `${packageText.trimEnd()}\n\n${section}`
  next = next.replaceAll('先读第 1、6 节', '先读第 1、6、9 节')
  return next
}
