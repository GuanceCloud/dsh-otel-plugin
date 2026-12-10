import { RE2JS } from 're2js'

const categories = [
  'userInput', 'assistantOutput', 'toolArguments', 'toolResults', 'systemInstructions', 'attachments',
] as const

export type ContentCategory = typeof categories[number]
type Action = 'keep' | 'mask' | 'replace' | 'drop'

export interface PrivacyRule {
  id: string
  enabled: boolean
  path?: string[]
  pattern?: RE2JS
  defaultPattern?: RE2JS
  defaultDetectionOnly?: boolean
  privateKeyBoundary?: 'complete' | 'remainder'
  matchKey?: boolean
  action: Action
  replacement?: string
  preserveGroup?: string
  riskType?: string
  configured?: boolean
}

export interface PrivacyPolicy {
  closed?: boolean
  categories: Partial<Record<ContentCategory, boolean>>
  rules: readonly PrivacyRule[]
}

export const INVALID_PRIVACY = 'content capture disabled because the privacy policy is unavailable or invalid'
export const CLOSED_PRIVACY: PrivacyPolicy = { closed: true, categories: {}, rules: [] }

function credential(id: string, pattern: string, replacement?: string, preserveGroup?: string): PrivacyRule {
  return {
    id, enabled: true, pattern: RE2JS.compile(pattern), action: replacement ? 'replace' : 'mask',
    defaultDetectionOnly: true,
    riskType: 'credential', ...(replacement && { replacement }), ...(preserveGroup && { preserveGroup }),
  }
}

const builtins: readonly PrivacyRule[] = [
  { id: 'credential-key', enabled: true, matchKey: true, action: 'mask', riskType: 'credential' },
  {
    ...credential('credential-private-key-block', String.raw`(?is)-----BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----.*?-----END[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----`, '[REDACTED PRIVATE KEY]'),
    privateKeyBoundary: 'complete',
  },
  {
    ...credential('credential-private-key-remainder', String.raw`(?is)-----BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----.*`, '[REDACTED PRIVATE KEY]'),
    privateKeyBoundary: 'remainder',
  },
  credential('credential-header', String.raw`(?im)\b(authorization|cookie)\s*:\s*[^\r\n]+`, '[REDACTED]', ': '),
  credential('credential-assignment', String.raw`(?i)\b(password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)`, '[REDACTED]', '='),
  {
    ...credential('credential-bearer', String.raw`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`, 'Bearer [REDACTED]'),
    defaultDetectionOnly: false,
  },
  {
    ...credential('credential-token', String.raw`(?i)\b((?:sk|pk|ak)-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b`),
    defaultDetectionOnly: false,
    defaultPattern: RE2JS.compile(String.raw`\b(?:sk|pk|ak)-[A-Za-z0-9_-]{12,}`),
  },
  {
    id: 'phone-number', enabled: false, action: 'mask', riskType: 'phone-number',
    pattern: RE2JS.compile(String.raw`(?:\+86[ .-]?)?\b1[3-9][0-9]{9}\b|(?:\+?\b1[ .-])?(?:\([2-9][0-9]{2}\)[ .-]?|\b[2-9][0-9]{2}[ .-])[2-9][0-9]{2}[ .-][0-9]{4}\b`),
  },
]

export function validLabel(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}

function checkedObject(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_PRIVACY)
  const result = value as Record<string, unknown>
  if (Object.entries(result).some(([key, item]) => item === null || (keys && !keys.includes(key)))) {
    throw new Error(INVALID_PRIVACY)
  }
  return result
}

function optionalString(section: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = section[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max) throw new Error(INVALID_PRIVACY)
  return value
}

function updateRule(rule: PrivacyRule, raw: Record<string, unknown>): PrivacyRule {
  const { enabled, action } = raw
  const fieldPath = optionalString(raw, 'fieldPath', 256)
  const pattern = optionalString(raw, 'pattern', 2048)
  const replacement = optionalString(raw, 'replacement', 1024)
  const riskType = optionalString(raw, 'riskType', 64)
  if ((enabled !== undefined && typeof enabled !== 'boolean') ||
    (action !== undefined && action !== 'keep' && action !== 'mask' && action !== 'replace' && action !== 'drop') ||
    (riskType && !validLabel(riskType))) throw new Error(INVALID_PRIVACY)

  const updated = { ...rule, configured: true }
  if (enabled !== undefined) updated.enabled = enabled
  if (fieldPath !== undefined) {
    delete updated.path
    if (fieldPath) {
      updated.path = fieldPath.split('.')
      if (!updated.path.every(segment => segment === '*' || validLabel(segment))) throw new Error(INVALID_PRIVACY)
      delete updated.matchKey
    }
  }
  if (pattern !== undefined) {
    delete updated.pattern
    delete updated.matchKey
    delete updated.preserveGroup
    delete updated.privateKeyBoundary
    if (pattern) updated.pattern = RE2JS.compile(pattern)
  }
  if (action !== undefined) {
    if (action !== rule.action && rule.preserveGroup) delete updated.replacement
    if (action !== 'replace') delete updated.preserveGroup
    updated.action = action
  }
  if (replacement !== undefined) {
    delete updated.preserveGroup
    updated.replacement = replacement
  }
  if (riskType !== undefined) updated.riskType = riskType
  if (!updated.path && !updated.pattern && !updated.matchKey) throw new Error(INVALID_PRIVACY)
  return updated
}

function mergeSection(policy: PrivacyPolicy, value: unknown): PrivacyPolicy {
  const section = checkedObject(value, ['categories', 'rules'])
  const enabled = { ...policy.categories }
  if (section.categories !== undefined) {
    for (const [category, flag] of Object.entries(checkedObject(section.categories, categories))) {
      if (typeof flag !== 'boolean') throw new Error(INVALID_PRIVACY)
      enabled[category as ContentCategory] = flag
    }
  }
  if (section.rules === undefined) return { categories: enabled, rules: policy.rules }
  if (!Array.isArray(section.rules) || section.rules.length > 128) throw new Error(INVALID_PRIVACY)
  const rules = new Map<string, PrivacyRule>()
  const inherited = new Map(policy.rules.map(rule => [rule.id, rule]))
  for (const value of section.rules) {
    const raw = checkedObject(value, ['id', 'enabled', 'action', 'fieldPath', 'pattern', 'replacement', 'riskType'])
    const { id } = raw
    if (!validLabel(id) || rules.has(id)) throw new Error(INVALID_PRIVACY)
    const base = inherited.get(id)
    if (!base && raw.action === undefined) throw new Error(INVALID_PRIVACY)
    rules.set(id, updateRule(base ?? { id, enabled: true, action: 'keep' }, raw))
  }
  for (const rule of inherited.values()) if (!rules.has(rule.id)) rules.set(rule.id, rule)
  if (rules.size > 128) throw new Error(INVALID_PRIVACY)
  return { categories: enabled, rules: [...rules.values()] }
}

export function compilePrivacyPolicy(values: unknown[], agent: string): PrivacyPolicy {
  let policy: PrivacyPolicy = { categories: {}, rules: builtins }
  const overrides: Record<string, unknown>[] = []
  for (const value of values) {
    if (value === undefined) continue
    const file = checkedObject(value, ['defaults', 'agents'])
    if (file.defaults !== undefined) policy = mergeSection(policy, file.defaults)
    if (file.agents !== undefined) overrides.push(checkedObject(file.agents))
  }
  const effectiveAgents = new Map<string, PrivacyPolicy>()
  for (const agents of overrides) {
    for (const [name, section] of Object.entries(agents)) {
      effectiveAgents.set(name, mergeSection(effectiveAgents.get(name) ?? policy, section))
    }
  }
  policy = effectiveAgents.get(agent) ?? policy
  return { ...policy, rules: policy.rules.filter(rule => rule.enabled) }
}
