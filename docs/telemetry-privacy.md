# DSH telemetry privacy

Merge `privacy` into `$DSH_HOME/gtrace.json` (default `~/.dsh/gtrace.json`) or
the user file selected by `DSH_OTEL_CONFIG_FILE`. Keep existing credentials
and endpoint settings. A project can add `.dsh/gtrace.json` under its working
directory. Restart DSH after changes. Each backend uses its startup policy,
including for queued work. SDK retries reuse filtered bytes. DSH session
history and independent exporters have separate settings.

**Version boundary.** The category selector, offline checker and optional
email, IPv4 and JWT rules require a build containing this change. Plugin
v0.1.10 supports category switches but rejects `rules[].category`.

## Replace only the matching digits

Save as `privacy-test.json`.

```json
{
  "privacy": {
    "agents": {
      "dsh": {
        "rules": [{
          "id": "test-number",
          "category": "userInput",
          "pattern": "\\b[0-9]{12}\\b",
          "action": "replace",
          "replacement": "[BANK_CARD]"
        }]
      }
    }
  }
}
```

In prompts, `number 123456789012` becomes `number [BANK_CARD]`. The rule leaves
16-digit numbers and the same digits in replies, commands and results intact.

## Check locally

From the installed plugin directory with dependencies installed (or after
`npm run build` in a checkout), pass one file or both in user/project order.

```sh
node dist/check-privacy.js ./privacy-test.json
node dist/check-privacy.js /path/to/user/gtrace.json /path/to/project/.dsh/gtrace.json
```

The checker reads only the supplied configuration files and validates all
Agent overrides without starting DSH or contacting a server. It fails for
missing files or no `privacy` section across the files. At runtime missing
files or sections contribute no overrides. Unreadable files, malformed JSON
and invalid policies disable content and findings. Indexes start at zero.
Agent indexes follow sorted keys within each file. Test with synthetic data
after validation to confirm a rule matches.

## Categories and paths

All switches default to on. Names are case-sensitive. Use these paths for
native telemetry 0.1.0-rc.7 and 0.2.1-rc.2.

| Category | Captured content and example paths |
| --- | --- |
| `userInput` | Prompt text at `gen_ai.input.messages.*.content.*.text` and `input_preview` |
| `assistantOutput` | Reply and reasoning text at `gen_ai.output.messages.*.parts.*.text` and `output_preview` |
| `toolArguments` | `gen_ai.tool.call.arguments`, including `.cmd` or `.command`, derived `tool_command`, `gen_ai.skill.path` and `gen_ai.skill.name` (aliases `skill.path`, `skill.name`) |
| `toolResults` | `gen_ai.tool.call.result.*.text`, including later model input copies |
| `systemInstructions` | Only system/developer messages already in normalized input. Native system events, request-header prompts and injected context are excluded. |
| `attachments` | Image or file references when present, e.g. `gen_ai.input.messages.*.content.*.attachment.attachmentId`. The plugin never opens files. The containing message or result must also be enabled. |

Use canonical tool paths for inline JSON arguments and history copies.
Malformed arguments receive text filtering only. Editing a preview or command
alone leaves its source intact. Paths use dot-separated labels or zero-based
indexes, up to 256 characters. Each `*` matches one segment.

`captureContent` precedence is Cordis, `DSH_OTEL_CAPTURE_CONTENT`, project,
user, then `preview`. Both `preview` and `full` filter before clipping to
`maxAttributeLength`. Preview also caps content at 1,024 characters.
`none` skips all content and findings. A disabled category skips its content
and risk checks. Session IDs, lengths, operation metadata and metrics remain.

## Shared rules and overrides

```json
{
  "privacy": {
    "defaults": {"rules": [{"id": "email-address", "enabled": true}]},
    "agents": {"dsh": {"categories": {"toolResults": false}}}
  }
}
```

Rules run in array order, starting with project then user `privacy.agents.dsh`,
then project and user `privacy.defaults`, then remaining built-ins. Reuse
an ID to override specific fields. Omitted switches and rule fields,
including `enabled` and `category`, are inherited.

New rules default to enabled. Supply a unique `id`, an `action` and at least
one of `category`, `fieldPath` or RE2 `pattern`. All selectors must match.
Omitting `category` keeps a rule applicable across sources. Without a pattern
the first matching whole-value rule wins. Patterns match original scalar
text in priority order. Earlier matches win overlaps, except any matching
pattern with `drop` removes the value.

- `mask` writes `[REDACTED]`. `replace` writes the literal `replacement`.
- `drop` removes the value. `keep` preserves the match. On containers it skips
  implicit credential masking below them. Explicit child rules still apply.

DSH masks credential keys, Bearer credentials and sk-/pk-/ak- tokens by
default. Extended credential checks can report without masking. Configure
`credential-key`, `credential-bearer`, `credential-token`, `credential-header`,
`credential-assignment`, `credential-private-key-block` or
`credential-private-key-remainder` explicitly to apply their actions.
Enable `phone-number`, `email-address`, `ipv4-address` or `credential-jwt`
by ID to opt in.

Add `riskType` for custom findings. IDs, risk types and path labels use
1–64 ASCII letters, digits, underscores or hyphens. Within scan limits,
detection precedes masking and clipping. `gtrace.risk.findings` holds up to
32 distinct findings per span without matched values.
