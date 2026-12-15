import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { startLocalGatewayProxy, type LocalGatewayProxy } from './_gateway-proxy.ts'
import {
  DSH_SETTINGS_FILE,
  MAKERS_GATEWAY_API_KEY_ENV,
  MAKERS_PROVIDER,
  buildPersonaText,
  ensureMakersDefaultModelSettings,
  makersModelCatalog,
  modelYaml,
  resolveDefaultModel,
  resolveDefaultPermission,
  resolveGatewayDisplayName,
  shouldDefaultReasoningOff,
  type MakersModel,
} from './_gateway-config.ts'
import { makersMcpPermissionSource } from './_makers-mcp-permission.mjs'
import { startLocalMcpBridge, type LocalMcpBridge } from './_mcp-bridge.ts'
import { restoreDshHomeFromBlob, syncDshHomeToBlob } from './_session-sync.ts'

export { ensureMakersDefaultModelSettings }

const require = createRequire(import.meta.url)

export interface DshWebSidecar {
  conversationId: string
  home: string
  port: number
  child: ChildProcess
  gateway: LocalGatewayProxy
  mcp: LocalMcpBridge
  lastUsedAt: number
  context: any
  updateContext(nextContext: any): void
  scheduleSync(delayMs?: number): void
  flushSync(): Promise<void>
  close(): Promise<void>
}

const sidecars = new Map<string, Promise<DshWebSidecar>>()
const SIDECAR_IDLE_MS = 25 * 60_000
const DSH_SETTINGS_METADATA_KEY = 'dshSettingsYaml'
const DSH_SETTINGS_MAX_BYTES = 256 * 1024

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96) || 'default'
}

export function dshHomeFor(conversationId: string): string {
  return join('/tmp', 'dsh-makers-web', safeSegment(conversationId))
}

function isMissingConversation(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code || '')
    : ''
  const message = error instanceof Error ? error.message : String(error)
  return code === 'MemoryNotFoundError' || /Conversation not found/i.test(message)
}

async function getConversation(context: any, conversationId: string): Promise<any> {
  try {
    return await context.store.getConversation({ conversationId })
  } catch (firstError) {
    try { return await context.store.getConversation(conversationId) } catch { throw firstError }
  }
}

async function appendBootstrapMessage(context: any, conversationId: string): Promise<void> {
  const payload = {
    conversationId,
    role: 'system' as const,
    content: 'dsh-settings',
    metadata: { kind: 'dsh-settings-bootstrap' },
  }
  try {
    await context.store.appendMessage(payload)
  } catch (firstError) {
    try {
      await context.store.appendMessage(conversationId, payload)
    } catch {
      throw firstError
    }
  }
}

async function ensureConversation(context: any, conversationId: string): Promise<void> {
  if (!context?.store) return
  try {
    await getConversation(context, conversationId)
  } catch (error) {
    if (!isMissingConversation(error)) throw error
    await appendBootstrapMessage(context, conversationId)
  }
}

async function updateConversationMetadata(
  context: any,
  conversationId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  if (!context?.store) return
  await ensureConversation(context, conversationId)
  try {
    await context.store.updateConversation({ conversationId, metadata })
    return
  } catch (firstError) {
    if (isMissingConversation(firstError)) {
      await appendBootstrapMessage(context, conversationId)
      await context.store.updateConversation({ conversationId, metadata })
      return
    }
    try {
      await context.store.updateConversation(conversationId, { metadata })
    } catch {
      throw firstError
    }
  }
}

export async function restoreDshSettingsYaml(
  context: any,
  conversationId: string,
  home: string,
): Promise<boolean> {
  if (!context?.store) return false
  try {
    const conversation = await getConversation(context, conversationId)
    const yaml = conversation?.metadata?.[DSH_SETTINGS_METADATA_KEY]
    if (typeof yaml !== 'string' || !yaml.trim()) return false
    if (new TextEncoder().encode(yaml).byteLength > DSH_SETTINGS_MAX_BYTES) return false
    await mkdir(home, { recursive: true })
    await writeFile(join(home, DSH_SETTINGS_FILE), yaml)
    return true
  } catch {
    return false
  }
}

export async function snapshotDshSettingsYaml(
  context: any,
  conversationId: string,
  home: string,
): Promise<boolean> {
  if (!context?.store) return false
  try {
    const yaml = await readFile(join(home, DSH_SETTINGS_FILE), 'utf8')
    if (!yaml.trim()) return false
    if (new TextEncoder().encode(yaml).byteLength > DSH_SETTINGS_MAX_BYTES) return false
    await updateConversationMetadata(context, conversationId, { [DSH_SETTINGS_METADATA_KEY]: yaml })
    return true
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : ''
    if (code === 'ENOENT') return false
    console.warn('[dsh-web] settings snapshot failed:', error)
    return false
  }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = address && typeof address !== 'string' ? address.port : 0
  await new Promise<void>(resolve => server.close(() => resolve()))
  if (!port) throw new Error('Could not allocate a DSH Web sidecar port.')
  return port
}

function envString(context: any, key: string): string {
  const value = context?.env?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

async function writeProfilePatch(
  home: string,
  options: {
    mcpUrl: string
    gatewayBaseUrl: string
    defaultModel: string
    catalog: MakersModel[]
    gatewayDisplayName: string
    personaText: string
    defaultPermission: string
  },
): Promise<void> {
  await mkdir(join(home, 'profiles', 'web'), { recursive: true })
  const presetRoot = join(home, '.agent-presets', 'makers')
  await mkdir(presetRoot, { recursive: true })
  await writeFile(join(presetRoot, 'preset.yml'), [
    'name: Makers 模式',
    'description: 使用 EdgeOne Makers MCP 工具、Sandbox 与 AI Gateway 的 DSH Agent。',
    'order: 1',
    '',
  ].join('\n'))
  await writeFile(
    join(presetRoot, 'makers-mcp-permission.mjs'),
    makersMcpPermissionSource(options.defaultPermission),
  )
  await writeFile(join(presetRoot, 'agent.cordis.yml'), [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    `    text: ${JSON.stringify(options.personaText)}`,
    '',
    '- id: makers-mcp-permission',
    '  name: ./makers-mcp-permission.mjs',
    '',
    '- id: tool-todo',
    "  name: '@deepseek-ai/dsh-tool-todo'",
    '  config:',
    '    allowParallelInProgress: false',
    '',
  ].join('\n'))
  await writeFile(join(home, 'cordis.patch.yml'), [
    '- id: agent-presets',
    '  config:',
    '    default: makers',
    '    includeUserRoot: true',
    '',
    '- id: permission',
    '  config:',
    `    defaultPreset: ${options.defaultPermission}`,
    '    presets:',
    '      read-only:',
    '        sandbox: read-only',
    '        approval: ask',
    '        name: read-only',
        '        description: Inspect the EdgeOne Makers sandbox. Writes, commands, and preview ask for confirmation.',
        '      workspace-write:',
        '        sandbox: workspace-write',
        '        approval: ask',
        '        name: workspace-write',
        '        description: Read and write files in the EdgeOne Makers sandbox. Commands and preview ask for confirmation.',
    '      danger-full-access:',
    '        sandbox: danger-full-access',
    '        approval: never',
    '        name: danger-full-access',
    '        description: Full Makers sandbox access including commands and preview. The local machine is never accessible.',
    '',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${MAKERS_PROVIDER}`,
    `    model: ${JSON.stringify(options.defaultModel)}`,
    '',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${MAKERS_PROVIDER}:`,
    `        displayName: ${JSON.stringify(options.gatewayDisplayName)}`,
    `        apiKeyEnv: ${MAKERS_GATEWAY_API_KEY_ENV}`,
    '        api: openai-completions',
    `        baseURL: ${JSON.stringify(options.gatewayBaseUrl)}`,
    ...(shouldDefaultReasoningOff(options.catalog, options.defaultModel) ? ["        reasoning: 'off'"] : []),
    '        models:',
    ...modelYaml(options.catalog),
    '',
    '- insert:',
    '    - id: makers-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        transport: streamable-http',
    '        serverName: edgeone',
    `        url: ${JSON.stringify(options.mcpUrl)}`,
    '        headers: {}',
    '        toolCallTimeoutMs: 300000',
    '        failOnStartupError: true',
    '        reconnect:',
    '          enabled: true',
    '          initialDelayMs: 500',
    '          maxDelayMs: 5000',
    '          maxAttempts: 20',
    '',
  ].join('\n'))
}

async function callRpc(port: number, method: string, payload: Record<string, unknown>): Promise<void> {
  const deadline = Date.now() + 30_000
  let lastError: unknown
  while (Date.now() < deadline) {
    let response: Response
    try {
      response = await fetch(`http://127.0.0.1:${String(port)}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload }),
      })
    } catch (error) {
      lastError = error
      await new Promise(resolve => setTimeout(resolve, 250))
      continue
    }
    if (response.ok) {
      const result = await response.json() as { result?: { ok?: boolean; error?: { message?: string } } }
      if (result.result?.ok === true) return
      throw new Error(result.result?.error?.message || `DSH sidecar ${method} failed`)
    }
    lastError = new Error(`DSH sidecar ${method} failed with HTTP ${String(response.status)}`)
    if (![404, 502, 503].includes(response.status)) throw lastError
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw lastError instanceof Error ? lastError : new Error(`DSH sidecar ${method} did not become ready`)
}

async function waitForReady(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + 45_000
  let stderr = ''
  const onStderrData = (chunk: unknown): void => {
    stderr = `${stderr}${String(chunk)}`.slice(-8_000)
  }
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', onStderrData)
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`DSH Web sidecar exited with ${String(child.exitCode)}: ${stderr}`)
      }
      try {
        const response = await fetch(`http://127.0.0.1:${String(port)}/`, { signal: AbortSignal.timeout(1_000) })
        if (response.ok) return
      } catch {
        // The server is still booting.
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    child.kill('SIGTERM')
    throw new Error(`DSH Web sidecar did not become ready: ${stderr}`)
  } finally {
    child.stderr?.off('data', onStderrData)
    child.stderr?.resume()
  }
}

async function startSidecar(context: any, conversationId: string): Promise<DshWebSidecar> {
  ensureSigtermFlushHook()
  const contextRef = { current: context }
  const [port, gateway, mcp] = await Promise.all([
    freePort(),
    startLocalGatewayProxy(() => contextRef.current, conversationId),
    startLocalMcpBridge(() => contextRef.current, conversationId),
  ])

  let syncTimer: ReturnType<typeof setTimeout> | undefined
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined
  const clearSyncTimers = (): void => {
    if (syncTimer) {
      clearTimeout(syncTimer)
      syncTimer = undefined
    }
    if (maxWaitTimer) {
      clearTimeout(maxWaitTimer)
      maxWaitTimer = undefined
    }
  }

  let child: ChildProcess | undefined
  let home = ''
  let fingerprints: SyncedFileFingerprint = new Map()
  let syncPending = false
  let syncInFlight: Promise<void> | null = null
  let closed = false

  const terminateChild = async (): Promise<void> => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    let killTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      new Promise<void>(resolve => child!.once('exit', () => resolve())),
      new Promise<void>(resolve => {
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
          resolve()
        }, 3_000)
        killTimer.unref?.()
      }),
    ])
    if (killTimer) clearTimeout(killTimer)
  }

  try {
    home = dshHomeFor(conversationId)
    const workspacePath = join(home, 'workspace')
    const rawModelEnv = envString(context, 'AI_GATEWAY_MODEL')
    const catalog = makersModelCatalog(rawModelEnv)
    const defaultModel = resolveDefaultModel(rawModelEnv)
    const gatewayDisplayName = resolveGatewayDisplayName(context?.env)
    const personaText = buildPersonaText(context?.env)
    const defaultPermission = resolveDefaultPermission(context?.env)
    const deepseekApiKey = envString(context, 'DEEPSEEK_API_KEY')
    const deepseekBaseUrl = envString(context, 'DEEPSEEK_BASE_URL')
    await mkdir(workspacePath, { recursive: true })
    const restored = await restoreDshHomeFromBlob(context, home)
    if (!restored.settingsRestored) {
      await restoreDshSettingsYaml(context, conversationId, home)
    }
    await ensureMakersDefaultModelSettings(home, defaultModel, catalog.map(model => model.id))
    await writeProfilePatch(home, {
      mcpUrl: mcp.url,
      gatewayBaseUrl: gateway.baseUrl,
      defaultModel,
      catalog,
      gatewayDisplayName,
      personaText,
      defaultPermission,
    })
    fingerprints = restored.fingerprints

    const dshBin = join(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js')
    child = spawn(process.execPath, [
      '--expose-internals',
      dshBin,
      'web',
      '--host', '127.0.0.1',
      '--port', String(port),
    ], {
      cwd: home,
      env: {
        PATH: typeof context.env?.PATH === 'string' ? context.env.PATH : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: '/tmp',
        DSH_HOME: home,
        DSH_CWD: home,
        [MAKERS_GATEWAY_API_KEY_ENV]: 'makers-proxy',
        ...(deepseekApiKey ? { DEEPSEEK_API_KEY: deepseekApiKey } : {}),
        ...(deepseekBaseUrl ? { DEEPSEEK_BASE_URL: deepseekBaseUrl } : {}),
        DSH_TELEMETRY_DISABLED: '1',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    await waitForReady(child, port)
    await callRpc(port, 'workspace.create', { path: workspacePath })
  } catch (error) {
    clearSyncTimers()
    await terminateChild().catch(() => {})
    await Promise.allSettled([gateway.close(), mcp.close()])
    throw error
  }

  const runSyncLoop = async (): Promise<void> => {
    if (syncInFlight) return syncInFlight
    syncInFlight = (async () => {
      while (syncPending) {
        syncPending = false
        clearSyncTimers()
        try {
          await syncDshHomeToBlob(contextRef.current, home, fingerprints)
        } catch (error) {
          console.warn('[dsh-web] blob session sync failed:', error)
        }
      }
    })().finally(() => {
      syncInFlight = null
    })
    return syncInFlight
  }

  const scheduleSync = (delayMs = 3_500): void => {
    if (closed) return
    syncPending = true
    if (syncTimer) clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      void runSyncLoop()
    }, Math.max(0, delayMs))
    syncTimer.unref?.()
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        void runSyncLoop()
      }, 30_000)
      maxWaitTimer.unref?.()
    }
  }

  const flushSync = async (): Promise<void> => {
    clearSyncTimers()
    syncPending = true
    await runSyncLoop()
  }

  const sidecar: DshWebSidecar = {
    conversationId,
    home,
    port,
    child,
    gateway,
    mcp,
    lastUsedAt: Date.now(),
    context,
    updateContext(nextContext: any) {
      sidecar.context = nextContext
      contextRef.current = nextContext
    },
    scheduleSync,
    flushSync,
    async close() {
      closed = true
      clearSyncTimers()
      await snapshotDshSettingsYaml(contextRef.current, conversationId, home)
      await terminateChild()
      await flushSync()
      await Promise.allSettled([gateway.close(), mcp.close()])
    },
  }
  child.once('exit', () => {
    const current = sidecars.get(conversationId)
    if (current) void current.then(value => { if (value === sidecar) sidecars.delete(conversationId) })
    if (!closed) {
      closed = true
      clearSyncTimers()
      void flushSync().finally(() => {
        void Promise.allSettled([gateway.close(), mcp.close()])
      })
    }
  })
  return sidecar
}

function sweepIdleSidecars(excludeConversationId?: string): void {
  const cutoff = Date.now() - SIDECAR_IDLE_MS
  for (const [conversationId, pending] of sidecars) {
    if (excludeConversationId && conversationId === excludeConversationId) continue
    void pending.then(sidecar => {
      if (sidecar.lastUsedAt >= cutoff) return
      if (sidecars.get(conversationId) === pending) sidecars.delete(conversationId)
      void sidecar.close()
    }).catch(() => { sidecars.delete(conversationId) })
  }
}

export async function getDshWebSidecar(context: any): Promise<DshWebSidecar> {
  const conversationId = String(context.conversation_id || '').trim()
  if (!conversationId) throw new Error('makers-conversation-id is required for DSH Web.')
  sweepIdleSidecars(conversationId)
  let pending = sidecars.get(conversationId)
  if (!pending) {
    pending = startSidecar(context, conversationId)
    sidecars.set(conversationId, pending)
    void pending.catch(() => { if (sidecars.get(conversationId) === pending) sidecars.delete(conversationId) })
  }
  const sidecar = await pending
  sidecar.lastUsedAt = Date.now()
  sidecar.updateContext(context)
  return sidecar
}

export async function flushAllSidecars(timeoutMs = 5_000): Promise<void> {
  const entries = [...sidecars.values()]
  if (entries.length === 0) return
  const flushWork = Promise.allSettled(entries.map(async pending => {
    const sidecar = await Promise.race([
      pending.catch(() => null),
      Promise.resolve(null),
    ])
    if (!sidecar) return
    await snapshotDshSettingsYaml(sidecar.context, sidecar.conversationId, sidecar.home)
    await sidecar.flushSync()
  }))
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      flushWork,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(100, timeoutMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

let sigtermHookRegistered = false
function ensureSigtermFlushHook(): void {
  if (sigtermHookRegistered) return
  sigtermHookRegistered = true
  process.once('SIGTERM', () => {
    void flushAllSidecars().catch(() => {})
  })
}

export async function stopDshWebSidecar(conversationId: string): Promise<boolean> {
  const pending = sidecars.get(conversationId)
  if (!pending) return false
  sidecars.delete(conversationId)
  let sidecar: DshWebSidecar
  try {
    sidecar = await pending
  } catch {
    return false
  }
  await sidecar.close()
  return true
}
