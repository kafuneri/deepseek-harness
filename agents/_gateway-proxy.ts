import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolveDefaultModel } from './_gateway-config.ts'

export interface LocalGatewayProxy {
  baseUrl: string
  close(): Promise<void>
}

function envValue(context: any, key: string): string {
  const value = context.env?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) as Record<string, unknown> : {}
}

export function isTeleAiGateway(baseUrl?: string): boolean {
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'teleai.com.cn' || host.endsWith('.teleai.com.cn')
  } catch {
    return false
  }
}

function isTeleAiDirectModel(model: unknown): boolean {
  return typeof model === 'string' && /^(?:teleai\/)?(?:xing4\.1-preview|xing4\.0-29b-a4b|telechat3-438b-a24b)$/i.test(model.trim())
}

export function normalizeGatewayRequest(
  body: Record<string, unknown>,
  upstreamBaseUrl?: string,
): Record<string, unknown> {
  const messages = Array.isArray(body.messages)
    ? body.messages.map(message => {
        if (!message || typeof message !== 'object') return message
        const record = message as Record<string, unknown>
        return record.role === 'developer' ? { ...record, role: 'system' } : record
      })
    : body.messages
  const normalized: Record<string, unknown> = {
    ...body,
    ...(messages === undefined ? {} : { messages }),
  }
  if (
    typeof normalized.enable_thinking === 'boolean' &&
    (isTeleAiGateway(upstreamBaseUrl) || isTeleAiDirectModel(normalized.model))
  ) {
    const existingKwargs = normalized.chat_template_kwargs &&
      typeof normalized.chat_template_kwargs === 'object' &&
      !Array.isArray(normalized.chat_template_kwargs)
      ? normalized.chat_template_kwargs as Record<string, unknown>
      : {}
    const { enable_thinking, ...rest } = normalized
    return {
      ...rest,
      chat_template_kwargs: {
        ...existingKwargs,
        enable_thinking,
      },
    }
  }
  return normalized
}

export function resolveFallbackModel(context: any): string {
  return resolveDefaultModel(envValue(context, 'AI_GATEWAY_MODEL'))
}

async function proxyGatewayRequest(
  context: any,
  conversationId: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end('not found')
    return
  }

  const upstreamBaseUrl = envValue(context, 'AI_GATEWAY_BASE_URL').replace(/\/+$/, '')
  const apiKey = envValue(context, 'AI_GATEWAY_API_KEY')
  if (!upstreamBaseUrl || !apiKey) {
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'AI Gateway environment is incomplete' }))
    return
  }

  const controller = new AbortController()
  response.on('close', () => {
    if (!response.writableEnded) controller.abort()
  })
  const rawBody = await readJsonBody(request)
  if (typeof rawBody.model !== 'string' || !rawBody.model.trim()) {
    rawBody.model = resolveFallbackModel(context)
  }
  const body = normalizeGatewayRequest(rawBody, upstreamBaseUrl)
  const upstreamHeaders: Record<string, string> = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'x-gateway-quota-bypass': 'true',
    'x-prompt-log': 'true',
    'makers-conversation-id': conversationId,
  }
  if (isTeleAiGateway(upstreamBaseUrl) && conversationId) {
    upstreamHeaders['session-id'] = conversationId
  }
  const upstream = await fetch(`${upstreamBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: upstreamHeaders,
    body: JSON.stringify(body),
    signal: controller.signal,
  })

  const STRIPPED_HEADERS = new Set(['content-length', 'transfer-encoding', 'content-encoding', 'connection', 'keep-alive'])
  const headers = Object.fromEntries(
    [...upstream.headers.entries()].filter(([name]) => !STRIPPED_HEADERS.has(name.toLowerCase())),
  )
  response.writeHead(upstream.status, headers)
  if (!upstream.body) {
    if (!response.writableEnded && !response.destroyed) response.end()
    return
  }
  for await (const chunk of upstream.body) {
    if (response.destroyed || response.writableEnded) {
      controller.abort()
      break
    }
    if (!response.write(chunk)) {
      const canContinue = await new Promise<boolean>(resolve => {
        const onDrain = (): void => { cleanup(); resolve(true) }
        const onClose = (): void => { cleanup(); resolve(false) }
        const cleanup = (): void => {
          response.off('drain', onDrain)
          response.off('close', onClose)
          response.off('error', onClose)
        }
        response.once('drain', onDrain)
        response.once('close', onClose)
        response.once('error', onClose)
      })
      if (!canContinue) {
        controller.abort()
        break
      }
    }
  }
  if (!response.writableEnded && !response.destroyed) {
    response.end()
  }
}

export async function startLocalGatewayProxy(
  contextOrGetter: any,
  conversationId: string,
): Promise<LocalGatewayProxy> {
  const getContext = typeof contextOrGetter === 'function' ? contextOrGetter as () => any : () => contextOrGetter
  const server = createServer((request, response) => {
    void proxyGatewayRequest(getContext(), conversationId, request, response).catch(error => {
      if (response.writableEnded || response.destroyed) return
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(502, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Gateway proxy did not receive a TCP address')
  }

  return {
    baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}/v1`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections?.()
    }),
  }
}
