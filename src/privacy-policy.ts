import { RE2JS } from 're2js'

const categories = [
  'userInput', 'assistantOutput', 'toolArguments', 'toolResults', 'systemInstructions', 'attachments',
] as const

export type ContentCategory = typeof categories[number]
type Action = 'keep' | 'mask' | 'replace' | 'drop'

export interface PrivacyRule {
  id: string
  enabled: boolean
  category?: ContentCategory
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
  {
    id: 'email-address', enabled: false, action: 'mask', riskType: 'email-address',
    pattern: RE2JS.compile(String.raw`(?i)\b[A-Z0-9_%+.-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}\b`),
  },
  {
    id: 'ipv4-address', enabled: false, action: 'mask', riskType: 'ipv4-address',
    pattern: RE2JS.compile(String.raw`\b(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\b`),
  },
  {
    id: 'credential-jwt', enabled: false, action: 'mask', riskType: 'credential',
    pattern: RE2JS.compile(String.raw`\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}`),
  },
]

export function validLabel(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}

// Only fixed field names and numeric indexes may enter diagnostics.
export class PrivacyError extends Error {}

function invalid(path: string, hint: string): never {
  throw new PrivacyError(`${path}: ${hint}`)
}

function checkedObject(value: unknown, path: string, keys?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'expected an object')
  if (keys && Object.keys(value).some(key => !keys.includes(key))) invalid(path, 'unknown field')
  return value as Record<string, unknown>
}

function updateRule(rule: PrivacyRule, raw: Record<string, unknown>, path: string): PrivacyRule {
  function optionalString(key: string, max: number): string | undefined {
    const value = raw[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.length > max) invalid(`${path}.${key}`, `expected a string up to ${max} characters`)
    return value
  }
  const { enabled, action } = raw
  const category = optionalString('category', 64)
  const fieldPath = optionalString('fieldPath', 256)
  const pattern = optionalString('pattern', 2048)
  const replacement = optionalString('replacement', 1024)
  const riskType = optionalString('riskType', 64)
  if (enabled !== undefined && typeof enabled !== 'boolean') invalid(path + '.enabled', 'expected a boolean')
  if (action !== undefined && action !== 'keep' && action !== 'mask' && action !== 'replace' && action !== 'drop') {
    invalid(path + '.action', 'use keep, mask, replace or drop')
  }
  if (riskType && !validLabel(riskType)) invalid(path + '.riskType', 'invalid label')
  const updated = { ...rule, configured: true }
  if (category !== undefined) {
    const selected = categories.find(name => name === category)
    if (!selected) invalid(path + '.category', 'use ' + categories.join(', '))
    updated.category = selected
  }
  if (enabled !== undefined) updated.enabled = enabled
  if (fieldPath !== undefined) {
    delete updated.path
    if (fieldPath) {
      updated.path = fieldPath.split('.')
      if (!updated.path.every(segment => segment === '*' || validLabel(segment))) invalid(path + '.fieldPath', 'use dot-separated labels or *')
      delete updated.matchKey
    }
  }
  if (pattern !== undefined) {
    delete updated.pattern
    delete updated.matchKey
    delete updated.preserveGroup
    delete updated.privateKeyBoundary
    if (pattern) {
      try {
        updated.pattern = RE2JS.compile(pattern)
      } catch {
        invalid(path + '.pattern', 'invalid RE2 expression')
      }
    }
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
  if (!updated.category && !updated.path && !updated.pattern && !updated.matchKey) {
    invalid(path + '.selectors', 'supply category, fieldPath or pattern')
  }
  return updated
}

function mergeSection(policy: PrivacyPolicy, value: unknown, path: string): PrivacyPolicy {
  const section = checkedObject(value, path, ['categories', 'rules'])
  const enabled = { ...policy.categories }
  if (section.categories !== undefined) {
    for (const [category, flag] of Object.entries(checkedObject(section.categories, path + '.categories', categories))) {
      if (typeof flag !== 'boolean') invalid(path + '.categories.' + category, 'expected a boolean')
      enabled[category as ContentCategory] = flag
    }
  }
  if (section.rules === undefined) return { categories: enabled, rules: policy.rules }
  if (!Array.isArray(section.rules) || section.rules.length > 128) invalid(path + '.rules', 'expected an array of up to 128 rules')
  const rules = new Map<string, PrivacyRule>()
  const inherited = new Map(policy.rules.map(rule => [rule.id, rule]))
  for (const [index, value] of section.rules.entries()) {
    const location = `${path}.rules[${index}]`
    const raw = checkedObject(value, location, ['id', 'category', 'enabled', 'action', 'fieldPath', 'pattern', 'replacement', 'riskType'])
    const { id } = raw
    if (!validLabel(id) || rules.has(id)) invalid(location + '.id', 'invalid or duplicate label')
    const base = inherited.get(id)
    const rule = updateRule(base ?? { id, enabled: true, action: 'keep' }, raw, location)
    if (!base && raw.action === undefined) invalid(location + '.action', 'required unless inherited')
    rules.set(id, rule)
  }
  for (const rule of inherited.values()) if (!rules.has(rule.id)) rules.set(rule.id, rule)
  if (rules.size > 128) invalid(path + '.rules', 'too many merged rules')
  return { categories: enabled, rules: [...rules.values()] }
}

export function compilePrivacyPolicy(values: unknown[], agent: string): PrivacyPolicy {
  let policy: PrivacyPolicy = { categories: {}, rules: builtins }
  const overrides: { agents: Record<string, unknown>, path: string }[] = []
  for (const [index, value] of values.entries()) {
    if (value === undefined) continue
    const path = `config[${index}].privacy`
    const file = checkedObject(value, path, ['defaults', 'agents'])
    if (file.defaults !== undefined) policy = mergeSection(policy, file.defaults, path + '.defaults')
    if (file.agents !== undefined) overrides.push({
      agents: checkedObject(file.agents, path + '.agents'), path: path + '.agents',
    })
  }
  const effectiveAgents = new Map<string, PrivacyPolicy>()
  for (const { agents, path } of overrides) {
    for (const [index, name] of Object.keys(agents).sort().entries()) {
      effectiveAgents.set(name, mergeSection(effectiveAgents.get(name) ?? policy, agents[name], `${path}[${index}]`))
    }
  }
  policy = effectiveAgents.get(agent) ?? policy
  return { ...policy, rules: policy.rules.filter(rule => rule.enabled) }
}
