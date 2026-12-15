/**
 * Edge V8 handler for persistent artifact serving (/artifacts and /artifacts/<id>/<path>).
 * Zero external or node:* dependencies so it runs natively inside EdgeOne Edge Functions
 * and can be unit-tested directly in Node 24.
 */

const COOKIE_NAME = 'dsh_admin_session';
const ALG = 'HS256';
const SESSION_DERIVE_PREFIX = 'dsh-makers-session-v1:';
const MANIFEST_KEY = 'manifest.json';

const TOTAL_SOFT_QUOTA_BYTES = 300 * 1024 * 1024;
const SESSIONS_SOFT_QUOTA_BYTES = 200 * 1024 * 1024;
export const EDGE_RANGE_MAX_BYTES = 512 * 1024;

const DEFAULT_GATEWAY_MODELS = [
  { id: '@makers/hy3', thinking: false },
  { id: '@makers/hy3-preview', thinking: false },
  { id: '@makers/deepseek-v4-pro', thinking: true },
  { id: '@makers/deepseek-v4-flash', thinking: true },
  { id: '@makers/minimax-m3', thinking: false },
  { id: '@makers/minimax-m2.7', thinking: false },
  { id: '@makers/kimi-k2.6', thinking: false },
];

const KNOWN_GATEWAY_HOSTS = [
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
];

function isToggleThinkingModel(modelId) {
  return /^(?:[^/]+\/)?(?:xing4\.1-preview|xing4\.0-29b-a4b|telechat3-438b-a24b)$/i.test(String(modelId || '').trim());
}

function parseGatewayModels(rawModelEnv) {
  if (typeof rawModelEnv !== 'string' || !rawModelEnv.trim()) return [];
  const models = [];
  const byId = new Map();
  for (const rawPart of rawModelEnv.split(',')) {
    const token = rawPart.trim();
    if (!token) continue;
    const thinkMatch = /^(.*?):think$/i.exec(token);
    const id = (thinkMatch ? thinkMatch[1] : token).trim();
    if (!id) continue;
    const explicitThink = Boolean(thinkMatch);
    const existing = byId.get(id);
    if (existing) {
      if (explicitThink) existing.thinking = true;
      continue;
    }
    const builtIn = DEFAULT_GATEWAY_MODELS.find(item => item.id === id);
    const thinking = explicitThink ? true : builtIn ? builtIn.thinking : isToggleThinkingModel(id);
    const entry = { id, thinking };
    byId.set(id, entry);
    models.push(entry);
  }
  return models;
}

function resolveGatewayHost(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!raw) return '';
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function buildGatewaySummary(env) {
  const baseUrl = envStr(env, 'AI_GATEWAY_BASE_URL');
  const apiKey = envStr(env, 'AI_GATEWAY_API_KEY');
  const configuredModels = parseGatewayModels(envStr(env, 'AI_GATEWAY_MODEL'));
  const usingDefaultModels = configuredModels.length === 0;
  const baseUrlHost = resolveGatewayHost(baseUrl);
  const explicitName = envStr(env, 'AI_GATEWAY_NAME');

  let displayName = explicitName;
  if (!displayName && baseUrlHost) {
    const matched = KNOWN_GATEWAY_HOSTS.find(item => item.match(baseUrlHost));
    displayName = matched ? matched.label : baseUrlHost;
  }
  if (!displayName) {
    displayName = usingDefaultModels ? 'EdgeOne Makers' : 'AI Gateway';
  }

  return {
    displayName,
    baseUrlHost,
    configured: Boolean(baseUrl && apiKey),
    usingDefaultModels,
    models: usingDefaultModels
      ? DEFAULT_GATEWAY_MODELS.map(item => ({ ...item }))
      : configuredModels,
  };
}

function utf8ToBytes(str) {
  return new TextEncoder().encode(str);
}

function bytesToUtf8(bytes) {
  return new TextDecoder().decode(bytes);
}

function b64urlToBytes(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function envStr(env, key) {
  const val = env?.[key];
  return typeof val === 'string' ? val.trim() : '';
}

async function resolveSessionSecret(env) {
  const explicit = envStr(env, 'ADMIN_SESSION_SECRET');
  if (explicit) return explicit;
  const password = envStr(env, 'ADMIN_PASSWORD');
  if (!password) return '';
  const digest = await crypto.subtle.digest('SHA-256', utf8ToBytes(`${SESSION_DERIVE_PREFIX}${password}`));
  return bytesToHex(new Uint8Array(digest));
}

async function verifyAdminPassword(input, expected) {
  if (typeof input !== 'string' || typeof expected !== 'string' || !input || !expected) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', utf8ToBytes(input)),
    crypto.subtle.digest('SHA-256', utf8ToBytes(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

async function verifySessionJwt(token, secret, nowSec) {
  if (!secret) throw new Error('session secret missing');
  if (typeof token !== 'string' || !token) throw new Error('token missing');

  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const [headerB64, payloadB64, sigB64] = parts;

  let header;
  try {
    header = JSON.parse(bytesToUtf8(b64urlToBytes(headerB64)));
  } catch {
    throw new Error('header not json');
  }
  if (header?.alg !== ALG) throw new Error('unsupported alg');

  const key = await crypto.subtle.importKey(
    'raw',
    utf8ToBytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  let actual;
  try {
    actual = b64urlToBytes(sigB64);
  } catch {
    throw new Error('malformed signature');
  }
  const ok = await crypto.subtle.verify('HMAC', key, actual, utf8ToBytes(`${headerB64}.${payloadB64}`));
  if (!ok) throw new Error('signature mismatch');

  let payload;
  try {
    payload = JSON.parse(bytesToUtf8(b64urlToBytes(payloadB64)));
  } catch {
    throw new Error('payload not json');
  }
  if (payload?.sub !== 'admin') throw new Error('invalid subject');
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) throw new Error('expired');
  return payload;
}

function readCookie(headers, key) {
  const raw = headers.get('cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === key) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

function readBearerToken(headers) {
  const auth = headers.get('authorization');
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() : null;
}

export async function isArtifactRequestAuthenticated(request, env, nowMs = Date.now()) {
  const adminPassword = envStr(env, 'ADMIN_PASSWORD');
  if (!adminPassword) return false;
  const secret = await resolveSessionSecret(env);
  if (!secret) return false;
  const nowSec = Math.floor(nowMs / 1000);

  const cookieToken = readCookie(request.headers, COOKIE_NAME);
  if (cookieToken) {
    try {
      await verifySessionJwt(cookieToken, secret, nowSec);
      return true;
    } catch {
      // Fall through to Bearer token check
    }
  }

  const bearer = readBearerToken(request.headers);
  if (bearer) {
    if (await verifyAdminPassword(bearer, adminPassword)) return true;
    try {
      await verifySessionJwt(bearer, secret, nowSec);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function redactErrorDetail(raw) {
  return String(raw || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .trim()
    .slice(0, 300);
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function encodePathSegments(relPath) {
  return relPath.split('/').map(seg => encodeURIComponent(seg)).join('/');
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRemainingTtl(expiresAt, now) {
  const ms = Math.max(0, expiresAt - now);
  const hours = Math.floor(ms / (60 * 60 * 1000));
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (days > 0) return `${days}d ${remHours}h`;
  return `${hours}h`;
}

function parseArtifactUrl(pathname) {
  if (pathname === '/artifacts' || pathname === '/artifacts/') {
    return { kind: 'list' };
  }
  if (!pathname.startsWith('/artifacts/')) {
    return { kind: 'invalid' };
  }

  const rest = pathname.slice('/artifacts/'.length);
  const hasTrailingSlash = rest.endsWith('/');
  const stripped = hasTrailingSlash ? rest.slice(0, -1) : rest;
  if (!stripped || stripped.includes('\0') || stripped.includes('\\')) {
    return { kind: 'invalid' };
  }

  const rawParts = stripped.split('/');
  const parts = [];
  for (const part of rawParts) {
    if (!part) return { kind: 'invalid' };
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return { kind: 'invalid' };
    }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      return { kind: 'invalid' };
    }
    parts.push(decoded);
  }

  const id = parts[0];
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) {
    return { kind: 'invalid' };
  }

  if (parts.length === 1) {
    return { kind: 'bundle', id, hasTrailingSlash };
  }
  return { kind: 'file', id, relPath: parts.slice(1).join('/') };
}

function normalizeManifestForRead(raw) {
  const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const sessions = root.sessions && typeof root.sessions === 'object' ? root.sessions : {};
  const state = root.state && typeof root.state === 'object' ? root.state : {};
  const artifacts = root.artifacts && typeof root.artifacts === 'object' ? root.artifacts : {};
  return {
    version: 1,
    updatedAt: Number(root.updatedAt) || 0,
    sessions,
    state,
    artifacts,
  };
}

function computeQuota(manifest) {
  let sessionsBytes = 0;
  for (const entry of Object.values(manifest.sessions)) {
    sessionsBytes += Math.max(0, Number(entry?.bytes) || 0);
  }
  let stateBytes = 0;
  for (const entry of Object.values(manifest.state)) {
    stateBytes += Math.max(0, Number(entry?.bytes) || 0);
  }
  let artifactsBytes = 0;
  for (const entry of Object.values(manifest.artifacts)) {
    artifactsBytes += Math.max(0, Number(entry?.totalBytes) || 0);
  }
  const sessionsTotalBytes = sessionsBytes + stateBytes;
  const totalBytes = sessionsTotalBytes + artifactsBytes;
  const artifactCapBytes = Math.max(0, TOTAL_SOFT_QUOTA_BYTES - sessionsTotalBytes);
  return {
    sessionsBytes,
    stateBytes,
    sessionsTotalBytes,
    artifactsBytes,
    totalBytes,
    artifactCapBytes,
    totalQuotaBytes: TOTAL_SOFT_QUOTA_BYTES,
    sessionsQuotaBytes: SESSIONS_SOFT_QUOTA_BYTES,
  };
}

function buildAttachmentDisposition(relPath) {
  const filename = relPath.split('/').pop() || 'artifact';
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function parseByteRange(rangeHeader, totalLength) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!match) return { invalid: true };
  const [, startRaw, endRaw] = match;
  if (startRaw === '' && endRaw === '') return { invalid: true };

  if (startRaw === '') {
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    const start = Math.max(0, totalLength - suffix);
    const end = totalLength - 1;
    return start <= end ? { start, end } : { invalid: true };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalLength) {
    return { invalid: true };
  }
  const end = endRaw === ''
    ? totalLength - 1
    : Math.min(totalLength - 1, Number.parseInt(endRaw, 10));
  if (!Number.isFinite(end) || end < start) {
    return { invalid: true };
  }
  return { start, end };
}

function contentSecurityPolicyForMime(contentType, download) {
  if (download) return null;
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'image/svg+xml') {
    return "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  }
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'";
  }
  return null;
}

async function serveBlobFile(store, fileEntry, relPath, request, method, download) {
  const fileSize = Math.max(0, Number(fileEntry.bytes) || 0);
  const supportsRange = fileSize > 0 && fileSize <= EDGE_RANGE_MAX_BYTES;
  const csp = contentSecurityPolicyForMime(fileEntry.contentType, download);
  const headers = {
    'Content-Type': fileEntry.contentType || 'application/octet-stream',
    'Accept-Ranges': supportsRange ? 'bytes' : 'none',
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(csp ? { 'Content-Security-Policy': csp } : {}),
  };
  if (download) {
    headers['Content-Disposition'] = buildAttachmentDisposition(relPath);
  }

  if (method === 'HEAD') {
    if (typeof store.getMetadata === 'function') {
      const meta = await store.getMetadata(fileEntry.blobKey, { consistency: 'strong' });
      if (!meta) {
        return jsonResponse({ error: 'not_found', message: 'Artifact blob object missing' }, 404);
      }
    } else if (supportsRange) {
      const ab = await store.get(fileEntry.blobKey, { type: 'arrayBuffer', consistency: 'strong' });
      if (!ab) {
        return jsonResponse({ error: 'not_found', message: 'Artifact blob object missing' }, 404);
      }
    }
    return new Response(null, {
      status: 200,
      headers: {
        ...headers,
        'Content-Length': String(fileSize),
      },
    });
  }

  const rangeHeader = request.headers.get('range');
  if (rangeHeader && supportsRange) {
    const ab = await store.get(fileEntry.blobKey, { type: 'arrayBuffer', consistency: 'strong' });
    if (!ab) {
      return jsonResponse({ error: 'not_found', message: 'Artifact blob object missing' }, 404);
    }
    const totalLength = ab.byteLength;
    if (totalLength > 0) {
      const parsed = parseByteRange(rangeHeader, totalLength);
      if (parsed.invalid) {
        return new Response(null, {
          status: 416,
          headers: {
            ...headers,
            'Content-Range': `bytes */${totalLength}`,
          },
        });
      }
      const { start, end } = parsed;
      const chunkLen = end - start + 1;
      return new Response(ab.slice(start, end + 1), {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${totalLength}`,
          'Content-Length': String(chunkLen),
        },
      });
    }
  }

  const stream = await store.get(fileEntry.blobKey, { type: 'stream', consistency: 'strong' });
  if (!stream) {
    return jsonResponse({ error: 'not_found', message: 'Artifact blob object missing' }, 404);
  }

  return new Response(stream, {
    status: 200,
    headers: {
      ...headers,
      ...(fileSize > 0 ? { 'Content-Length': String(fileSize) } : {}),
    },
  });
}

function sharedShellStyles() {
  return `<style>
    :root {
      color-scheme: light dark;
      --bg: #f4f6fa; --card: #ffffff; --border: #e3e8f0; --text: #181c25;
      --muted: #64748b; --accent: #3b63f6; --accent-soft: rgba(59,99,246,.12);
      --ok: #16a34a; --danger: #dc2626;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0e1117; --card: #161b22; --border: #2a313c; --text: #e6edf3;
        --muted: #8b949e; --accent: #587bff; --accent-soft: rgba(88,123,255,.15);
        --ok: #4ade80; --danger: #f87171;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px 18px 48px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); }
    .wrap { max-width: 920px; margin: 0 auto; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 22px; }
    .muted { color: var(--muted); font-size: 13px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; margin-bottom: 14px; }
    .bar { height: 10px; border-radius: 999px; background: var(--border); overflow: hidden; display: flex; margin: 10px 0 8px; }
    .bar-sess { background: var(--accent); }
    .bar-art { background: #10b981; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 11px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: var(--text); font-size: 12.5px; cursor: pointer; text-decoration: none; }
    .btn:hover:not(:disabled) { border-color: var(--accent); text-decoration: none; }
    .btn:disabled { opacity: .55; cursor: wait; }
    .btn-danger { color: var(--danger); }
    .btn-danger-solid { border-color: var(--danger); background: var(--danger); color: #fff; font-weight: 600; }
    .btn-primary-solid { border-color: var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
    .files { list-style: none; padding: 0; margin: 10px 0 0; }
    .files li { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; padding: 7px 0; border-top: 1px solid var(--border); font-size: 13.5px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .modal-backdrop { position: fixed; inset: 0; z-index: 9999; display: grid; place-items: center; padding: 20px; background: rgba(15, 17, 23, .46); backdrop-filter: blur(2px); }
    .modal-backdrop[hidden] { display: none !important; }
    .modal-card { width: min(440px, 100%); background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 20px 22px; box-shadow: 0 22px 60px rgba(0,0,0,.28); }
    .modal-card h2 { margin: 0 0 8px; font-size: 17px; }
    .modal-card p { margin: 0 0 18px; color: var(--muted); font-size: 13.5px; line-height: 1.6; overflow-wrap: anywhere; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
    #toast { position: fixed; right: 20px; bottom: 20px; z-index: 10000; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--border); background: var(--card); color: var(--text); font-size: 13px; box-shadow: 0 12px 32px rgba(0,0,0,.18); }
    #toast[hidden] { display: none !important; }
    #toast[data-kind="error"] { border-color: var(--danger); color: var(--danger); }
  </style>`;
}

function sharedUiScaffoldAndScript() {
  return `
  <div id="confirm-modal" class="modal-backdrop" hidden>
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
      <h2 id="confirm-title"></h2>
      <p id="confirm-body"></p>
      <div class="modal-actions">
        <button id="confirm-cancel" class="btn" type="button">取消</button>
        <button id="confirm-ok" class="btn" type="button">确认</button>
      </div>
    </div>
  </div>
  <div id="toast" role="status" aria-live="polite" hidden></div>
  <script>
    (() => {
      const modal = document.getElementById('confirm-modal');
      const titleEl = document.getElementById('confirm-title');
      const bodyEl = document.getElementById('confirm-body');
      const cancelBtn = document.getElementById('confirm-cancel');
      const okBtn = document.getElementById('confirm-ok');
      const toastEl = document.getElementById('toast');
      let pendingAction = null;
      let toastTimer = 0;

      const showToast = (msg, kind = 'ok') => {
        if (!toastEl) return;
        toastEl.textContent = msg;
        toastEl.dataset.kind = kind;
        toastEl.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
      };

      const closeModal = () => {
        if (!modal) return;
        modal.hidden = true;
        okBtn.disabled = false;
        pendingAction = null;
      };

      const openConfirm = ({ title, body, okText, danger, onConfirm }) => {
        titleEl.textContent = title;
        bodyEl.textContent = body;
        okBtn.textContent = okText;
        okBtn.className = danger ? 'btn btn-danger-solid' : 'btn btn-primary-solid';
        okBtn.disabled = false;
        pendingAction = onConfirm;
        modal.hidden = false;
        okBtn.focus();
      };

      const copyText = async (text) => {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          try {
            await navigator.clipboard.writeText(text);
            return true;
          } catch {
            // Fall through to execCommand fallback
          }
        }
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          const copied = document.execCommand('copy');
          ta.remove();
          return copied;
        } catch {
          return false;
        }
      };

      cancelBtn?.addEventListener('click', closeModal);
      modal?.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal && !modal.hidden) closeModal(); });

      okBtn?.addEventListener('click', async () => {
        if (!pendingAction) return;
        okBtn.disabled = true;
        try {
          await pendingAction();
          closeModal();
        } catch (err) {
          okBtn.disabled = false;
          showToast(err instanceof Error ? err.message : String(err), 'error');
        }
      });

      document.addEventListener('click', async (e) => {
        const copyBtn = e.target.closest('[data-copy-path]');
        if (copyBtn) {
          const rel = copyBtn.getAttribute('data-copy-path') || '';
          const ok = await copyText(location.origin + rel);
          showToast(ok ? '已复制链接到剪贴板' : '复制失败，请手动复制', ok ? 'ok' : 'error');
          return;
        }
        const delBtn = e.target.closest('[data-delete-id]');
        if (delBtn) {
          const id = delBtn.getAttribute('data-delete-id') || '';
          openConfirm({
            title: '删除产物',
            body: '确认从 EdgeOne Blob 永久删除产物「' + id + '」？此操作不可恢复。',
            okText: '确认删除',
            danger: true,
            onConfirm: async () => {
              const res = await fetch('/artifacts/' + encodeURIComponent(id), { method: 'DELETE' });
              if (!res.ok) throw new Error('删除失败: HTTP ' + res.status);
              location.reload();
            },
          });
          return;
        }
        const purgeBtn = e.target.closest('[data-purge-expired]');
        if (purgeBtn) {
          const count = Number(purgeBtn.getAttribute('data-purge-expired') || '0');
          if (count <= 0) {
            showToast('暂无过期产物需要清理');
            return;
          }
          openConfirm({
            title: '清理过期产物',
            body: '发现 ' + count + ' 个已过期的产物记录及对应 Blob 对象，是否立即清理释放空间？',
            okText: '立即清理',
            danger: false,
            onConfirm: async () => {
              const res = await fetch('/artifacts/?expired=1', { method: 'DELETE' });
              if (!res.ok) throw new Error('清理失败: HTTP ' + res.status);
              const data = await res.json().catch(() => ({}));
              showToast('已清理 ' + (data.purged ?? count) + ' 个过期产物');
              setTimeout(() => location.reload(), 500);
            },
          });
        }
      });
    })();
  </script>`;
}

function renderDashboardHtml(quota, activeArtifacts, expiredCount, now) {
  const sessPct = Math.min(100, (quota.sessionsTotalBytes / quota.totalQuotaBytes) * 100).toFixed(2);
  const artPct = Math.min(100 - Number(sessPct), (quota.artifactsBytes / quota.totalQuotaBytes) * 100).toFixed(2);

  const cardsHtml = activeArtifacts.length === 0
    ? '<div class="card"><p class="muted" style="margin:0">暂无活跃产物（所有产物默认保留 7 天自动清理）。</p></div>'
    : activeArtifacts.map(item => {
        const files = Array.isArray(item.files) ? item.files : [];
        const entryHref = item.entry
          ? `/artifacts/${encodeURIComponent(item.id)}/${encodePathSegments(item.entry)}`
          : `/artifacts/${encodeURIComponent(item.id)}/`;
        const fileRows = files.map(file => {
          const href = `/artifacts/${encodeURIComponent(item.id)}/${encodePathSegments(file.relPath)}`;
          return `<li>
            <span><a href="${href}">${escapeHtml(file.relPath)}</a> <span class="muted">(${formatBytes(file.bytes)})</span></span>
            <span style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn" type="button" data-copy-path="${escapeHtml(href)}">复制直链</button>
              <button class="btn" type="button" data-copy-path="${escapeHtml(href)}?download=1">复制下载</button>
              <a class="btn" href="${href}?download=1">下载</a>
            </span>
          </li>`;
        }).join('');
        return `<section class="card" data-id="${escapeHtml(item.id)}">
          <div class="row">
            <div>
              <strong><a href="${entryHref}">${escapeHtml(item.title || item.id)}</a></strong>
              <div class="muted" style="margin-top:3px">ID: ${escapeHtml(item.id)} · ${formatBytes(item.totalBytes)} · 剩余 ${formatRemainingTtl(item.expiresAt, now)}</div>
            </div>
            <div style="display:flex;gap:8px">
              <a class="btn" href="${entryHref}">打开</a>
              <button class="btn btn-danger" type="button" data-delete-id="${escapeHtml(item.id)}">删除</button>
            </div>
          </div>
          <ul class="files">${fileRows}</ul>
        </section>`;
      }).join('');

  const purgeLabel = expiredCount > 0 ? `清理过期 (${expiredCount})` : '清理过期';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Artifacts - DeepSeek Harness</title>
  ${sharedShellStyles()}
</head>
<body>
  <main class="wrap">
    <div class="top">
      <div>
        <h1>持久化产物仓库 <span class="pill">7 天有效期</span></h1>
        <div class="muted" style="margin-top:4px">dsh-storage 统一配额：对话上限 200 MB + 产物动态余量，合计软上限 300 MB</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" type="button" data-purge-expired="${String(expiredCount)}">${purgeLabel}</button>
        <a class="btn" href="/">返回工作台</a>
        <a class="btn" href="/_auth/logout">退出登录</a>
      </div>
    </div>
    <section class="card">
      <div class="row">
        <strong>总用量 ${formatBytes(quota.totalBytes)} / 300.00 MB</strong>
        <span class="muted">对话/状态 ${formatBytes(quota.sessionsTotalBytes)} · 产物 ${formatBytes(quota.artifactsBytes)}（当前上限 ${formatBytes(quota.artifactCapBytes)}）</span>
      </div>
      <div class="bar">
        <div class="bar-sess" style="width:${sessPct}%"></div>
        <div class="bar-art" style="width:${artPct}%"></div>
      </div>
    </section>
    ${cardsHtml}
  </main>
  ${sharedUiScaffoldAndScript()}
</body>
</html>`;
}

function renderBundleIndexHtml(entry, now) {
  const files = Array.isArray(entry.files) ? entry.files : [];
  const fileRows = files.map(file => {
    const relHref = encodePathSegments(file.relPath);
    const absHref = `/artifacts/${encodeURIComponent(entry.id)}/${relHref}`;
    return `<li>
      <span><a href="${relHref}">${escapeHtml(file.relPath)}</a> <span class="muted">(${formatBytes(file.bytes)} · ${escapeHtml(file.contentType || 'application/octet-stream')})</span></span>
      <span style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn" type="button" data-copy-path="${escapeHtml(absHref)}">复制直链</button>
        <button class="btn" type="button" data-copy-path="${escapeHtml(absHref)}?download=1">复制下载</button>
        <a class="btn" href="${relHref}">查看</a>
        <a class="btn" href="${relHref}?download=1">下载</a>
      </span>
    </li>`;
  }).join('');

  const expMs = Number(entry.expiresAt);
  const expText = Number.isFinite(expMs) ? new Date(expMs).toISOString() : '未知';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(entry.title || entry.id)} - Artifacts</title>
  ${sharedShellStyles()}
</head>
<body>
  <main class="wrap">
    <div class="top">
      <div>
        <h1>${escapeHtml(entry.title || entry.id)} <span class="pill">剩余 ${formatRemainingTtl(entry.expiresAt, now)}</span></h1>
        <div class="muted" style="margin-top:4px">共 ${files.length} 个文件 · 总大小 ${formatBytes(entry.totalBytes)} · 过期时间 ${escapeHtml(expText)}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="btn" href="/artifacts/">所有产物</a>
        <a class="btn" href="/">返回工作台</a>
      </div>
    </div>
    <section class="card">
      <ul class="files" style="margin-top:0">${fileRows}</ul>
    </section>
  </main>
  ${sharedUiScaffoldAndScript()}
</body>
</html>`;
}

export async function handleArtifactsRequest(context, getBlobStore, now = Date.now()) {
  try {
    const request = context.request;
    const env = context.env || {};

    if (!envStr(env, 'ADMIN_PASSWORD')) {
      return jsonResponse({ error: 'auth_not_configured', message: 'ADMIN_PASSWORD is not configured' }, 503);
    }
    if (!await isArtifactRequestAuthenticated(request, env, now)) {
      return jsonResponse({ error: 'unauthorized', reason: 'authentication required' }, 401);
    }

    const method = (request.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'DELETE'].includes(method)) {
      return jsonResponse({ error: 'method_not_allowed' }, 405);
    }

    const url = new URL(request.url);
    const route = parseArtifactUrl(url.pathname);
    if (route.kind === 'invalid') {
      return jsonResponse({ error: 'bad_request', message: 'Invalid artifact path' }, 400);
    }

    if (route.kind === 'bundle' && (method === 'GET' || method === 'HEAD') && !route.hasTrailingSlash) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `/artifacts/${encodeURIComponent(route.id)}/${url.search}`,
          'Cache-Control': 'no-store',
        },
      });
    }

    let store;
    try {
      store = await getBlobStore();
    } catch (error) {
      return jsonResponse(
        { error: 'blob_unavailable', message: redactErrorDetail(error instanceof Error ? error.message : String(error)) || 'Blob store unavailable' },
        502,
      );
    }

    const rawManifest = await store.get(MANIFEST_KEY, { type: 'json', consistency: 'strong' });
    const manifest = normalizeManifestForRead(rawManifest);

    if (route.kind === 'list') {
      if (method === 'DELETE') {
        if (url.searchParams.get('expired') !== '1') {
          return jsonResponse({ error: 'method_not_allowed' }, 405);
        }
        const expiredIds = [];
        const keysToDelete = [];
        for (const [id, item] of Object.entries(manifest.artifacts)) {
          if (!item || !(Number(item.expiresAt) > now)) {
            expiredIds.push(id);
            const itemFiles = Array.isArray(item?.files) ? item.files : [];
            for (const file of itemFiles) {
              if (file?.blobKey) keysToDelete.push(file.blobKey);
            }
          }
        }
        if (keysToDelete.length > 0) {
          await Promise.allSettled(keysToDelete.map(key => store.delete(key)));
        }
        let purged = 0;
        if (expiredIds.length > 0) {
          const freshManifest = normalizeManifestForRead(
            await store.get(MANIFEST_KEY, { type: 'json', consistency: 'strong' }),
          );
          for (const id of expiredIds) {
            const freshItem = freshManifest.artifacts[id];
            if (!freshItem || !(Number(freshItem.expiresAt) > now)) {
              if (id in freshManifest.artifacts) {
                delete freshManifest.artifacts[id];
                purged += 1;
              }
            }
          }
          if (purged > 0) {
            freshManifest.updatedAt = now;
            await store.setJSON(MANIFEST_KEY, freshManifest, { cacheControl: 'no-store' });
          }
        }
        return jsonResponse({ ok: true, purged }, 200);
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      }
      const quota = computeQuota(manifest);
      const allArtifacts = Object.values(manifest.artifacts);
      const active = allArtifacts
        .filter(item => item && Number(item.expiresAt) > now)
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      const expiredCount = allArtifacts.length - active.length;

      const wantsJson = url.searchParams.get('format') === 'json'
        || (request.headers.get('accept') || '').toLowerCase().includes('application/json');
      if (wantsJson) {
        const sessionsCount = Object.keys(manifest.sessions).length;
        const stateCount = Object.keys(manifest.state).length;
        const gateway = buildGatewaySummary(env);
        return new Response(
          method === 'HEAD'
            ? null
            : JSON.stringify({ quota, sessionsCount, stateCount, gateway, artifacts: active }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          },
        );
      }

      const html = renderDashboardHtml(quota, active, expiredCount, now);
      return new Response(method === 'HEAD' ? null : html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    const entry = manifest.artifacts[route.id];
    if (!entry) {
      return jsonResponse({ error: 'not_found', message: 'Artifact not found' }, 404);
    }

    if (route.kind === 'bundle' && method === 'DELETE') {
      const files = Array.isArray(entry.files) ? entry.files : [];
      await Promise.allSettled(files.map(file => store.delete(file.blobKey)));
      const freshManifest = normalizeManifestForRead(
        await store.get(MANIFEST_KEY, { type: 'json', consistency: 'strong' }),
      );
      delete freshManifest.artifacts[route.id];
      freshManifest.updatedAt = now;
      await store.setJSON(MANIFEST_KEY, freshManifest, { cacheControl: 'no-store' });
      return jsonResponse({ ok: true, id: route.id }, 200);
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return jsonResponse({ error: 'method_not_allowed' }, 405);
    }

    if (!(Number(entry.expiresAt) > now)) {
      return jsonResponse({ error: 'not_found', message: 'Artifact expired' }, 404);
    }

    const files = Array.isArray(entry.files) ? entry.files : [];
    const download = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';

    if (route.kind === 'bundle') {
      const indexFile = files.find(f => f.relPath === 'index.html');
      if (indexFile) {
        return serveBlobFile(store, indexFile, 'index.html', request, method, download);
      }
      const html = renderBundleIndexHtml(entry, now);
      return new Response(method === 'HEAD' ? null : html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'private, max-age=300',
        },
      });
    }

    const targetFile = files.find(f => f.relPath === route.relPath);
    if (!targetFile) {
      return jsonResponse({ error: 'not_found', message: 'File not found in artifact bundle' }, 404);
    }
    return serveBlobFile(store, targetFile, route.relPath, request, method, download);
  } catch (error) {
    const detail = redactErrorDetail(error instanceof Error ? error.message : String(error)) || 'Unknown error';
    return jsonResponse({ error: 'artifact_handler_error', detail }, 500);
  }
}
