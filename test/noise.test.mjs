/**
 * Unit + command tests for noise-free compression (v1.1):
 *   - stripReasoning keeps every non-reasoning block and filters replayState.blocks in lockstep;
 *   - planNoiseStrip keeps the newest assistant message by default;
 *   - noiseStripProjection is pure and rejects malformed targets;
 *   - /noise-strip appends one plugin record and reports what it dropped.
 *
 * Run: node test/noise.test.mjs
 */
import {
  NOISE_STRIP_TYPE,
  REASONING_OMITTED_TEXT,
  countReasoning,
  noiseStripProjection,
  planNoiseStrip,
  stripReasoning,
} from '../src/noise.mjs'
import { apply, inject } from '../plugin/index.mjs'

let failures = 0
let checks = 0
function check(label, cond, detail = '') {
  checks++
  if (cond) console.log(`  ok    ${label}`)
  else {
    failures++
    console.log(`  FAIL  ${label}${detail ? '  -- ' + detail : ''}`)
  }
}

const msg = (content, extra = {}) => ({ role: 'assistant', content, ...extra })
const reasoning = (text) => ({ type: 'reasoning', text })
const text = (t) => ({ type: 'text', text: t })
const call = (name, args = '{}') => ({ type: 'tool-call', id: `c-${name}`, name, arguments: args })

console.log('noise-free compression')

// 1. countReasoning / stripReasoning basics.
{
  const m = msg([reasoning('thinking hard'), text('answer'), call('Bash', '{"cmd":"ls"}')])
  check('countReasoning counts reasoning blocks', countReasoning(m).blocks === 1)
  check('countReasoning counts chars', countReasoning(m).chars === 'thinking hard'.length)
  const r = stripReasoning(m)
  check('stripReasoning removes the reasoning block', r.blocks === 1 && r.message.content.length === 2)
  check('stripReasoning keeps text in order', r.message.content[0].type === 'text' && r.message.content[0].text === 'answer')
  check('stripReasoning keeps tool-call', r.message.content[1].type === 'tool-call' && r.message.content[1].name === 'Bash')
  check('stripReasoning leaves original untouched', m.content.length === 3)
  check('stripped message is frozen', Object.isFrozen(r.message) && Object.isFrozen(r.message.content))
  check('no reasoning block left', !r.message.content.some((b) => b.type === 'reasoning'))
}

// 2. Reasoning-only message becomes a tiny placeholder; replayState dropped.
{
  const m = msg([reasoning('only thought')], {
    source: { kind: 'model', provider: 'deepseek', model: 'm', replayState: { blocks: [{ type: 'reasoning', signature: 'sig' }] } },
  })
  const r = stripReasoning(m)
  check('placeholder text keeps message valid', r.message.content.length === 1 && r.message.content[0].text === REASONING_OMITTED_TEXT)
  check('placeholder drops index-aligned replayState', r.message.source.replayState === undefined)
}

// 3. replayState.blocks is filtered in lockstep with content[].
{
  const m = msg([reasoning('t'), text('answer')], {
    source: {
      kind: 'model',
      provider: 'deepseek',
      model: 'm',
      replayState: { blocks: [{ type: 'reasoning', signature: 'sig' }, { type: 'text' }] },
    },
  })
  const r = stripReasoning(m)
  const blocks = r.message.source.replayState?.blocks
  check('replayState keeps one block per kept content block', Array.isArray(blocks) && blocks.length === r.message.content.length, JSON.stringify(blocks))
  check('replayState block lines up with the kept text block', blocks?.[0]?.type === 'text')
  check('original replayState not mutated', m.source.replayState.blocks.length === 2)
}

// 4. Mismatched replayState is left as it was (we never invent alignment).
{
  const m = msg([reasoning('t'), text('answer')], {
    source: { kind: 'model', provider: 'p', model: 'm', replayState: { blocks: [{ type: 'reasoning' }] } },
  })
  const r = stripReasoning(m)
  check('mismatched replayState untouched', r.message.source.replayState.blocks.length === 1)
}

// 5. planNoiseStrip keeps the newest assistant message by default.
{
  const list = [
    { seq: 2, message: msg([reasoning('one'), text('a')]) },
    { seq: 4, message: msg([reasoning('two'), text('b')]) },
    { seq: 6, message: msg([reasoning('three'), text('c')]) },
  ]
  const plan = planNoiseStrip(list)
  check('keeps the newest reasoning by default', plan.targets.length === 2 && plan.targets.every((t) => t.seq !== 6))
  check('targets are the older assistant nodes', plan.targets.map((t) => t.seq).join(',') === '2,4')
  check('kept lists the newest node', plan.kept.join(',') === '6')
  check('totals add up', plan.blocks === 2 && plan.chars === 'one'.length + 'two'.length)

  const all = planNoiseStrip(list, { keepLatest: false })
  check('keepLatest:false targets all three', all.targets.map((t) => t.seq).join(',') === '2,4,6')
  check('messages without reasoning are ignored', planNoiseStrip([{ seq: 1, message: msg([text('x')]) }]).targets.length === 0)
}

// 6. Projection: pure, returns a Map keyed by target seq.
{
  const e1 = { seq: 2, type: 'assistant/message', data: { message: msg([reasoning('t1'), text('a1')], { source: { kind: 'model', provider: 'p', model: 'm', replayState: { blocks: [{ type: 'reasoning' }, { type: 'text' }] } } }) } }
  const e3 = { seq: 4, type: 'assistant/message', data: { message: msg([reasoning('t2'), text('a2')]) } }
  const events = [null, null, e1, { seq: 3, type: 'user/message', data: msg([text('q')], { role: 'user' }) }, e3]
  const event = { seq: 5, type: NOISE_STRIP_TYPE, data: { targets: [2] } }
  const context = { nodes: [2, 3, 4], events, baseSeq: 0, messages: new Map() }

  const out = noiseStripProjection.project(event, context)
  check('projection returns a Map', out instanceof Map && out.size === 1)
  const replaced = out.get(2)
  check('projection strips reasoning on target', !replaced.content.some((b) => b.type === 'reasoning') && replaced.content[0].text === 'a1')
  check('projection output is frozen', Object.isFrozen(replaced))
  const again = noiseStripProjection.project(event, context)
  check('projection is pure (same input, same output shape)', again.get(2).content[0].text === replaced.content[0].text)
  check('projection uses already-projected message when present', (() => {
    const projected = new Map([[2, msg([reasoning('t1'), text('from-projection')])]])
    return noiseStripProjection.project(event, { ...context, messages: projected }).get(2).content[0].text === 'from-projection'
  })())
  check('projection type matches record type', noiseStripProjection.type === NOISE_STRIP_TYPE)
}

// 7. Projection rejects malformed targets.
{
  const events = [null, null, { seq: 2, type: 'assistant/message', data: { message: msg([reasoning('t'), text('a')]) } }, { seq: 3, type: 'assistant/message', data: { message: msg([text('no reasoning')]) } }, { seq: 4, type: 'assistant/message', data: { message: msg([reasoning('t2'), text('b')]) } }]
  const nodes = [2, 3, 4]
  const throws = (label, data, evs = events, ns = nodes) => {
    try {
      noiseStripProjection.project({ type: NOISE_STRIP_TYPE, data }, { nodes: ns, events: evs, baseSeq: 0, messages: new Map() })
      check(label, false, 'did not throw')
    } catch {
      check(label, true)
    }
  }
  throws('rejects empty targets', { targets: [] })
  throws('rejects non-array targets', { targets: '2' })
  throws('rejects non-increasing targets', { targets: [4, 2] })
  throws('rejects duplicate targets', { targets: [2, 2] })
  throws('rejects non-node targets', { targets: [99] })
  throws('rejects non-assistant targets', { targets: [3] }, [null, null, events[2], { seq: 3, type: 'user/message', data: msg([reasoning('t')], { role: 'user' }) }, events[4]])
  throws('rejects a target with no reasoning left', { targets: [3] }, [null, null, events[2], events[3], events[4]], [2, 3, 4])
}

// 8. /noise-strip command: appends one plugin record, keeps the newest by default.
{
  const calls = []
  const projections = []
  const log = []
  const events = {
    1: { seq: 1, type: 'user/message', data: msg([text('hi')], { role: 'user' }) },
    2: { seq: 2, type: 'assistant/message', data: { message: msg([reasoning('one'), text('a1')]) } },
    3: { seq: 3, type: 'user/message', data: msg([text('next')], { role: 'user' }) },
    4: { seq: 4, type: 'assistant/message', data: { message: msg([reasoning('two'), text('a2')]) } },
  }
  for (const key of Object.keys(events)) log[Number(key)] = events[key]

  const session = {
    id: 'session-test',
    surface: { nodes: [1, 2, 3, 4] },
    log,
    eventAt: (seq) => log[seq],
    deriveEventMessage: (event) => (event.type === 'assistant/message' ? event.data.message : event.data),
  }
  const handlers = {}
  const ctx = {
    systemPrompt: { section: () => () => {} },
    commands: { register: (def) => ((handlers[def.name] = def.handler), () => {}) },
    sessions: { registerMessageProjection: (p) => projections.push(p) },
  }
  apply(ctx, {
    contextNudge: false,
    appendPluginRecord: (s, type, data) => (calls.push({ s, type, data }), 8),
  })

  check('noise-strip handler registered', typeof handlers['noise-strip'] === 'function')
  check('projection registered on apply', projections.length === 1 && projections[0].type === NOISE_STRIP_TYPE)
  check('inject still only systemPrompt + commands', Array.isArray(inject) && inject.length === 2)

  ;(async () => {
    const r = await handlers['noise-strip']({ agent: { session }, rawInput: '', attachments: [], signal: { aborted: false } })
    check('noise-strip returns success', r?.kind === 'success', JSON.stringify(r))
    check('one plugin record appended', calls.length === 1)
    check('record type is the plugin record type', calls[0]?.type === NOISE_STRIP_TYPE)
    check('record targets older assistant msgs only', JSON.stringify(calls[0]?.data?.targets) === '[2]', JSON.stringify(calls[0]?.data))
    check('report mentions the seq', String(r?.text ?? '').includes('seq：2'), r?.text)
    check('report mentions the record seq', String(r?.text ?? '').includes('压缩记录 seq：8'), r?.text)

    const rAll = await handlers['noise-strip']({ agent: { session }, rawInput: 'all', attachments: [], signal: { aborted: false } })
    check('all targets every assistant message', JSON.stringify(calls[1]?.data?.targets) === '[2,4]', JSON.stringify(calls[1]?.data))
    check('all still succeeds', rAll?.kind === 'success')

    const rNoSession = await handlers['noise-strip']({ agent: {}, rawInput: '', attachments: [], signal: { aborted: false } })
    check('no session yields an error result', rNoSession?.kind === 'error', JSON.stringify(rNoSession))

    // 9. A session with no reasoning left reports nothing to do.
    const clean = { ...session, surface: { nodes: [1, 3] } }
    const rClean = await handlers['noise-strip']({ agent: { session: clean }, rawInput: '', attachments: [], signal: { aborted: false } })
    check('nothing to strip is a friendly success', rClean?.kind === 'success' && String(rClean.text).includes('已经没有'), rClean?.text)

    console.log(`\n${checks - failures}/${checks} checks passed`)
    if (failures > 0) process.exitCode = 1
  })()
}
