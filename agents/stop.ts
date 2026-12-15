import { requireAdminAuth } from './_auth.ts'
import { stopDshWebSidecar } from './_dsh-web-sidecar.ts'

function parseRequestBody(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Ignore invalid JSON body string.
    }
  }
  return {}
}

export async function onRequestPost(context: any): Promise<Response> {
  const denied = requireAdminAuth(context)
  if (denied) return denied

  const body = parseRequestBody(context.request?.body)
  const conversationId = String(body.conversation_id || context.conversation_id || '').trim()
  if (!conversationId) {
    return Response.json({ ok: false, error: 'conversation_id is required' }, { status: 400 })
  }

  const killSandbox = body.kill_sandbox === true || body.killSandbox === true
  let webAborted = false
  try {
    webAborted = await stopDshWebSidecar(conversationId)
  } catch (error) {
    console.warn('[stop] stopDshWebSidecar failed:', error)
  }

  let aborted = false
  try {
    const platformResult = await context.utils?.abortActiveRun?.(conversationId)
    aborted = platformResult?.aborted === true
  } catch (error) {
    console.warn('[stop] abortActiveRun failed:', error)
  }

  let sandboxKilled = false
  let sandboxKillError: string | undefined
  if (killSandbox && typeof context.sandbox?.kill === 'function') {
    try {
      await context.sandbox.kill()
      sandboxKilled = true
    } catch (error) {
      sandboxKillError = error instanceof Error ? error.message : String(error)
      console.warn('[stop] sandbox.kill failed:', error)
    }
  }

  return Response.json({
    ok: true,
    conversation_id: conversationId,
    web_aborted: webAborted,
    aborted,
    sandbox_killed: sandboxKilled,
    ...(sandboxKillError ? { sandbox_kill_error: sandboxKillError } : {}),
  }, {
    headers: { 'cache-control': 'no-store' },
  })
}
