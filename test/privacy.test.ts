import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
    expect(spans.find(span => span.kind === 'skill')).toMatchObject({ name: 'skill:example', parentId: 'tool:call-1' })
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
