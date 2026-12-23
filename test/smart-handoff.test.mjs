/**
 * Unit tests for the model-curated handoff helpers (v1.1):
 *   - describeMessage builds a noise-free view (no reasoning, tool calls visible);
 *   - buildDigest marks `[#seq]` and clips with an omission notice;
 *   - buildSmartHandoffPrompt carries materials + digest + targetChars;
 *   - insertSmartSection splices section 9 before `## 用法` and updates the paste line.
 *
 * Run: node test/smart-handoff.test.mjs
 */
import {
  SMART_SECTION_HEADING,
  buildDigest,
  buildSmartHandoffPrompt,
  clipText,
  describeMessage,
  insertSmartSection,
  summarizeMaterials,
} from '../src/smart-handoff.mjs'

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

const msg = (role, content) => ({ role, content })

console.log('smart handoff')

// 1. clipText
{
  check('short text unchanged', clipText('abc', 10) === 'abc')
  check('long text clipped with count', clipText('abcdef', 3) === 'abc…(+3 字)')
  check('zero max disables clipping', clipText('abcdef', 0) === 'abcdef')
}

// 2. describeMessage: noise-free
{
  const seqs = [
    [
      1,
      msg('user', [{ type: 'text', text: '把插件维护一下' }]),
    ],
    [
      2,
      msg('assistant', [
        { type: 'reasoning', text: 'SECRET-THOUGHT-SHOULD-NOT-SHOW' },
        { type: 'text', text: '好的，我先看文件。' },
        { type: 'tool-call', name: 'Read', arguments: '{"path":"a.mjs"}' },
      ]),
    ],
    [3, msg('tool', [{ type: 'text', text: 'file body' }])],
    [4, msg('assistant', [{ type: 'reasoning', text: 'only thinking' }])],
  ]
  const views = seqs.map(([seq, m]) => describeMessage(seq, m)).filter(Boolean)
  check('assistant view drops reasoning', !JSON.stringify(views).includes('SECRET-THOUGHT'))
  const a = views.find((v) => v.seq === 2)
  check('assistant view keeps text', a.text.includes('好的，我先看文件。'))
  check('assistant view shows tool call', a.text.includes('→ 调用工具 Read(') && a.text.includes('a.mjs'))
  check('reasoning-only message yields no view', describeMessage(4, seqs[3][1]) === null)
  check('user view present', views[0].role === 'user' && views[0].seq === 1)
}

// 3. buildDigest: markers + clipping
{
  const entries = []
  for (let i = 1; i <= 6; i++) {
    entries.push({ seq: i, message: msg(i % 2 ? 'user' : 'assistant', [{ type: 'reasoning', text: 'think' + i }, { type: 'text', text: `line-${i} ` + 'x'.repeat(50) }]) })
  }
  const digest = buildDigest(entries, { budgetChars: 100000 })
  check('digest uses [#seq] markers', digest.includes('[#1] 用户:') && digest.includes('[#2] 助手:'))
  check('digest has no reasoning text', !digest.includes('think1'))

  const clipped = buildDigest(entries, { budgetChars: 200 })
  check('clipped digest keeps the first entry', clipped.includes('[#1] 用户:'))
  check('clipped digest keeps the newest entry', clipped.includes('[#6] 助手:'))
  check('clipped digest announces the omission', clipped.includes('省略较早的'), clipped)
  check('clipped digest stays near the budget', clipped.length < 200 + 80, String(clipped.length))
  check('empty entries yield a placeholder', buildDigest([]).includes('没有可作为交接材料的对话消息'))
}

// 4. summarizeMaterials / prompt
{
  const materials = {
    intent: '维护 dsh-context-keeper 插件，加无噪声压缩',
    files: [{ path: 'plugin/index.mjs', count: 3 }, { path: 'src/noise.mjs', count: 1 }],
    commands: [{ cmd: 'npm test' }],
    errors: [{ tool: 'Bash', text: 'EPERM' }],
    earlyContext: '早前摘要',
    current: '收尾中',
    next: '跑测试',
  }
  const mats = summarizeMaterials(materials)
  check('summary includes the task intent', mats.includes('维护 dsh-context-keeper 插件'))
  check('summary lists files with counts', mats.includes('- plugin/index.mjs (×3)'))
  check('summary lists commands', mats.includes('- npm test'))
  check('summary lists errors', mats.includes('[Bash] EPERM'))

  const prompt = buildSmartHandoffPrompt({ materials, digest: '[#2] 助手:\n好的', targetChars: 1500 })
  check('prompt includes material summary', prompt.includes('维护 dsh-context-keeper 插件'))
  check('prompt includes digest', prompt.includes('[#2] 助手:'))
  check('prompt states the target length', prompt.includes('总长不超过 1500 字'))
  check('prompt asks for fixed headings', prompt.includes('### 关键决定与结论') && prompt.includes('### 下一步'))
  check('prompt forbids reasoning', !prompt.includes('SECRET-THOUGHT'))
}

// 5. insertSmartSection
{
  const pkg = [
    '# 交接包',
    '',
    '## 1. 要做的事',
    '...',
    '',
    '## 8. 全文归档',
    '...',
    '',
    '## 用法',
    '开新会话后第一条粘贴：`接着上次继续；详细交接见 C:\\h\\a.md，先读第 1、6 节。`',
    '',
  ].join('\n')
  const out = insertSmartSection(pkg, '### 任务与目标\n新会话要做的事', { model: 'deepseek-chat', seconds: 12.345, usage: { inputTokens: 100, outputTokens: 50 } })
  check('section 9 heading inserted', out.includes(SMART_SECTION_HEADING))
  check('section 9 comes before 用法', out.indexOf(SMART_SECTION_HEADING) < out.indexOf('## 用法'))
  check('model body inserted', out.includes('### 任务与目标\n新会话要做的事'))
  check('meta line records model and usage', out.includes('模型 deepseek-chat') && out.includes('输入 100 / 输出 50'))
  check('paste line mentions 1、6、9', out.includes('先读第 1、6、9 节'))
  check('section 8 untouched', out.includes('## 8. 全文归档'))
  check('package without 用法 still gets section', insertSmartSection('# 交接包\n', 'x').includes(SMART_SECTION_HEADING))
}

console.log(`\n${checks - failures}/${checks} checks passed`)
if (failures > 0) process.exitCode = 1
