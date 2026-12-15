import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const MAKERS_PROVIDER = 'edgeone-makers'
export const MAKERS_GATEWAY_API_KEY_ENV = 'MAKERS_GATEWAY_API_KEY'
export const DEFAULT_MAKERS_MODEL = '@makers/deepseek-v4-flash'
export const DSH_SETTINGS_FILE = 'settings.yaml'
export const DEFAULT_PERMISSION_PRESET = 'workspace-write'
export const VALID_PERMISSION_PRESETS = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type PermissionPreset = typeof VALID_PERMISSION_PRESETS[number]

export function resolveDefaultPermission(env?: Record<string, unknown>): PermissionPreset {
  const raw = typeof env?.DSH_DEFAULT_PERMISSION === 'string' ? env.DSH_DEFAULT_PERMISSION.trim() : ''
  return (VALID_PERMISSION_PRESETS as readonly string[]).includes(raw)
    ? (raw as PermissionPreset)
    : DEFAULT_PERMISSION_PRESET
}

export function buildPersonaText(env?: Record<string, unknown>): string {
  const base = [
    'You are a coding agent running on EdgeOne Makers. Use the mcp__edgeone__ tools for all file, command, and preview work. Never use local host filesystem or shell tools. Every Makers tool stays available. Permission modes only decide whether a call runs immediately or asks the user: Read Only auto-allows list and read; Workspace Write also auto-allows writes; Full access auto-allows commands and preview. If a tool needs a wider mode, call it normally — the user will be asked to approve. Inspect the workspace before editing, verify changes, and publish a preview when the project supports one. For static files, reports, HTML, PDF, images, videos, or converted outputs, prefer mcp__edgeone__publish_artifact to save a persistent 7-day /artifacts/ link in EdgeOne Blob (max 23 MB per file); reserve mcp__edgeone__publish_preview for live Node/Vite dev servers.',
    '',
    'Cloud sandbox runtime profile (verified CubeBox Debian 13 x86_64, 3 vCPU, 4 GiB RAM, ~950 MB root overlay, outbound HTTP/HTTPS enabled):',
    '- Preinstalled CLI tools: /usr/bin/chromium, /usr/local/bin/playwright, ffmpeg, ffprobe, magick/convert, gs, pdftoppm, pdftotext, python3, node, go, java, gcc/g++, make, git, curl, wget, jq.',
    '- Preinstalled Python packages: pandas, numpy, scipy, openpyxl, python-docx, matplotlib, seaborn, plotly, pillow, bokeh, kaleido, beautifulsoup4, httpx, librosa.',
    '- Missing tools/packages (avoid assuming present): libreoffice, soffice, pandoc, wkhtmltopdf, pypdf, pdfplumber, reportlab, weasyprint.',
    '- Verified sandbox conventions:',
    '  1. Playwright: always pass executable_path="/usr/bin/chromium" (default browser path is absent).',
    '  2. matplotlib Chinese rendering: do not use the .ttc collection directly (it may pick JP or fall back to DejaVu Sans tofu); extract the SC face from /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc via fontTools.ttLib.TTCollection or pass the extracted TTF to FontProperties(fname=...).',
    '  3. Document/Markdown/HTML-to-PDF conversion: render HTML and print to PDF with Chromium page.pdf().',
  ].join('\n')

  const extraPrompt = typeof env?.DSH_EXTRA_PROMPT === 'string' ? env.DSH_EXTRA_PROMPT.trim() : ''
  return extraPrompt ? `${base}\n\nAdditional user instructions:\n${extraPrompt}` : base
}

// Built-in Makers Models: https://pages.edgeone.ai/zh/document/models-vendors-overview
export const MAKERS_MODELS = [
  { id: '@makers/hy3', name: 'Hy-3' },
  { id: '@makers/hy3-preview', name: 'Hy-3-Preview' },
  { id: '@makers/deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning: true },
  { id: '@makers/deepseek-v4-flash', name: 'DeepSeek-V4-Flash', reasoning: true },
  { id: '@makers/minimax-m3', name: 'MiniMax-M3' },
  { id: '@makers/minimax-m2.7', name: 'MiniMax-M2.7' },
  { id: '@makers/kimi-k2.6', name: 'Kimi-K2.6' },
] as const

export type MakersModel = {
  id: string
  name: string
  reasoning?: boolean
  thinkingFormat?: 'deepseek' | 'qwen'
  reasoningEfforts?: Record<string, string | null>
}

export type ConfiguredModelSpec = {
  id: string
  name: string
  thinking: boolean
  explicitThink: boolean
}

const KNOWN_GATEWAY_HOSTS: ReadonlyArray<{
  match: (host: string) => boolean
  label: string
}> = [
  { match: host => host === 'teleai.com.cn' || host.endsWith('.teleai.com.cn'), label: 'TeleAI' },
  {
    match: host =>
      host === 'siliconflow.cn'
      || host.endsWith('.siliconflow.cn')
      || host === 'siliconflow.com'
      || host.endsWith('.siliconflow.com'),
    label: 'SiliconFlow',
  },
  { match: host => host.includes('edgeone') || host.includes('makers'), label: 'EdgeOne Makers' },
  { match: host => host === 'deepseek.com' || host.endsWith('.deepseek.com'), label: 'DeepSeek' },
  { match: host => host === 'openai.com' || host.endsWith('.openai.com'), label: 'OpenAI' },
  { match: host => host === 'openrouter.ai' || host.endsWith('.openrouter.ai'), label: 'OpenRouter' },
  { match: host => host === 'anthropic.com' || host.endsWith('.anthropic.com'), label: 'Anthropic' },
  {
    match: host => host === 'dashscope.aliyuncs.com' || host.endsWith('.dashscope.aliyuncs.com'),
    label: 'DashScope',
  },
  { match: host => host === 'volces.com' || host.endsWith('.volces.com'), label: 'Volcengine Ark' },
  { match: host => host === 'bigmodel.cn' || host.endsWith('.bigmodel.cn'), label: 'Zhipu AI' },
  {
    match: host =>
      host === 'moonshot.cn'
      || host.endsWith('.moonshot.cn')
      || host === 'moonshot.ai'
      || host.endsWith('.moonshot.ai'),
    label: 'Moonshot',
  },
]

/** Known upstream models that expose an Off/High chat_template_kwargs.enable_thinking toggle. */
export function isToggleThinkingModel(modelId: string): boolean {
  return /^(?:[^/]+\/)?(?:xing4\.1-preview|xing4\.0-29b-a4b|telechat3-438b-a24b)$/i.test(modelId.trim())
}

/**
 * Parse comma-separated AI_GATEWAY_MODEL entries with optional `:think` suffix.
 * Keeps first-seen order, deduplicates by real model ID, and upgrades duplicates on `:think`.
 */
export function parseConfiguredModels(rawModelEnv?: string): ConfiguredModelSpec[] {
  if (typeof rawModelEnv !== 'string' || !rawModelEnv.trim()) return []
  const result: ConfiguredModelSpec[] = []
  const byId = new Map<string, ConfiguredModelSpec>()

  for (const rawPart of rawModelEnv.split(',')) {
    const token = rawPart.trim()
    if (!token) continue
    const thinkMatch = /^(.*?):think$/i.exec(token)
    const id = (thinkMatch ? thinkMatch[1] : token).trim()
    if (!id) continue
    const explicitThink = Boolean(thinkMatch)
    const existing = byId.get(id)
    if (existing) {
      if (explicitThink) {
        existing.explicitThink = true
        existing.thinking = true
      }
      continue
    }
    const spec: ConfiguredModelSpec = {
      id,
      name: id,
      thinking: explicitThink || isToggleThinkingModel(id),
      explicitThink,
    }
    byId.set(id, spec)
    result.push(spec)
  }

  return result
}

function toggleThinkingModelSpec(id: string): MakersModel {
  return {
    id,
    name: id,
    reasoning: true,
    thinkingFormat: 'qwen',
    reasoningEfforts: { off: null, high: 'high' },
  }
}

/** Build the provider model catalog: exclusive configured list when set, else built-in Makers models. */
export function makersModelCatalog(rawModelEnv?: string): MakersModel[] {
  const configured = parseConfiguredModels(rawModelEnv)
  if (configured.length === 0) {
    return MAKERS_MODELS.map(model => ({ ...model }))
  }
  return configured.map(entry => {
    if (entry.explicitThink) return toggleThinkingModelSpec(entry.id)
    const builtIn = MAKERS_MODELS.find(model => model.id === entry.id)
    if (builtIn) return { ...builtIn }
    if (entry.thinking) return toggleThinkingModelSpec(entry.id)
    return { id: entry.id, name: entry.id }
  })
}

/** Resolve the default wire model ID (first configured model with `:think` stripped, or Makers default). */
export function resolveDefaultModel(rawModelEnv?: string): string {
  const configured = parseConfiguredModels(rawModelEnv)
  return configured[0]?.id || DEFAULT_MAKERS_MODEL
}

/** Return true when the default model uses the Qwen/TeleAI `Off`/`High` toggle and should default to `off`. */
export function shouldDefaultReasoningOff(catalog: MakersModel[], defaultModel: string): boolean {
  return catalog.find(model => model.id === defaultModel)?.thinkingFormat === 'qwen'
}

/** Extract lowercase hostname from AI_GATEWAY_BASE_URL without leaking paths, credentials, or queries. */
export function resolveGatewayHost(baseUrl?: string): string {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (!raw) return ''
  try {
    return new URL(raw).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** Resolve user-facing provider group label from AI_GATEWAY_NAME or AI_GATEWAY_BASE_URL hostname. */
export function resolveGatewayDisplayName(env?: Record<string, unknown>): string {
  const explicitName = typeof env?.AI_GATEWAY_NAME === 'string' ? env.AI_GATEWAY_NAME.trim() : ''
  if (explicitName) return explicitName

  const rawBaseUrl = typeof env?.AI_GATEWAY_BASE_URL === 'string' ? env.AI_GATEWAY_BASE_URL : ''
  const host = resolveGatewayHost(rawBaseUrl)
  if (host) {
    const matched = KNOWN_GATEWAY_HOSTS.find(entry => entry.match(host))
    return matched ? matched.label : host
  }

  const rawModelEnv = typeof env?.AI_GATEWAY_MODEL === 'string' ? env.AI_GATEWAY_MODEL : ''
  return parseConfiguredModels(rawModelEnv).length === 0 ? 'EdgeOne Makers' : 'AI Gateway'
}

/** Format model catalog entries as YAML lines under `llm-pi-ai.config.providers.edgeone-makers.models`. */
export function modelYaml(models: MakersModel[]): string[] {
  return models.flatMap(model => {
    const lines = [
      `          - id: ${JSON.stringify(model.id)}`,
      `            name: ${JSON.stringify(model.name)}`,
      '            contextWindow: 1000000',
      '            maxTokens: 256000',
    ]
    if (!model.reasoning) return lines
    const thinkingFormat = model.thinkingFormat ?? 'deepseek'
    const efforts = model.reasoningEfforts ?? { off: null, high: 'high', max: 'max' }
    const effortLines = Object.entries(efforts).map(([level, wire]) => {
      const key = level === 'off' ? "'off'" : level
      return wire === null ? `              ${key}:` : `              ${key}: ${wire}`
    })
    return [
      ...lines,
      '            compat:',
      `              thinkingFormat: ${thinkingFormat}`,
      '            reasoningEfforts:',
      ...effortLines,
    ]
  })
}

function makersDefaultModelSection(defaultModel: string): string {
  return [
    'agent-default-model:',
    `  provider: ${MAKERS_PROVIDER}`,
    `  model: ${JSON.stringify(defaultModel)}`,
    '',
  ].join('\n')
}

function settingsFieldOf(yaml: string, namespace: string, key: string): string | undefined {
  const block = yaml.match(new RegExp(`^${namespace}:\\n((?:[ \\t]+.*\\n)*)`, 'm'))?.[1] ?? ''
  const value = block.match(new RegExp(`^[ \\t]+${key}:\\s*(.*)$`, 'm'))?.[1]?.trim()
  if (!value) return undefined
  const quoted = value.match(/^(['"])(.*)\1$/)
  if (!quoted) return value
  if (quoted[1] === '"') {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch {
      // Fall back to raw unquoted capture when non-JSON escapes appear in YAML.
    }
  }
  return quoted[2]
}

/**
 * Seed or migrate `agent-default-model` in settings.yaml to the active gateway default.
 * When `allowedModelIds` is passed, stale models not in the list are migrated automatically.
 */
export async function ensureMakersDefaultModelSettings(
  home: string,
  defaultModel: string,
  allowedModelIds?: readonly string[],
): Promise<void> {
  const path = join(home, DSH_SETTINGS_FILE)
  let yaml = ''
  try {
    yaml = await readFile(path, 'utf8')
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : ''
    if (code !== 'ENOENT') throw error
  }

  const unix = yaml.replace(/\r\n?/g, '\n')
  const normalized = unix.trim() ? (unix.endsWith('\n') ? unix : `${unix}\n`) : ''
  const currentProvider = settingsFieldOf(normalized, 'agent-default-model', 'provider')
  const currentModel = settingsFieldOf(normalized, 'agent-default-model', 'model')
  const modelAllowed = !allowedModelIds || allowedModelIds.length === 0
    ? Boolean(currentModel)
    : Boolean(currentModel && allowedModelIds.includes(currentModel))

  if (currentProvider === MAKERS_PROVIDER && modelAllowed) return

  const section = makersDefaultModelSection(defaultModel)
  const next = normalized.trim()
    ? /^agent-default-model:/m.test(normalized)
      ? normalized.replace(/^agent-default-model:[^\n]*\n(?:[ \t]+.*\n)*/m, section)
      : `${normalized.replace(/\s*$/, '')}\n\n${section}`
    : section
  await mkdir(home, { recursive: true })
  await writeFile(path, next)
}
