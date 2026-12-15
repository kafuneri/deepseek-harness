import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  MAKERS_MODELS,
  buildPersonaText,
  ensureMakersDefaultModelSettings,
  isToggleThinkingModel,
  makersModelCatalog,
  parseConfiguredModels,
  resolveDefaultModel,
  resolveDefaultPermission,
  resolveGatewayDisplayName,
  shouldDefaultReasoningOff,
} from '../agents/_gateway-config.ts'

test('agent config packages the DSH Web sidecar and allows long runs', async () => {
  const config = JSON.parse(await readFile(new URL('../edgeone.json', import.meta.url), 'utf8'))
  assert.equal(config.agents.timeout, 300)
  assert.ok(config.agents.externalNodeModules.includes('@deepseek-ai/dsh'))
  assert.ok(config.agents.externalNodeModules.every((name: string) => !name.includes('linux-x64')))
  assert.equal(config.agents.includeFiles, undefined)
})

test('production preparation preserves Linux runtime natives while restoring host build and runtime natives', async () => {
  const source = await readFile(
    new URL('../scripts/restore-host-frontend-natives.mjs', import.meta.url),
    'utf8',
  )
  assert.match(source, /npm[\s\S]*pack/)
  assert.match(source, /@img\/sharp-linux-x64/)
  assert.match(source, /@img\/sharp-libvips-linux-x64/)
  assert.match(source, /@koromix\/koffi-linux-x64/)
  assert.match(source, /@koromix\/koffi-\$\{process\.platform\}-\$\{process\.arch\}/)
  assert.doesNotMatch(source, /spawnSync\(['"]npm['"], \[['"]install['"]/)
})

test('production pruning removes dependency source maps to stay below the Agent package limit', async () => {
  const source = await readFile(
    new URL('../scripts/prune-agent-dependencies.mjs', import.meta.url),
    'utf8',
  )
  assert.match(source, /removeSourceMaps/)
  assert.match(source, /endsWith\('\.map'\)/)
})

test('sidecar config binds Makers Gateway and MCP bridges', async () => {
  const source = await readFile(new URL('../agents/_dsh-web-sidecar.ts', import.meta.url), 'utf8')
  assert.match(source, /startLocalGatewayProxy/)
  assert.match(source, /startLocalMcpBridge/)
  assert.match(source, /spawn\(process\.execPath, \[\s*'--expose-internals'/)
  assert.match(source, /Makers 模式/)
  assert.match(source, /workspace\.create/)
})

test('sidecar registers a custom Makers provider without hijacking DeepSeek', async () => {
  const source = await readFile(new URL('../agents/_dsh-web-sidecar.ts', import.meta.url), 'utf8')
  const gatewayConfigSource = await readFile(new URL('../agents/_gateway-config.ts', import.meta.url), 'utf8')
  assert.match(source, /id: llm-pi-ai/)
  assert.match(source, /\$\{MAKERS_PROVIDER\}:/)
  assert.match(source, /displayName: \$\{JSON\.stringify\(options\.gatewayDisplayName\)\}/)
  assert.match(source, /id: agent-default-model/)
  assert.match(source, /apiKeyEnv: \$\{MAKERS_GATEWAY_API_KEY_ENV\}/)
  assert.match(gatewayConfigSource, /'edgeone-makers'/)
  assert.match(gatewayConfigSource, /'MAKERS_GATEWAY_API_KEY'/)
  assert.match(gatewayConfigSource, /@makers\/hy3/)
  assert.match(gatewayConfigSource, /name: 'Hy-3'/)
  assert.match(gatewayConfigSource, /@makers\/hy3-preview/)
  assert.match(gatewayConfigSource, /name: 'Hy-3-Preview'/)
  assert.match(gatewayConfigSource, /@makers\/deepseek-v4-pro/)
  assert.match(gatewayConfigSource, /@makers\/deepseek-v4-flash/)
  assert.match(gatewayConfigSource, /@makers\/minimax-m3/)
  assert.match(gatewayConfigSource, /name: 'MiniMax-M3'/)
  assert.match(gatewayConfigSource, /@makers\/minimax-m2\.7/)
  assert.match(gatewayConfigSource, /name: 'MiniMax-M2\.7'/)
  assert.match(gatewayConfigSource, /@makers\/kimi-k2\.6/)
  assert.match(gatewayConfigSource, /name: 'Kimi-K2\.6'/)
  assert.match(source, /ensureMakersDefaultModelSettings/)
  assert.match(source, /resolveGatewayDisplayName/)
  assert.match(source, /shouldDefaultReasoningOff/)
  assert.match(source, /buildPersonaText/)
  assert.match(source, /resolveDefaultPermission/)
  assert.match(source, /flushAllSidecars/)
  assert.match(source, /SIGTERM/)
  assert.match(source, /id: permission/)
  assert.match(source, /Inspect the EdgeOne Makers sandbox/)
  assert.match(source, /makers-mcp-permission/)
  assert.match(gatewayConfigSource, /Every Makers tool stays available/)
  assert.match(source, /Commands and preview ask for confirmation/)
  assert.match(source, /workspace\.create/)
  assert.doesNotMatch(source, /DEEPSEEK_BASE_URL: gateway\.baseUrl/)
  assert.doesNotMatch(source, /DEEPSEEK_API_KEY: 'makers-proxy'/)
})

test('sidecar enables toggle-thinking metadata and off default for Xing4.1-Preview and :think models', async () => {
  const gatewayConfigSource = await readFile(new URL('../agents/_gateway-config.ts', import.meta.url), 'utf8')
  const sidecarSource = await readFile(new URL('../agents/_dsh-web-sidecar.ts', import.meta.url), 'utf8')
  assert.match(gatewayConfigSource, /function isToggleThinkingModel/)
  assert.match(gatewayConfigSource, /xing4\\\.1-preview/)
  assert.match(gatewayConfigSource, /thinkingFormat: 'qwen'/)
  assert.match(sidecarSource, /reasoning: 'off'/)
  assert.equal(isToggleThinkingModel('Xing4.1-Preview'), true)
  assert.equal(isToggleThinkingModel('XingChenAGI/Xing4.1-Preview'), true)
  assert.equal(isToggleThinkingModel('TeleChat3-438B-A24B'), true)
  assert.equal(isToggleThinkingModel('DeepSeek-V3'), false)
})

test('parseConfiguredModels, makersModelCatalog, and resolveDefaultModel support exclusive lists and :think suffix', () => {
  const parsed = parseConfiguredModels(' Xing4.1-Preview , , Model-A:THINK , qwen3:32b , qwen3:32b:think , Model-A , :think ')
  assert.deepEqual(parsed, [
    { id: 'Xing4.1-Preview', name: 'Xing4.1-Preview', thinking: true, explicitThink: false },
    { id: 'Model-A', name: 'Model-A', thinking: true, explicitThink: true },
    { id: 'qwen3:32b', name: 'qwen3:32b', thinking: true, explicitThink: true },
  ])

  const customCatalog = makersModelCatalog('custom-fast, custom-reasoner:think, @makers/deepseek-v4-flash')
  assert.equal(customCatalog.length, 3)
  assert.deepEqual(customCatalog.map(m => m.id), ['custom-fast', 'custom-reasoner', '@makers/deepseek-v4-flash'])
  assert.equal(customCatalog.some(m => m.id === '@makers/hy3'), false)
  assert.deepEqual(customCatalog[0], { id: 'custom-fast', name: 'custom-fast' })
  assert.deepEqual(customCatalog[1], {
    id: 'custom-reasoner',
    name: 'custom-reasoner',
    reasoning: true,
    thinkingFormat: 'qwen',
    reasoningEfforts: { off: null, high: 'high' },
  })
  assert.deepEqual(customCatalog[2], { id: '@makers/deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning: true })

  assert.equal(resolveDefaultModel('custom-reasoner:think, custom-fast'), 'custom-reasoner')
  assert.equal(resolveDefaultModel('  ,  '), '@makers/deepseek-v4-flash')
  assert.equal(shouldDefaultReasoningOff(customCatalog, 'custom-reasoner'), true)
  assert.equal(shouldDefaultReasoningOff(customCatalog, 'custom-fast'), false)

  const fallbackCatalog = makersModelCatalog('')
  assert.equal(fallbackCatalog.length, MAKERS_MODELS.length)
  assert.equal(fallbackCatalog[0].id, '@makers/hy3')
})

test('resolveGatewayDisplayName decouples provider branding from Makers when custom gateway is set', () => {
  assert.equal(resolveGatewayDisplayName({
    AI_GATEWAY_NAME: 'My TeleAI',
    AI_GATEWAY_BASE_URL: 'https://api-maas.teleai.com.cn/v1',
  }), 'My TeleAI')
  assert.equal(resolveGatewayDisplayName({ AI_GATEWAY_BASE_URL: 'https://api-maas.teleai.com.cn/v1' }), 'TeleAI')
  assert.equal(resolveGatewayDisplayName({ AI_GATEWAY_BASE_URL: 'https://api.siliconflow.cn/v1' }), 'SiliconFlow')
  assert.equal(resolveGatewayDisplayName({ AI_GATEWAY_BASE_URL: 'https://ai-gateway.edgeone.link/v1' }), 'EdgeOne Makers')
  assert.equal(resolveGatewayDisplayName({ AI_GATEWAY_BASE_URL: 'https://llm.custom-proxy.internal/v1' }), 'llm.custom-proxy.internal')
  assert.equal(resolveGatewayDisplayName({}), 'EdgeOne Makers')
  assert.equal(resolveGatewayDisplayName({ AI_GATEWAY_MODEL: 'my-model' }), 'AI Gateway')
})

test('ensureMakersDefaultModelSettings seeds, preserves valid choices, and migrates stale models', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-gateway-config-'))
  const settingsPath = join(home, 'settings.yaml')
  try {
    // 1. Seed missing settings.yaml
    await ensureMakersDefaultModelSettings(home, 'Xing4.1-Preview', ['Xing4.1-Preview'])
    let yaml = await readFile(settingsPath, 'utf8')
    assert.match(yaml, /provider: edgeone-makers/)
    assert.match(yaml, /model: "Xing4\.1-Preview"/)

    // 2. Preserve still-valid model even when it is not index 0
    await writeFile(settingsPath, 'locale:\n  preference: zh\n\nagent-default-model:\n  provider: edgeone-makers\n  model: "Model-B"')
    await ensureMakersDefaultModelSettings(home, 'Model-A', ['Model-A', 'Model-B'])
    yaml = await readFile(settingsPath, 'utf8')
    assert.match(yaml, /model: "Model-B"/)

    // 3. Migrate stale @makers/deepseek-v4-flash without trailing newline and preserve locale
    await writeFile(settingsPath, 'locale:\n  preference: zh\n\nagent-default-model:\n  provider: edgeone-makers\n  model: "@makers/deepseek-v4-flash"')
    await ensureMakersDefaultModelSettings(home, 'Xing4.1-Preview', ['Xing4.1-Preview', 'Model-B'])
    yaml = await readFile(settingsPath, 'utf8')
    assert.match(yaml, /locale:\n  preference: zh/)
    assert.match(yaml, /provider: edgeone-makers/)
    assert.match(yaml, /model: "Xing4\.1-Preview"/)
    assert.doesNotMatch(yaml, /deepseek-v4-flash/)

    // 4. Migrate non-Makers provider
    await writeFile(settingsPath, 'agent-default-model:\n  provider: deepseek\n  model: deepseek-chat\n')
    await ensureMakersDefaultModelSettings(home, 'Xing4.1-Preview', ['Xing4.1-Preview'])
    yaml = await readFile(settingsPath, 'utf8')
    assert.match(yaml, /provider: edgeone-makers/)
    assert.match(yaml, /model: "Xing4\.1-Preview"/)

    // 5. Migrate inline or trailing-space header (`agent-default-model: {}`)
    await writeFile(settingsPath, 'agent-default-model: {}\nlocale:\n  preference: zh\n')
    await ensureMakersDefaultModelSettings(home, 'Xing4.1-Preview', ['Xing4.1-Preview'])
    yaml = await readFile(settingsPath, 'utf8')
    assert.doesNotMatch(yaml, /agent-default-model:\s*\{\}/)
    assert.match(yaml, /provider: edgeone-makers\n  model: "Xing4\.1-Preview"/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('API proxy refuses selecting the four shipped agent presets', async () => {
  const source = await readFile(new URL('../agents/api/_proxy.ts', import.meta.url), 'utf8')
  assert.match(source, /LOCKED_BUILT_IN_PRESETS/)
  assert.match(source, /standard.*code.*minimal.*cordis/)
  assert.match(source, /agent-preset-read-only/)
})

test('API proxy buffers session.export as a binary stream so Makers does not UTF-8-decode the ZIP', async () => {
  const source = await readFile(new URL('../agents/api/_proxy.ts', import.meta.url), 'utf8')
  const exportBlock = source.slice(source.indexOf("path === '/api/session.export'"))
  assert.match(exportBlock, /upstream\.arrayBuffer\(\)/)
  assert.match(exportBlock, /x-content-type-stream/)
  assert.doesNotMatch(exportBlock.slice(0, 600), /headers\.set\('content-length'/)
  assert.match(source, /requestSearch/)
  assert.match(source, /turn\\\/\(\?:completed\|failed\|cancelled\)\|session\\\/idle/)
})

test('resolveDefaultPermission, buildPersonaText, and /stop kill_sandbox support env overrides and cleanup', async () => {
  assert.equal(resolveDefaultPermission(undefined), 'workspace-write')
  assert.equal(resolveDefaultPermission({ DSH_DEFAULT_PERMISSION: 'danger-full-access' }), 'danger-full-access')
  assert.equal(resolveDefaultPermission({ DSH_DEFAULT_PERMISSION: 'invalid-mode' }), 'workspace-write')

  const defaultPersona = buildPersonaText({})
  assert.match(defaultPersona, /executable_path="\/usr\/bin\/chromium"/)
  assert.match(defaultPersona, /NotoSansCJK-Regular\.ttc/)
  assert.match(defaultPersona, /mcp__edgeone__publish_artifact/)

  const customPersona = buildPersonaText({ DSH_EXTRA_PROMPT: 'Always answer concisely in Chinese.' })
  assert.match(customPersona, /Additional user instructions:\nAlways answer concisely in Chinese\./)

  const stopSource = await readFile(new URL('../agents/stop.ts', import.meta.url), 'utf8')
  assert.match(stopSource, /kill_sandbox/)
  assert.match(stopSource, /context\.sandbox\?\.kill/)
  assert.match(stopSource, /stopDshWebSidecar/)
})
