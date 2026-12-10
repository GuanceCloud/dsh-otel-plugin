# Configure DeepSeek Harness telemetry privacy

Add the following settings to `$DSH_HOME/gtrace.json`. When `DSH_HOME` is unset, use `~/.dsh/gtrace.json`. If your installation uses `DSH_OTEL_CONFIG_FILE`, use that file and keep the variable set when launching DSH. A project can add a policy in `.dsh/gtrace.json` in its working directory. Keep existing endpoint and authentication settings in the file, then restart DSH to load the policy.

This example turns off user input and assistant output, masks supported phone numbers in the tool content still being captured, and drops `internalNote` from tool arguments.

```json
{
  "captureContent": "preview",
  "privacy": {
    "defaults": {
      "categories": {
        "userInput": false,
        "assistantOutput": false
      },
      "rules": [
        { "id": "phone-number", "enabled": true },
        {
          "id": "drop-internal-note",
          "fieldPath": "gen_ai.tool.call.arguments.internalNote",
          "action": "drop"
        }
      ]
    }
  }
}
```

Set individual switches in `privacy.defaults.categories`. Omitted categories are enabled. `toolArguments` also controls commands and argument-derived Skill paths. `toolResults` also controls the result copies in later model calls. `attachments` controls DSH image and file blocks within captured messages and results. The plugin exports their filtered references without opening attachment files. `systemInstructions` controls system and developer messages if present in the normalized input. DSH's native system and developer events, legacy request-header prompts, and plugin-injected context are outside the plugin's capture surface.

The optional `privacy.agents.dsh` section accepts its own `categories` and `rules`. The plugin merges shared defaults from the user and project files, then applies the DSH overrides from the same files. Within each scope, the project settings take precedence. Rules are patched by ID, with higher-priority rules evaluated first.

The existing capture-mode precedence is Cordis configuration, `DSH_OTEL_CAPTURE_CONTENT`, project `gtrace.json`, user `gtrace.json`, then `preview`. `none` suppresses all captured content and findings. `preview` limits each content attribute to 1,024 characters or the configured `maxAttributeLength`, whichever is lower. `full` uses `maxAttributeLength`. An unreadable or invalid config suppresses content and findings while keeping telemetry metadata and metrics available.

## Rules and findings

- Use `fieldPath` for a dot-separated attribute or nested field, such as `gen_ai.tool.call.arguments.internalNote`. A `*` matches one segment, including an array index. Canonical tool argument and result paths also apply to their copies in model messages. Rules for derived fields use the exported attribute name, such as `tool_command`.
- Use `pattern` for an RE2-compatible expression. A rule with both selectors requires both to match. `keep` preserves the match, `mask` replaces it with `[REDACTED]`, `replace` uses a literal `replacement`, and `drop` omits the matched value. Derived previews and commands use the processed source values.
- The existing DSH credential-key, Bearer, and `sk-`/`pk-`/`ak-` masks apply by default. The `phone-number` rule is off until enabled. Built-in IDs also include `credential-key`, `credential-bearer`, `credential-token`, `credential-header`, `credential-assignment`, `credential-private-key-block`, and `credential-private-key-remainder`. Configure an ID to enable its full redaction behavior, override it, or disable it. Extended credential checks report findings by default and require an explicit rule entry to add redaction beyond the existing DSH masks.
- Set `riskType` to emit a finding for a custom rule. The plugin evaluates eligible content before redaction, within bounded depth, size, and item limits. A span can carry up to 32 deduplicated findings in the JSON attribute `gtrace.risk.findings`, subject to `maxAttributeLength`. Findings contain the rule ID, risk type, category, field path with nested segments replaced by `*`, and the exported trace/span IDs. They contain no matched values.

The installers preserve the policy during upgrades. `--no-config` leaves the file untouched. The policy applies to this plugin's OTLP export. DSH manages its own session history and native telemetry separately. OTLP retries reuse the processed payload. Guance ABA alerting from `gtrace.risk.findings` still requires platform-side validation.
