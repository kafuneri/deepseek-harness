import { readHeader, requireAdminAuth } from '../_auth.ts'
import { loadManifest, resolveBlobStore, type BlobStoreLike } from '../_blob-store.ts'
import { normalizeWorkspacePath } from '../_workspace.ts'

const STREAM_CHUNK_BYTES = 262_144
const ARTIFACT_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/

function queryParam(context: any, url: URL, key: string): string {
  const fromUrl = url.searchParams.get(key)
  if (typeof fromUrl === 'string' && fromUrl.length > 0) return fromUrl
  const rawQuery = context?.request?.query
  if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) return ''
  const val = (rawQuery as Record<string, unknown>)[key]
  if (typeof val === 'string') return val
  if (Array.isArray(val) && val.length > 0) return String(val[0])
  return ''
}

function buildAttachmentDisposition(relPath: string): string {
  const filename = relPath.split('/').pop() || 'artifact'
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(filename)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}

function parseByteRange(
  rangeHeader: string,
  totalLength: number,
): { invalid: true } | { invalid: false; start: number; end: number } {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) return { invalid: true }
  const [, startRaw, endRaw] = match
  if (startRaw === '' && endRaw === '') return { invalid: true }

  if (startRaw === '') {
    const suffix = Number.parseInt(endRaw, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true }
    const start = Math.max(0, totalLength - suffix)
    const end = totalLength - 1
    return start <= end ? { invalid: false, start, end } : { invalid: true }
  }

  const start = Number.parseInt(startRaw, 10)
  if (!Number.isFinite(start) || start < 0 || start >= totalLength) {
    return { invalid: true }
  }
  const end = endRaw === ''
    ? totalLength - 1
    : Math.min(totalLength - 1, Number.parseInt(endRaw, 10))
  if (!Number.isFinite(end) || end < start) {
    return { invalid: true }
  }
  return { invalid: false, start, end }
}

function chunkedBinaryStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      const nextEnd = Math.min(bytes.byteLength, offset + STREAM_CHUNK_BYTES)
      controller.enqueue(bytes.subarray(offset, nextEnd))
      offset = nextEnd
      if (offset >= bytes.byteLength) {
        controller.close()
      }
    },
  })
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (!value) return null
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  if (typeof value === 'string') return new TextEncoder().encode(value)
  return null
}

function jsonError(data: Record<string, unknown>, status: number): Response {
  return Response.json(data, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

export async function handleArtifactDownload(
  context: any,
  options?: { store?: BlobStoreLike; now?: number },
): Promise<Response> {
  const denied = requireAdminAuth(context)
  if (denied) return denied

  try {
    const method = String(context?.request?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return jsonError({ error: 'method_not_allowed' }, 405)
    }

    const reqUrl = typeof context?.request?.url === 'string' ? context.request.url : '/api/artifact'
    const url = new URL(reqUrl, 'http://local')
    const id = queryParam(context, url, 'id').trim()
    const rawPath = queryParam(context, url, 'path')
    const download = queryParam(context, url, 'download').trim().toLowerCase()

    if (!ARTIFACT_ID_RE.test(id)) {
      return jsonError({ error: 'bad_request', message: 'Invalid artifact id' }, 400)
    }
    const relPath = normalizeWorkspacePath(rawPath)
    if (!relPath) {
      return jsonError({ error: 'bad_request', message: 'Invalid artifact file path' }, 400)
    }

    const store = await resolveBlobStore(context, options?.store)
    if (!store) {
      return jsonError({ error: 'blob_unavailable', message: 'EdgeOne Blob storage is unavailable' }, 502)
    }

    const now = options?.now ?? Date.now()
    const manifest = await loadManifest(store, now)
    const entry = manifest.artifacts[id]
    if (!entry || entry.expiresAt <= now) {
      return jsonError({ error: 'not_found', message: 'Artifact not found or expired' }, 404)
    }

    const fileEntry = entry.files.find(file => file.relPath === relPath)
    if (!fileEntry) {
      return jsonError({ error: 'not_found', message: 'File not found in artifact bundle' }, 404)
    }

    const mime = String(fileEntry.contentType || 'application/octet-stream').split(';')[0].trim().toLowerCase()
    const forceAttachment = mime === 'text/html' || mime === 'image/svg+xml' || mime === 'application/xhtml+xml'
    const headers = new Headers({
      'content-type': fileEntry.contentType || 'application/octet-stream',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    })
    if (forceAttachment || download === '1' || download === 'true') {
      headers.set('content-disposition', buildAttachmentDisposition(relPath))
    }

    const rangeHeader = readHeader(context?.request?.headers, 'range')

    if (method === 'HEAD' && typeof store.getMetadata === 'function') {
      const meta = await store.getMetadata(fileEntry.blobKey, { consistency: 'strong' })
      if (!meta) {
        return jsonError({ error: 'not_found', message: 'Artifact blob object missing' }, 404)
      }
      const metaSize = Math.max(0, Number(fileEntry.bytes) || 0)
      if (rangeHeader) {
        if (metaSize === 0) {
          headers.set('content-range', 'bytes */0')
          return new Response(null, { status: 416, headers })
        }
        const parsed = parseByteRange(rangeHeader, metaSize)
        if (parsed.invalid) {
          headers.set('content-range', `bytes */${String(metaSize)}`)
          return new Response(null, { status: 416, headers })
        }
        headers.set('content-range', `bytes ${String(parsed.start)}-${String(parsed.end)}/${String(metaSize)}`)
        headers.set('x-artifact-size', String(parsed.end - parsed.start + 1))
        return new Response(null, { status: 206, headers })
      }
      headers.set('x-artifact-size', String(metaSize))
      return new Response(null, { status: 200, headers })
    }

    if (method === 'GET' && !rangeHeader) {
      const stream = await store.get(fileEntry.blobKey, { type: 'stream', consistency: 'strong' })
      if (stream === null || stream === undefined) {
        return jsonError({ error: 'not_found', message: 'Artifact blob object missing' }, 404)
      }
      if (typeof (stream as ReadableStream).getReader === 'function') {
        headers.set('x-artifact-size', String(fileEntry.bytes))
        headers.set('x-content-type-stream', 'true')
        return new Response(stream as ReadableStream, { status: 200, headers })
      }
      const bytes = toUint8Array(stream)
      if (!bytes) {
        return jsonError({ error: 'not_found', message: 'Artifact blob object missing' }, 404)
      }
      headers.set('x-artifact-size', String(bytes.byteLength))
      headers.set('x-content-type-stream', 'true')
      return new Response(chunkedBinaryStream(bytes), { status: 200, headers })
    }

    const rawBytes = await store.get(fileEntry.blobKey, { type: 'arrayBuffer', consistency: 'strong' })
    const bytes = toUint8Array(rawBytes)
    if (!bytes) {
      return jsonError({ error: 'not_found', message: 'Artifact blob object missing' }, 404)
    }

    const totalLength = bytes.byteLength
    let status = 200
    let payload = bytes
    if (rangeHeader) {
      if (totalLength === 0) {
        headers.set('content-range', 'bytes */0')
        return new Response(null, { status: 416, headers })
      }
      const parsed = parseByteRange(rangeHeader, totalLength)
      if (parsed.invalid) {
        headers.set('content-range', `bytes */${String(totalLength)}`)
        return new Response(null, { status: 416, headers })
      }
      status = 206
      payload = bytes.subarray(parsed.start, parsed.end + 1)
      headers.set('content-range', `bytes ${String(parsed.start)}-${String(parsed.end)}/${String(totalLength)}`)
    }

    headers.set('x-artifact-size', String(payload.byteLength))

    if (method === 'HEAD') {
      return new Response(null, { status, headers })
    }

    headers.set('x-content-type-stream', 'true')
    return new Response(chunkedBinaryStream(payload), { status, headers })
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    const detail = rawMsg.replace(/https?:\/\/\S+/gi, '<url>').slice(0, 300) || 'Unknown error'
    return jsonError({ error: 'artifact_download_failed', message: detail }, 502)
  }
}

export async function onRequest(context: any): Promise<Response> {
  return handleArtifactDownload(context)
}
