import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { SpanContent } from '../src/privacy.js'
import { compilePrivacyPolicy } from '../src/privacy-policy.js'
import { buildSpanModels } from '../src/spans.js'
import { loadFixture } from './helpers.js'

const input = 'synth-user-body'
const output = 'synth-assistant-body'
const phone = '13800138000'
const secret = 'test-private-value'
const result = 'synth-tool-result'
const path = '/fixture/skills/example/SKILL.md'
const attachment = 'synth-attachment-ref'
const attachmentFile = 'synth-file-ref'

function fixture() {
  const turn = loadFixture()
  const args = { path, cmd: `open ${secret} ${phone}`, internalNote: 'synth-internal-note' }
  const toolBlocks = [{ type: 'text', text: result }]
  turn.input = [{
    role: 'user', source: { kind: 'user' },
    content: [
      { type: 'text', text: input },
      { type: 'image', attachment: { id: attachment } },
      { type: 'file', attachment: { id: attachmentFile } },
    ],
  }]
  turn.inputText = input
  turn.llmCalls[0]!.input = turn.input
  turn.llmCalls[1]!.input = [{ role: 'tool', content: toolBlocks, tool_call_id: 'call-1' }]
  turn.toolCalls[0]!.arguments = args
  turn.toolCalls[0]!.result = toolBlocks
  turn.toolCalls[0]!.reason = 'synth-tool-reason'
  const toolCall = { type: 'tool-call', id: 'call-1', name: 'read', arguments: JSON.stringify(args) }
  turn.llmCalls[0]!.output = turn.assistantOutputs[0]!.content = [toolCall]
  turn.llmCalls[1]!.output = turn.assistantOutputs[1]!.content = [{ type: 'text', text: output }]
  turn.llmCalls[1]!.outputText = turn.assistantOutputs[1]!.text = output
  return turn
}

const defaultConfig = resolveConfig({ captureContent: 'full' }, {}, { home: '/nonexistent', cwd: '/nonexistent' })

describe('DSH privacy', () => {
  it.each([
    [{ userInput: false, toolArguments: false, attachments: false },
      [input, secret, phone, 'synth-internal-note', path, attachment], [output, result]],
    [{ assistantOutput: false, toolResults: false, attachments: false },
      [output, result, attachment, 'synth-tool-reason'], [input, secret, phone, path]],
  ])('gates structured copies, previews, and history with %j', (categories, absent, present) => {
    const privacy = compilePrivacyPolicy([{ defaults: { categories } }], 'dsh')
    const spans = buildSpanModels(fixture(), { ...defaultConfig, privacy })
    const payload = JSON.stringify(spans)
    for (const value of absent) expect(payload).not.toContain(value)
    for (const value of present) expect(payload).toContain(value)
    expect(spans.find(span => span.kind === 'skill')).toMatchObject({ name: categories.toolArguments === false ? 'skill:unknown' : 'skill:example', parentId: 'tool:call-1' })
    expect(spans[0]?.attributes).toMatchObject({
      input_length: input.length, output_length: output.length, 'gen_ai.usage.input_tokens': 45,
    })
    if (categories.toolArguments === false) expect(spans[3]?.attributes.tool_command).toBeUndefined()
    if (categories.toolResults === false) expect(spans[2]?.attributes.input_preview).toBeUndefined()
  })

  it('applies canonical tool paths to inline JSON and derives commands from the edited value', () => {
    const privacy = compilePrivacyPolicy([{ defaults: { rules: [
      { id: 'phone-number', enabled: true },
      { id: 'note', fieldPath: 'gen_ai.tool.call.arguments.internalNote', action: 'drop' },
      { id: 'path', fieldPath: 'gen_ai.tool.call.arguments.path', action: 'drop' },
      { id: 'credential-test', pattern: '(?i)test-private', action: 'replace', replacement: '$1-safe', riskType: 'custom' },
      { id: 'non-idempotent', pattern: 'value', action: 'replace', replacement: 'new-value' },
    ] } }], 'dsh')
    const spans = buildSpanModels(fixture(), { ...defaultConfig, privacy })
    const payload = JSON.stringify(spans)
    for (const value of [secret, phone, 'synth-internal-note', path, 'new-new-value']) expect(payload).not.toContain(value)
    expect(spans).toHaveLength(7)
    expect(spans[3]?.attributes.tool_command).toBe(JSON.stringify('open $1-safe-new-value [REDACTED]'))
    expect(spans[3]?.findings).toEqual([
      { rule_id: 'phone-number', risk_type: 'phone-number', category: 'toolArguments', field_path: 'gen_ai.tool.call.arguments.*' },
      { rule_id: 'credential-test', risk_type: 'custom', category: 'toolArguments', field_path: 'gen_ai.tool.call.arguments.*' },
    ])
  })

  it('supports keep, pattern drop, rule override by ID, and pre-redaction bounded findings', () => {
    const privacy = compilePrivacyPolicy([{ defaults: { rules: [
      { id: 'keep', fieldPath: 'gen_ai.tool.call.arguments.password', action: 'keep' },
      { id: 'drop', pattern: 'DROP-ME', action: 'drop' },
      { id: 'phone-number', enabled: true },
      ...Array.from({ length: 40 }, (_, index) =>
        ({ id: `risk-${index}`, pattern: 'long-match', action: 'mask', riskType: 'synthetic' })),
    ] }, agents: { dsh: { rules: [{ id: 'phone-number', enabled: false }] } } }], 'dsh')
    const content = new SpanContent(privacy, 'preview', 4096)
    const args = content.capture('toolArguments', 'gen_ai.tool.call.arguments', {
      password: 'kept-by-user', privateGuide: 'DROP-ME',
      [secret]: `${'x'.repeat(2000)} long-match`, phone,
    })
    expect(args).toMatchObject({ password: 'kept-by-user', phone })
    expect(args).not.toHaveProperty('privateGuide')
    expect(content.risks).toHaveLength(32)
    expect(JSON.stringify(content.risks)).not.toContain(secret)
    expect(content.risks).toContainEqual({
      rule_id: 'credential-key', risk_type: 'credential', category: 'toolArguments',
      field_path: 'gen_ai.tool.call.arguments.*',
    })
  })

  it('preserves legacy credential masks and makes additional credential masks opt-in', () => {
    const field = 'gen_ai.tool.call.arguments'
    const fake = {
      header: 'authorization: Basic synthetic-header-value',
      command: 'x sk-fixture1234567890 Bearer synthetic-bearer-token',
    }
    const defaults = new SpanContent(compilePrivacyPolicy([], 'dsh'), 'full', 4096)
    expect(defaults.capture('toolArguments', field, fake)).toEqual({
      header: fake.header, command: 'x [REDACTED] Bearer [REDACTED]',
    })
    expect(defaults.risks.some(finding => finding.rule_id === 'credential-header')).toBe(true)
    const privacy = compilePrivacyPolicy([{ defaults: { rules: [
      { id: 'credential-header', enabled: true },
      { id: 'empty-keep', pattern: '(?:)', action: 'keep' },
    ] } }], 'dsh')
    const optedIn = new SpanContent(privacy, 'full', 4096)
    expect(optedIn.capture('toolArguments', field, fake)).toEqual({
      header: 'authorization: [REDACTED]', command: 'x [REDACTED] Bearer [REDACTED]',
    })
  })

  it('filters attachment references and instructions by their own category', () => {
    const turn = fixture()
    turn.llmCalls[0]!.input = [{ role: 'system', content: [{ type: 'text', text: 'synth-system-instructions' }] }, ...turn.input]
    const unfiltered = JSON.stringify(buildSpanModels(turn, defaultConfig))
    expect(unfiltered).toContain('synth-system-instructions')
    expect(unfiltered).toContain(attachment)
    expect(unfiltered).toContain(attachmentFile)
    const privacy = compilePrivacyPolicy([{ defaults: { categories: { attachments: false, systemInstructions: false } } }], 'dsh')
    const filtered = JSON.stringify(buildSpanModels(turn, { ...defaultConfig, privacy }))
    expect(filtered).toContain(input)
    expect(filtered).not.toContain('synth-system-instructions')
    expect(filtered).not.toContain(attachment)
    expect(filtered).not.toContain(attachmentFile)
  })

  it('skips category-wide rule findings when every captured value in that category is disabled', () => {
    const privacy = compilePrivacyPolicy([{ defaults: {
      categories: { userInput: false, assistantOutput: false, toolResults: false },
      rules: [
        { id: 'input', fieldPath: 'gen_ai.input.messages', action: 'mask', riskType: 'marked' },
        { id: 'output', fieldPath: 'gen_ai.output.messages', action: 'mask', riskType: 'marked' },
      ],
    } }], 'dsh')
    expect(buildSpanModels(fixture(), { ...defaultConfig, privacy }).every(span => !span.findings?.length)).toBe(true)
  })

  it('layers file policies, validates the project policy, and keeps the legacy capture-mode precedence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-policy-'))
    try {
      const global = join(directory, 'installed-gtrace.json')
      const project = join(directory, '.dsh', 'gtrace.json')
      mkdirSync(join(directory, '.dsh'))
      writeFileSync(global, JSON.stringify({
        captureContent: 'full',
        privacy: { defaults: { categories: { userInput: false } } },
      }))
      writeFileSync(project, JSON.stringify({
        privacy: {
          defaults: { categories: { toolResults: false } },
          agents: { dsh: { categories: { assistantOutput: false } } },
        },
      }))
      const env = { DSH_OTEL_CONFIG_FILE: global, DSH_OTEL_CAPTURE_CONTENT: 'preview' }
      const context = { home: directory, cwd: directory }
      const config = resolveConfig({}, env, context)
      expect(config.captureContent).toBe('preview')
      expect(config.configSourceFiles).toEqual([global, project])
      expect(config.privacy?.categories).toEqual({ userInput: false, toolResults: false, assistantOutput: false })
      const none = resolveConfig({ captureContent: 'none' }, env, context)
      expect(buildSpanModels(fixture(), none).every(span => !span.findings?.length)).toBe(true)
      writeFileSync(project, JSON.stringify({ privacy: { defaults: { rules: [
        { id: 'bad', pattern: `(${secret}`, action: 'mask' },
      ] } } }))
      const invalid = resolveConfig({}, env, context)
      expect(invalid.privacy?.closed).toBe(true)
      expect(invalid.configSourceWarnings).toHaveLength(1)
      expect(invalid.configSourceWarnings.join()).not.toContain(secret)
      expect(JSON.stringify(buildSpanModels(fixture(), invalid))).not.toContain(result)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('category selectors', () => {
  const examples = [...readFileSync(new URL('../docs/telemetry-privacy.md', import.meta.url), 'utf8')
    .matchAll(/```json\n([\s\S]+?)\n```/g)].map(match => JSON.parse(match[1]!).privacy)
  const number = 'number 123456789012'
  const masked = 'number [BANK_CARD]'

  it.each(['preview', 'full', 'none'] as const)('uses the documented DSH policy in %s', mode => {
    const privacy = compilePrivacyPolicy([examples[0]], 'dsh')
    const content = new SpanContent(privacy, mode, 4096)
    for (const category of ['userInput', 'assistantOutput', 'toolArguments', 'toolResults', 'attachments', 'systemInstructions'] as const) {
      expect(content.capture(category, 'field', number)).toBe(mode === 'none' ? undefined : category === 'userInput' ? masked : number)
    }
    expect(content.capture('userInput', 'field', number + '3456')).toBe(mode === 'none' ? undefined : number + '3456')
    const turn = fixture()
    turn.input = [{ role: 'user', content: [{ type: 'text', text: number }] }]
    turn.llmCalls[0]!.input = turn.input
    const spans = buildSpanModels(turn, { ...defaultConfig, privacy, captureContent: mode })
    expect(JSON.stringify(spans)).not.toContain(number)
    if (mode === 'none') {
      expect(JSON.stringify(spans)).not.toContain('example')
      expect(spans.every(span => !span.findings?.length)).toBe(true)
    } else {
      expect(spans[0]?.attributes.input_preview).toBe(masked)
      expect(spans[1]?.attributes.input_preview).toContain(masked)
    }
  })

  it('rebuilds with changed settings and applies opt-in rules only when enabled', () => {
    const turn = fixture()
    const raw = 'a@example.test 192.0.2.1 eyJabc.eyJdef.abcdefgh'
    turn.toolCalls[0]!.arguments = { command: raw }
    const before = buildSpanModels(turn, defaultConfig)
    expect(before[3]?.attributes.tool_command).toContain(raw)
    const privacy = compilePrivacyPolicy([examples[1], { defaults: { rules: [
      { id: 'ipv4-address', enabled: true }, { id: 'credential-jwt', enabled: true },
    ] } }], 'dsh')
    const after = buildSpanModels(turn, { ...defaultConfig, privacy })
    expect(after[3]?.attributes.tool_command).toBe('"[REDACTED] [REDACTED] [REDACTED]"')
    expect(JSON.stringify(after)).not.toContain(result)
    expect(buildSpanModels(turn, defaultConfig)).toEqual(before)
  })

  it('preserves category and enabled across layers and requires all three selectors', () => {
    const privacy = compilePrivacyPolicy([
      { defaults: { rules: [{ id: 'n', enabled: false, category: 'userInput', pattern: '123', action: 'mask' }] },
        agents: { dsh: { rules: [{ id: 'n', fieldPath: 'x.*.text', action: 'replace', replacement: '$1' }] } } },
      { defaults: { rules: [{ id: 'n', replacement: 'ignored' }] }, agents: { dsh: { rules: [{ id: 'n', enabled: true }] } } },
    ], 'dsh')
    const content = new SpanContent(privacy, 'full', 4096)
    expect(content.capture('userInput', 'x.0.text', number)).toBe('number $1456789012')
    expect(content.capture('userInput', 'x.0.other', number)).toBe(number)
    expect(content.capture('toolArguments', 'x.0.text', number)).toBe(number)
    expect(content.capture('userInput', 'x.0.text', 'xyz')).toBe('xyz')
    const disabled = compilePrivacyPolicy([{ defaults: { rules: [{ id: 'phone-number', category: 'userInput' }] } }], 'dsh')
    expect(new SpanContent(disabled, 'full', 100).capture('userInput', 'x', phone)).toBe(phone)
  })

  it('applies a category-only rule to scalar messages and inherits a changed category by ID', () => {
    const privacy = compilePrivacyPolicy([{
      defaults: { rules: [{ id: 'omit', category: 'assistantOutput', action: 'drop' }] },
      agents: { dsh: { rules: [{ id: 'omit', category: 'userInput' }] } },
    }], 'dsh')
    const content = new SpanContent(privacy, 'preview', 4096)
    expect(content.history([number, { role: 'assistant', content: 'reply' }]).value)
      .toEqual([{ role: 'assistant', content: 'reply' }])
    expect(content.capture('userInput', 'prompt', number)).toBeUndefined()
  })

  it('keeps mixed history, preview aliases, attachment and tool result copies distinct', () => {
    const privacy = compilePrivacyPolicy([{ defaults: { rules: [
      { id: 'user', category: 'userInput', pattern: '123', action: 'replace', replacement: '123-safe' },
      { id: 'assistant', category: 'assistantOutput', action: 'drop' },
      { id: 'preview', category: 'toolResults', fieldPath: 'input_preview', pattern: '123', action: 'mask', riskType: 'test' },
      { id: 'file', category: 'attachments', pattern: '123', action: 'replace', replacement: 'image-safe' },
      { id: 'result', category: 'toolResults', fieldPath: 'gen_ai.tool.call.result.*.text', pattern: '456', action: 'replace', replacement: 'ok' },
    ] } }], 'dsh')
    const turn = fixture()
    const blocks = [{ type: 'text', text: '123 456' }, { type: 'image', attachment: { attachmentId: '123' } }]
    turn.toolCalls[0]!.result = blocks
    turn.llmCalls[1]!.input = [
      { role: 'user', content: [{ type: 'text', text: '123' }] },
      { role: 'assistant', parts: [
        { type: 'text', text: 'omit-me' }, { type: 'tool-call', arguments: '123' },
      ] },
      { role: 'tool', content: blocks },
    ]
    const spans = buildSpanModels(turn, { ...defaultConfig, privacy })
    const llm = spans[2]!
    expect(llm.attributes.input_preview).toContain('123-safe"')
    expect(llm.attributes.input_preview).toContain('[REDACTED] ok')
    expect(llm.attributes.input_preview).toContain('image-safe')
    expect(llm.attributes.input_preview).toContain('"arguments":"123"')
    expect(llm.attributes['gen_ai.input.messages']).toContain('123 ok')
    expect(spans[3]?.attributes['gen_ai.tool.call.result']).toContain('123 ok')
    expect(JSON.stringify(spans)).not.toContain('omit-me')
    expect(llm.findings).toEqual([{ rule_id: 'preview', category: 'toolResults', risk_type: 'test', field_path: 'input_preview' }])
  })

  it('filters before clipping and does not reuse raw Skill names or command values', () => {
    const turn = fixture()
    turn.toolCalls[0]!.arguments = { path, cmd: 'x'.repeat(120) + ' sensitive-boundary' }
    const privacy = compilePrivacyPolicy([{ defaults: { rules: [
      { id: 'skill', category: 'toolArguments', pattern: 'example', action: 'replace', replacement: 'safe' },
      { id: 'command', category: 'toolArguments', fieldPath: 'tool_command', pattern: 'sensitive-boundary', action: 'drop' },
    ] } }], 'dsh')
    const spans = buildSpanModels(turn, { ...defaultConfig, privacy, captureContent: 'preview', maxAttributeLength: 128 })
    expect(spans[3]?.attributes.tool_command).toBeUndefined()
    expect(spans[4]?.name).toBe('skill:safe')
    expect(JSON.stringify(spans)).not.toContain('example')
  })

  it.each([{ category: 'UserInput' }, { category: null }, { category: ['userInput'] }, { pattern: '[PRIVATE' }])(
    'fails closed with a safe indexed diagnostic for %j', invalid => {
      const dir = mkdtempSync(join(tmpdir(), 'dsh-private-'))
      try {
        const file = join(dir, 'PRIVATE.json')
        writeFileSync(file, JSON.stringify({ token: 'PRIVATE', privacy: { agents: { PRIVATE: { rules: [
          { id: 'PRIVATE', action: 'mask', ...invalid },
        ] } } } }))
        const config = resolveConfig({}, { DSH_OTEL_CONFIG_FILE: file }, { cwd: dir })
        expect(config.configSourceWarnings.join()).toContain('privacy.agents[0].rules[0].' + Object.keys(invalid)[0])
        expect(config.configSourceWarnings.join()).not.toContain('PRIVATE')
        const spans = buildSpanModels(fixture(), config)
        expect(spans.every(span => !span.findings?.length)).toBe(true)
        for (const value of [input, output, result, secret, 'example']) expect(JSON.stringify(spans)).not.toContain(value)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
})
