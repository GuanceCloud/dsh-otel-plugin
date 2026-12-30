import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DeepSeekHarnessOtelBackend from '../src/index.js'

const require = createRequire(import.meta.url)
const { version } = require('@deepseek-ai/dsh-session-telemetry/package.json') as { version: string }

// The wire checks only need length-delimited fields from the OTLP request.
function bytesFields(message: Buffer, number: number): Buffer[] {
  const fields: Buffer[] = []
  let offset = 0
  const varint = () => {
    let value = 0
    let shift = 0
    for (; offset < message.length && shift < 70; shift += 7) {
      const byte = message[offset++]!
      value += (byte & 0x7f) * 2 ** shift
      if ((byte & 0x80) === 0) return value
    }
    throw new Error('invalid protobuf varint')
  }
  while (offset < message.length) {
    const tag = varint()
    switch (tag & 7) {
      case 0: varint(); break
      case 1: offset += 8; break
      case 2: {
        const length = varint()
        if (tag >>> 3 === number) fields.push(message.subarray(offset, offset + length))
        offset += length
        break
      }
      case 5: offset += 4; break
      default: throw new Error('unexpected protobuf wire type')
    }
  }
  return fields
}

function decodeSpans(request: Buffer) {
  return bytesFields(request, 1)
    .flatMap(resource => bytesFields(resource, 2))
    .flatMap(scope => bytesFields(scope, 2))
    .map(span => ({
      traceId: bytesFields(span, 1)[0]?.toString('hex'),
      spanId: bytesFields(span, 2)[0]?.toString('hex'),
      parentId: bytesFields(span, 4)[0]?.toString('hex'),
      name: bytesFields(span, 5)[0]?.toString(),
      attributes: Object.fromEntries(bytesFields(span, 9).map(attribute => {
        const key = bytesFields(attribute, 1)[0]?.toString()
        const value = bytesFields(attribute, 2)[0]
        return [key, value && bytesFields(value, 1)[0]?.toString()]
      })),
    }))
}

describe(`native backend on DSH telemetry ${version}`, () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([false, true])('exports live native Trace and Metrics with privacy and retry enabled = %s', async (privateCapture) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-native-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('DSH_HOME', home)
    const fakeCredential = 'synthetic-private-credential'
    const fakePhone = '13800138000'
    const number = 'number 123456789012'
    const masked = 'number [BANK_CARD]'
    if (!privateCapture) {
      const guide = readFileSync(new URL('../docs/telemetry-privacy.md', import.meta.url), 'utf8')
      writeFileSync(join(home, 'gtrace.json'), guide.split('```json')[1]!.split('```')[0]!)
    } else {
      writeFileSync(join(home, 'gtrace.json'), JSON.stringify({
        privacy: {
          defaults: {
            categories: { userInput: false, assistantOutput: false, toolResults: false, systemInstructions: false },
            rules: [
              { id: 'phone-number', enabled: true },
              { id: 'skill', category: 'toolArguments', pattern: 'example', action: 'replace', replacement: 'filtered' },
              { id: 'test-credential', category: 'toolArguments', pattern: fakeCredential, action: 'replace', replacement: 'safe-replacement', riskType: 'credential' },
              { id: 'drop-internal-note', fieldPath: 'gen_ai.tool.call.arguments.internalNote', action: 'drop' },
            ],
          },
        },
      }))
    }
    const captures: Array<{ path: string; body: Buffer }> = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        captures.push({ path: request.url ?? '', body: Buffer.concat(chunks) })
        if (privateCapture && captures.filter(item => item.path === request.url).length === 1) {
          response.writeHead(503, { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' }).end()
          return
        }
        response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end()
      })
    })
    const ctx = new Context()
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('collector has no port')
      await ctx.plugin(SessionStore)
      await ctx.plugin(DeepSeekHarnessOtelBackend, {
        endpoint: `http://127.0.0.1:${address.port}`,
        tracePath: 'v1/traces', metricsPath: 'v1/metrics', exportTimeoutMs: 2500,
      })
      expect(ctx.sessionTelemetry.sharing).toBe('full')
      const session = ctx.sessions.create(SessionId('native-fixture'), { meta: {} })
      const usesSystemEvents = version.startsWith('0.2.')
      const filename = usesSystemEvents ? 'normal-turn-v0.2.jsonl' : 'normal-turn.jsonl'
      const records = readFileSync(new URL(`../fixtures/${filename}`, import.meta.url), 'utf8').trim().split('\n')
      for (const line of records) {
        const record = JSON.parse(line)
        const type = record.attributes['event.type']
        if (privateCapture && usesSystemEvents && type === 'user/message') {
          session.append('system/message' as never, {
            turn: 1, step: 1,
            message: {
              id: 'system-fixture', role: 'system', source: { kind: 'system-prompt' },
              content: [{ type: 'text', text: 'synth-wire-instructions' }],
            },
          } as never, { surfaceOp: 'append' } as never)
        }
        if (!privateCapture) {
          if (type === 'user/message') record.body.content[0].text = number + ' 1234567890123456'
          if (type === 'assistant/message' && record.body.step === 2) record.body.message.content[0].text = number
          if (type === 'tool/call') record.body.arguments = JSON.stringify({ cmd: number })
          if (type === 'tool/result') {
            const blocks = record.body.message.content
            const result = usesSystemEvents ? blocks : blocks[0].content
            result[0].text = number
          }
        }
        if (privateCapture && type === 'tool/call') {
          const args = JSON.parse(record.body.arguments)
          record.body.arguments = JSON.stringify({
            ...args, cmd: `inspect ${fakeCredential} ${fakePhone}`, internalNote: 'synth-wire-note',
          })
        }
        if (privateCapture && type === 'tool/result') {
          record.body.isError = true
          record.body.message.isError = true
          record.body.error = { code: 'E_FIXTURE', name: 'FixtureError', reason: 'synth-wire-error' }
        }
        if (privateCapture && !usesSystemEvents && type === 'request/header') {
          record.body.header.system = 'synth-wire-instructions'
        }
        if (type === 'turn/end') expect(captures).toHaveLength(0)
        const surface = ['user/message', 'assistant/message', 'tool/result'].includes(type)
        session.append(type, record.body, surface ? { surfaceOp: 'append' } : undefined)
      }
      await ctx.fiber.dispose()
      const trace = captures.find(item => item.path === '/v1/traces')?.body
      const metrics = captures.find(item => item.path === '/v1/metrics')?.body
      for (const name of ['invoke_agent', 'llm', 'tool:read', 'assistant']) {
        expect(trace?.includes(Buffer.from(name))).toBe(true)
      }
      expect(metrics?.includes(Buffer.from('gen_ai.workflow.duration'))).toBe(true)
      expect(metrics?.includes(Buffer.from('gen_ai.client.token.usage'))).toBe(true)
      if (!privateCapture) {
        const spans = decodeSpans(trace!)
        const root = spans.find(span => span.name === 'invoke_agent')!
        const calls = spans.filter(span => span.name === 'llm')
        const tool = spans.find(span => span.name === 'tool:read')!
        expect(root.attributes.input_preview).toBe(masked + ' 1234567890123456')
        expect(calls[0]?.attributes['gen_ai.input.messages']).toContain(masked)
        expect(root.attributes.output_preview).toBe(number)
        expect(tool.attributes.tool_command).toBe(JSON.stringify(number))
        expect(tool.attributes['gen_ai.tool.call.result']).toContain(number)
        expect(calls[1]?.attributes.input_preview).toContain(number)
        expect(metrics?.includes(Buffer.from(number))).toBe(false)
        return
      }
      for (const signal of ['/v1/traces', '/v1/metrics']) {
        const retries = captures.filter(item => item.path === signal)
        expect(retries).toHaveLength(2)
        expect(retries[1]?.body.equals(retries[0]!.body)).toBe(true)
      }
      for (const { body } of captures) {
        for (const raw of [fakeCredential, fakePhone, 'example', 'synth-wire-note', 'synth-wire-error',
          'synth-wire-instructions', 'Inspect the fixture', 'Done', 'fixture result']) {
          expect(body.includes(Buffer.from(raw))).toBe(false)
        }
      }
      const spans = decodeSpans(trace!)
      const root = spans.find(span => span.name === 'invoke_agent')!
      const tool = spans.find(span => span.name === 'tool:read')!
      expect(tool.parentId).toBe(root.spanId)
      expect(tool.traceId).toBe(root.traceId)
      expect(tool.attributes.tool_command).toBe('"inspect safe-replacement [REDACTED]"')
      expect(tool.attributes['error.type']).toBe('E_FIXTURE')
      expect(tool.attributes.status).toBe('error')
      expect(JSON.parse(tool.attributes['gtrace.risk.findings']!)).toEqual([
        { rule_id: 'phone-number', risk_type: 'phone-number', category: 'toolArguments',
          field_path: 'gen_ai.tool.call.arguments.*', trace_id: tool.traceId, span_id: tool.spanId },
        { rule_id: 'test-credential', risk_type: 'credential', category: 'toolArguments',
          field_path: 'gen_ai.tool.call.arguments.*', trace_id: tool.traceId, span_id: tool.spanId },
      ])
      expect(metrics?.includes(Buffer.from('gtrace.risk.findings'))).toBe(false)
      expect(metrics?.includes(Buffer.from('safe-replacement'))).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(home, { recursive: true, force: true })
    }
  })
})
