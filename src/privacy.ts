import type { ContentCaptureMode } from './config.js'
import type { ContentCategory, PrivacyPolicy, PrivacyRule } from './privacy-policy.js'

const MASKED = '[REDACTED]'
const MAX_FINDINGS = 32
const MAX_DEPTH = 8
const MAX_ITEMS = 100
const MAX_SCAN_CHARS = 100_000
const SECRET_KEY = /authorization|cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|credential/i
const ACCESS_KEY = /access[-_]?key/i

const TOOL_ARGUMENTS = 'gen_ai.tool.call.arguments'
const TOOL_RESULT = 'gen_ai.tool.call.result'

export interface Finding {
  rule_id: string
  risk_type: string
  category: ContentCategory
  field_path: string
}

type Shape = 'plain' | 'history' | 'messages' | 'message' | 'parts' | 'part' | 'result'
type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
}

function messageCategory(value: unknown, fallback: ContentCategory): ContentCategory {
  const message = object(value)
  if (message?.role === 'tool' || object(message?.source)?.kind === 'tool') return 'toolResults'
  if (message?.role === 'assistant') return 'assistantOutput'
  if (message?.role === 'system' || message?.role === 'developer') return 'systemInstructions'
  return fallback
}

function safePath(root: string, depth: number): string {
  return root + '.*'.repeat(depth)
}

interface Location {
  path: string[]
  canonical?: string[]
  findingRoot: string
  findingDepth: number
  category: ContentCategory
  shape: Shape
  json?: boolean
}

function childLocation(parent: Location, key: string, shape: Shape): Location {
  return {
    path: [...parent.path, key],
    ...(parent.canonical && { canonical: [...parent.canonical, key] }),
    findingRoot: parent.findingRoot,
    findingDepth: parent.findingDepth + 1,
    category: parent.category,
    shape,
  }
}

function classify(parent: Location, key: string, value: unknown): Location {
  let shape: Shape = 'plain'
  if (parent.shape === 'messages' || parent.shape === 'history') shape = 'message'
  else if (parent.shape === 'parts' || parent.shape === 'result' && /^\d+$/.test(key)) shape = 'part'
  else if ((parent.shape === 'message' || parent.shape === 'part') &&
    (key === 'content' || key === 'parts') && Array.isArray(value)) shape = 'parts'
  const child = childLocation(parent, key, shape)
  if (shape === 'message') child.category = messageCategory(value, parent.category)
  const partType = shape === 'part' ? object(value)?.type : undefined
  if ((partType === 'image' || partType === 'file') ||
    ((parent.shape === 'message' || parent.shape === 'part') && (key === 'attachment' || key === 'attachments'))) {
    child.category = 'attachments'
  }
  return child
}

function matchesPath(pattern: string[], path: string[]): boolean {
  return pattern.length === path.length && pattern.every((segment, index) => segment === '*' || segment === path[index])
}

function replacement(rule: PrivacyRule): string {
  return rule.action === 'mask' ? MASKED : rule.replacement ?? ''
}

interface TextEdit {
  start: number
  end: number
  value: string
}

function renderEdits(text: string, edits: TextEdit[], limit: number): string {
  let output = ''
  let end = 0
  for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (edit.start < end) continue
    output += text.slice(end, edit.start) + edit.value
    if (output.length > limit) return clip(output, limit)
    end = edit.end
  }
  return clip(output + text.slice(end), limit)
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 14)) + '...[truncated]'
}

/** A span's capture context. Only its sanitized values reach span attributes and the SDK queues. */
export class SpanContent {
  private readonly limit: number
  private readonly findings = new Map<string, Finding>()
  private nodes = 0
  private remainingChars = MAX_SCAN_CHARS * 4

  constructor(private readonly policy: PrivacyPolicy, private readonly mode: ContentCaptureMode, maxLength: number) {
    this.limit = mode === 'preview' ? Math.min(1024, maxLength) : maxLength
  }

  allows(category: ContentCategory): boolean {
    return this.mode !== 'none' && !this.policy.closed && this.policy.categories[category] !== false
  }

  get risks(): Finding[] {
    return [...this.findings.values()]
  }

  historyCategory(messages: unknown[]): ContentCategory | undefined {
    if (messages.length === 0) return this.allows('userInput') ? 'userInput' : undefined
    return messages.slice(0, MAX_ITEMS).map(message => messageCategory(message, 'userInput'))
      .find(category => this.allows(category))
  }

  capture(category: ContentCategory, field: string, value: unknown, shape: Shape = 'plain'): unknown {
    const loc: Location = { category, path: field.split('.'), findingRoot: field, findingDepth: 0, shape }
    if (category === 'toolArguments' && field === TOOL_ARGUMENTS) loc.json = true
    return this.walk(value, '', loc, 0)
  }

  /** A derived attribute can have its own field-specific rules. General rules ran on the source. */
  derived(category: ContentCategory, field: string, value: unknown, alias?: string): unknown {
    const loc: Location = {
      category, path: field.split('.'), findingRoot: field, findingDepth: 0, shape: 'plain',
      ...(alias && { canonical: alias.split('.') }),
    }
    return this.walk(value, '', loc, 0, false, true)
  }

  serialize(value: unknown): string | undefined {
    return value === undefined ? undefined : clip(JSON.stringify(value), this.limit)
  }

  private addFinding(rule: PrivacyRule, loc: Location): void {
    if (!rule.riskType || this.findings.size >= MAX_FINDINGS) return
    const field = safePath(loc.findingRoot, loc.findingDepth)
    const finding = { rule_id: rule.id, risk_type: rule.riskType, category: loc.category, field_path: field }
    this.findings.set(JSON.stringify(finding), finding)
  }

  private matchingRules(key: string, loc: Location, scoped: boolean): PrivacyRule[] {
    return this.policy.rules.filter(rule =>
      (!scoped || rule.path) &&
      (!rule.matchKey || SECRET_KEY.test(key) || ACCESS_KEY.test(key)) &&
      (!rule.path || matchesPath(rule.path, loc.path) || loc.canonical && matchesPath(rule.path, loc.canonical)),
    )
  }

  private walk(value: unknown, key: string, loc: Location, depth: number, legacy = true, scoped = false): unknown {
    // LLM input can mix roles. The collection gate is applied to each message in that history.
    const category = loc.shape === 'history' && Array.isArray(value)
      ? this.historyCategory(value)
      : this.allows(loc.category) ? loc.category : undefined
    if (!category || value === undefined) return undefined
    const ruleLocation = category === loc.category ? loc : { ...loc, category }
    if (++this.nodes > 4096 || depth > MAX_DEPTH) return '[truncated-depth]'

    let structuredText = false
    if (typeof value === 'string') {
      if (value.length > MAX_SCAN_CHARS || (this.remainingChars -= value.length) < 0) return '[truncated-content]'
      if (loc.json && /^\s*[\[{]/.test(value)) {
        try {
          value = JSON.parse(value)
          structuredText = true
        } catch {
          // Malformed JSON still receives text redaction.
        }
      }
    }

    const rules = this.matchingRules(key, loc, scoped)
    for (const rule of rules) if (!rule.pattern) this.addFinding(rule, ruleLocation)
    const whole = rules.find(rule => rule.configured && !rule.pattern)
    const implicitKey = SECRET_KEY.test(key)
    let result: unknown
    if (Array.isArray(value)) {
      result = value.slice(0, MAX_ITEMS).flatMap((item, index) => {
        const child = this.walk(item, '', classify(loc, String(index), item), depth + 1, legacy && whole?.action !== 'keep', scoped)
        return child === undefined ? [] : [child]
      })
    } else if (object(value)) {
      const children: Array<[string, unknown]> = []
      for (const [property, item] of Object.entries(value as JsonObject).slice(0, MAX_ITEMS)) {
        let child = classify(loc, property, item)
        const type = (value as JsonObject).type
        const toolArgs = loc.shape === 'part' && type === 'tool-call' && property === 'arguments'
        const toolResult = (loc.shape === 'part' && type === 'tool-result' || loc.shape === 'message' &&
          loc.category === 'toolResults') && (property === 'content' || property === 'parts')
        if (toolArgs || toolResult) {
          const field = toolArgs ? TOOL_ARGUMENTS : TOOL_RESULT
          child = {
            ...child, category: toolArgs ? 'toolArguments' : 'toolResults',
            canonical: field.split('.'), findingRoot: field, findingDepth: 0,
            shape: toolArgs ? 'plain' : 'result', json: toolArgs,
          }
        }
        const captured = this.walk(item, property, child, depth + 1, legacy && whole?.action !== 'keep', scoped)
        if (captured !== undefined) children.push([property, captured])
      }
      result = Object.fromEntries(children)
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      result = this.renderText(value, rules, ruleLocation, implicitKey && legacy, legacy, whole)
    } else if (value === null) {
      result = null
    }
    if (whole && whole.action !== 'keep') return whole.action === 'drop' ? undefined : clip(replacement(whole), this.limit)
    if (legacy && !whole && implicitKey && rules.some(rule => !rule.configured && rule.matchKey) && typeof value === 'object') {
      return MASKED
    }
    return structuredText && result !== undefined ? clip(JSON.stringify(result), this.limit) : result
  }

  private renderText(
    value: string | number | boolean,
    rules: PrivacyRule[],
    loc: Location,
    implicitKey: boolean,
    legacy: boolean,
    whole?: PrivacyRule,
  ): unknown {
    const text = String(value)
    const edits: TextEdit[] = []
    const insertions = new Set<number>()
    let claimed: Uint8Array | undefined
    let drop = false
    let completeKeyEnd = 0
    for (const rule of rules) {
      if (rule.pattern && rule.pattern.test(text)) this.addFinding(rule, loc)
      if (whole || !rule.configured && (!legacy || rule.defaultDetectionOnly)) continue
      if (!rule.pattern && !(implicitKey && rule.matchKey)) continue
      const matcher = (rule.configured ? rule.pattern : rule.defaultPattern ?? rule.pattern)?.matcher(text)
      const startAt = rule.privateKeyBoundary === 'remainder' ? completeKeyEnd : 0
      if (matcher && !matcher.find(startAt)) continue
      if (rule.action === 'drop') {
        drop = true
        continue
      }
      claimed ??= new Uint8Array(text.length + 1)
      do {
        const start = matcher?.start() ?? 0
        const end = matcher?.end() ?? text.length
        if (rule.privateKeyBoundary === 'complete') completeKeyEnd = end
        if (start === end && matcher) {
          if (rule.action !== 'keep' && !claimed[start] && !insertions.has(start)) {
            insertions.add(start)
            edits.push({ start, end, value: replacement(rule) })
          }
          continue
        }
        const overlap = claimed.subarray(start, end).includes(1)
        if (!overlap) {
          const prefix = rule.preserveGroup ? (matcher?.group(1) ?? '') + rule.preserveGroup : ''
          const value = rule.action === 'keep' ? text.slice(start, end) : prefix + replacement(rule)
          edits.push({ start, end, value })
          claimed.fill(1, start, end)
        } else if (!rule.configured) {
          // Preserve priority while removing any unmatched remainder of a legacy credential.
          let cursor = start
          while (cursor < end) {
            if (claimed[cursor]) {
              cursor++
              continue
            }
            const first = cursor
            while (cursor < end && !claimed[cursor]) cursor++
            edits.push({ start: first, end: cursor, value: MASKED })
            claimed.fill(1, first, cursor)
          }
        }
      } while (matcher?.find())
    }
    if (drop) return undefined
    if (!edits.length) return typeof value === 'string' ? clip(value, this.limit) : value
    return renderEdits(text, edits, this.limit)
  }
}
