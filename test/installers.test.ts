import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')

function readScript(relativePath: string) {
  return readFileSync(join(root, relativePath), 'utf8')
}

describe('installer scripts', () => {
  it.skipIf(process.platform !== 'linux').each(['install.sh', 'install-release.sh'])('preserves the policy during upgrade with %s', (script) => {
    const temp = mkdtempSync(join(tmpdir(), 'dsh-upgrade-'))
    try {
      const bin = join(temp, 'bin')
      const dshHome = join(temp, 'dsh')
      mkdirSync(bin)
      mkdirSync(dshHome)
      const archive = join(temp, 'dsh-otel-plugin.tar.gz')
      const payload = 'synthetic installer fixture'
      writeFileSync(archive, payload)
      writeFileSync(`${archive}.sha256`, `${createHash('sha256').update(payload).digest('hex')}  dsh-otel-plugin.tar.gz\n`)
      const fixture = {
        enabled: false, captureContent: 'full',
        privacy: {
          defaults: { categories: { userInput: false, assistantOutput: false }, rules: [{ id: 'phone-number', enabled: true }] },
          agents: { dsh: { categories: { attachments: false } } },
        },
      }
      const configFile = join(dshHome, 'gtrace.json')
      writeFileSync(configFile, JSON.stringify(fixture))
      writeFileSync(join(bin, 'dsh'), '#!/bin/sh\ntest -f "$5"\n', { mode: 0o755 })
      writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      writeFileSync(join(bin, 'curl'), '#!/bin/sh\ncp "$TEST_ARCHIVE_DIR/${2##*/}" "$4"\n', { mode: 0o755 })
      const env = {
        PATH: `${bin}:${process.env.PATH}`, HOME: temp, DSH_HOME: dshHome,
        XDG_CONFIG_HOME: join(temp, 'config'), XDG_DATA_HOME: join(temp, 'data'),
        XDG_CACHE_HOME: join(temp, 'cache'), XDG_STATE_HOME: join(temp, 'state'),
        TMPDIR: temp, TEST_ARCHIVE_DIR: temp, OSS_ENDPOINT: 'https://example.test/agent_plugins',
      }
      const install = (args: string[]) => execFileSync('bash', [join(root, 'scripts', script), ...args], { env })
      install(['--endpoint', 'http://127.0.0.1:12345'])
      const upgraded = readFileSync(configFile, 'utf8')
      expect(JSON.parse(upgraded)).toMatchObject({ ...fixture, endpoint: 'http://127.0.0.1:12345' })
      install(['--no-config', '--endpoint', 'http://127.0.0.1:8080'])
      expect(readFileSync(configFile, 'utf8')).toBe(upgraded)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('keeps install.sh OSS-only and plugin-root aware', () => {
    const script = readScript('scripts/install.sh')
    expect(script).toContain('OSS_ENDPOINT="${OSS_ENDPOINT:-}"')
    expect(script).toContain('OSS_ENDPOINT is required for install.sh')
    expect(script).toContain('download_and_verify "${DOWNLOAD_BASE_URL%/}/${PLUGIN_NAME}.tar.gz"')
    expect(script).toContain('download_and_verify "${DOWNLOAD_BASE_URL%/}/${PLUGIN_NAME}-v${version}.tar.gz"')
    expect(script).toContain("key.toLowerCase() === 'to-headless'")
    expect(script).toContain("config.headers['To-Headless'] = 'true';")
    expect(script).not.toContain('https://github.com/${repo}/releases/latest/download')
  })

  it('keeps install-release.sh dual-mode for GitHub Release and OSS', () => {
    const script = readScript('scripts/install-release.sh')
    expect(script).toContain('OSS_ENDPOINT="${OSS_ENDPOINT:-}"')
    expect(script).toContain('optional OSS root endpoint')
    expect(script).toContain('DOWNLOAD_BASE_URL="$(resolve_download_base_url)"')
    expect(script).toContain('https://github.com/${repo}/releases/latest/download/${PLUGIN_NAME}.tar.gz')
    expect(script).toContain('https://github.com/${repo}/releases/download/v${version}/${PLUGIN_NAME}-v${version}.tar.gz')
    expect(script).toContain("key.toLowerCase() === 'to-headless'")
    expect(script).toContain("config.headers['To-Headless'] = 'true';")
  })

  it('keeps install-release.ps1 OSS-aware for connector downloads', () => {
    const script = readScript('scripts/install-release.ps1')
    expect(script).toContain('$OssEndpoint = if ($OssEndpoint) { $OssEndpoint } elseif ($env:OSS_ENDPOINT) { $env:OSS_ENDPOINT } else { "" }')
    expect(script).toContain('function Resolve-OssDownloadBase')
    expect(script).toContain('$Url = "$DownloadBase/$PluginName.tar.gz"')
    expect(script).toContain('$Url = "https://github.com/$Repository/releases/latest/download/$PluginName.tar.gz"')
    expect(script).toContain("Where-Object { $_.Name -ieq 'To-Headless' }")
    expect(script).toContain("Add-Member 'To-Headless' 'true'")
  })
})
