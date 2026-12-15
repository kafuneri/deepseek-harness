/**
 * EdgeOne Makers Edge Middleware
 * ==============================
 *
 * Edge V8 runtime auth gate for personal DeepSeek Harness deployment.
 * Constraints: Web Crypto API only (globalThis.crypto.subtle), no node:* imports,
 * no process.*, read secrets from context.env.
 */

export const COOKIE_NAME = 'dsh_admin_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_ARTIFACT_CONVERSATION_ID = 'dsh-admin-workspace';
const ALG = 'HS256';
const SESSION_DERIVE_PREFIX = 'dsh-makers-session-v1:';

function utf8ToBytes(str) {
  return new TextEncoder().encode(str);
}

function bytesToUtf8(bytes) {
  return new TextDecoder().decode(bytes);
}

function bytesToB64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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

function envStr(env, key) {
  const val = env?.[key];
  return typeof val === 'string' ? val.trim() : '';
}

export async function resolveSessionSecret(env) {
  const explicit = envStr(env, 'ADMIN_SESSION_SECRET');
  if (explicit) return explicit;
  const password = envStr(env, 'ADMIN_PASSWORD');
  if (!password) return '';
  const digest = await crypto.subtle.digest('SHA-256', utf8ToBytes(`${SESSION_DERIVE_PREFIX}${password}`));
  return bytesToHex(new Uint8Array(digest));
}

export async function verifyAdminPassword(input, expected) {
  if (typeof input !== 'string' || typeof expected !== 'string') return false;
  if (!input || !expected) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', utf8ToBytes(input)),
    crypto.subtle.digest('SHA-256', utf8ToBytes(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

async function importHmacKey(secret, usages = ['sign', 'verify']) {
  return crypto.subtle.importKey(
    'raw',
    utf8ToBytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

export async function signSessionJwt(secret, ttlSec = SESSION_TTL_SECONDS) {
  if (!secret) throw new Error('ADMIN_SESSION_SECRET missing');
  const now = Math.floor(Date.now() / 1000);
  const headerB64 = bytesToB64url(utf8ToBytes(JSON.stringify({ alg: ALG, typ: 'JWT' })));
  const payloadB64 = bytesToB64url(utf8ToBytes(JSON.stringify({ sub: 'admin', iat: now, exp: now + ttlSec })));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8ToBytes(signingInput)));
  return `${signingInput}.${bytesToB64url(sig)}`;
}

export async function verifySessionJwt(token, secret) {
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

  const key = await importHmacKey(secret, ['verify']);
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
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw new Error('expired');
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

export async function isRequestAuthenticated(request, env) {
  const adminPassword = envStr(env, 'ADMIN_PASSWORD');
  if (!adminPassword) return false;
  const secret = await resolveSessionSecret(env);
  if (!secret) return false;

  const cookieToken = readCookie(request.headers, COOKIE_NAME);
  if (cookieToken) {
    try {
      await verifySessionJwt(cookieToken, secret);
      return true;
    } catch {
      // Fall through to Bearer token check
    }
  }

  const bearer = readBearerToken(request.headers);
  if (bearer) {
    if (await verifyAdminPassword(bearer, adminPassword)) return true;
    try {
      await verifySessionJwt(bearer, secret);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function cookieHeader(value, maxAge, isHttps) {
  const parts = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    `Max-Age=${String(maxAge)}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function renderHtmlPage({ title, heading, subtitle, bodyHtml }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f6fa;
      --card: #ffffff;
      --border: #e3e8f0;
      --text: #181c25;
      --muted: #64748b;
      --accent: #3b63f6;
      --accent-hover: #2d53e0;
      --input-bg: #f8fafc;
      --danger: #dc2626;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0e1117;
        --card: #161b22;
        --border: #2a313c;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #4d74ff;
        --accent-hover: #6487ff;
        --input-bg: #0d1117;
        --danger: #f87171;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    .card {
      width: 100%;
      max-width: 390px;
      padding: 28px 26px 24px;
      border-radius: 16px;
      border: 1px solid var(--border);
      background: var(--card);
      box-shadow: 0 18px 46px rgba(0, 0, 0, .08);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: rgba(59, 99, 246, .12);
      color: var(--accent);
      margin-bottom: 14px;
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 700; letter-spacing: -.01em; }
    p.sub { margin: 0 0 20px; font-size: 13.5px; line-height: 1.55; color: var(--muted); }
    label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 7px; }
    input[type="password"] {
      width: 100%;
      height: 42px;
      padding: 0 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      color: var(--text);
      font-size: 14px;
      outline: none;
      transition: border-color .15s, box-shadow .15s;
    }
    input[type="password"]:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(59, 99, 246, .16);
    }
    button {
      margin-top: 14px;
      width: 100%;
      height: 42px;
      border: none;
      border-radius: 10px;
      background: var(--accent);
      color: #fff;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background .15s, opacity .15s;
    }
    button:hover:not(:disabled) { background: var(--accent-hover); }
    button:disabled { opacity: .65; cursor: wait; }
    .err {
      min-height: 20px;
      margin-top: 10px;
      font-size: 13px;
      color: var(--danger);
    }
    code {
      padding: 2px 6px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px;
    }
    ol { margin: 0; padding-left: 18px; font-size: 13.5px; line-height: 1.75; color: var(--text); }
    .btn-primary, .btn-secondary {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 10px;
      text-decoration: none;
      cursor: pointer;
      transition: background .15s, border-color .15s;
    }
    .btn-primary {
      width: 100%;
      height: 42px;
      background: var(--accent);
      color: #fff;
      font-size: 14px;
      font-weight: 600;
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 10px;
    }
    .btn-secondary {
      height: 38px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--text);
      font-size: 13.5px;
      font-weight: 500;
    }
    .btn-secondary:hover { border-color: var(--accent); color: var(--accent); }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">EdgeOne Makers · DeepSeek Harness</div>
    <h1>${heading}</h1>
    <p class="sub">${subtitle}</p>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function loginPageResponse() {
  const html = renderHtmlPage({
    title: '访问验证 - DeepSeek Harness',
    heading: '个人工作台验证',
    subtitle: '请输入管理员密码以访问 DeepSeek Harness 与云端沙箱。',
    bodyHtml: `
    <form id="login-form">
      <label for="pwd">访问密码</label>
      <input id="pwd" name="password" type="password" autocomplete="current-password" placeholder="输入 ADMIN_PASSWORD" required autofocus />
      <button id="submit-btn" type="submit">进入工作台</button>
      <div id="err" class="err" role="alert"></div>
    </form>
    <script>
      const form = document.getElementById('login-form');
      const pwd = document.getElementById('pwd');
      const btn = document.getElementById('submit-btn');
      const err = document.getElementById('err');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        err.textContent = '';
        btn.disabled = true;
        try {
          const res = await fetch('/_auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: pwd.value }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            err.textContent = data.error || '验证失败，请重试';
            pwd.focus();
            pwd.select();
            return;
          }
          if (location.pathname === '/_auth/login') location.replace('/');
          else location.reload();
        } catch {
          err.textContent = '网络请求失败，请检查连接后重试';
        } finally {
          btn.disabled = false;
        }
      });
    </script>`,
  });
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function hibernatedPageResponse() {
  const html = renderHtmlPage({
    title: '工作区已保存并休眠 - DeepSeek Harness',
    heading: '工作区已保存并休眠',
    subtitle: '当前对话与设置已同步至 EdgeOne Blob（dsh-storage），云端沙箱与 Agent 长连接已释放，不再消耗免费额度。',
    bodyHtml: `
    <a class="btn-primary" href="/">唤醒工作台</a>
    <div class="btn-row">
      <a class="btn-secondary" href="/artifacts/">产物仓库</a>
      <a class="btn-secondary" href="/_auth/logout">退出登录</a>
    </div>`,
  });
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function notConfiguredPageResponse() {
  const html = renderHtmlPage({
    title: '尚未配置访问密码 - DeepSeek Harness',
    heading: '尚未配置访问密码',
    subtitle: '为防止模型额度与沙箱资源被匿名消耗，系统在未配置环境变量前默认拒绝访问。',
    bodyHtml: `
    <ol>
      <li>打开 EdgeOne Makers 控制台 → 项目设置 → <b>环境变量</b></li>
      <li>添加 <code>ADMIN_PASSWORD</code>（必填，建议 12 位以上）</li>
      <li>添加 <code>ADMIN_SESSION_SECRET</code>（可选，任意随机字符串）</li>
      <li>保存后点击一次<b>重新部署</b>即可登录使用</li>
    </ol>`,
  });
  return new Response(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function parseSubmittedPassword(request) {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  const raw = await request.text();
  if (!raw) return '';
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return new URLSearchParams(raw).get('password') || '';
  }
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.password === 'string' ? parsed.password : '';
  } catch {
    return new URLSearchParams(raw).get('password') || '';
  }
}

function isArtifactPath(path) {
  return path === '/artifacts' || path.startsWith('/artifacts/');
}

function resolveAuthFailDelayMs(env) {
  const raw = envStr(env, 'AUTH_FAIL_DELAY_MS');
  if (!raw) return 600;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return 600;
  return Math.min(Math.max(parsed, 0), 5000);
}

function isAgentArtifactPath(path) {
  return path === '/api/artifact';
}

function isStopPath(path) {
  return path === '/stop' || path.startsWith('/stop/');
}

function isAgentToolboxPath(path) {
  return path === '/toolbox/sandbox' || path === '/toolbox/scrape' || path === '/toolbox/convert';
}

function isAgentBackendPath(path) {
  return path === '/api'
    || path.startsWith('/api/')
    || path === '/rpc'
    || path.startsWith('/rpc/')
    || isStopPath(path)
    || isAgentToolboxPath(path);
}

function isShellOrUiPath(path) {
  return path === '/'
    || path === '/index.html'
    || path === '/dsh.html'
    || path.startsWith('/toolbox-ui/');
}

function isHtmlResourcePath(path, request) {
  return path === '/'
    || path === '/index.html'
    || path === '/dsh.html'
    || path.endsWith('.html')
    || acceptsHtml(request);
}

function generateTempToolboxConversationId() {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return `tb-${Date.now().toString(36)}-${bytesToHex(buf)}`;
}

function acceptsHtml(request) {
  return (request.headers.get('accept') || '').toLowerCase().includes('text/html');
}

export async function middleware(context) {
  const request = context.request;
  const env = context.env || {};
  const url = new URL(request.url);
  const path = url.pathname;
  const method = (request.method || 'GET').toUpperCase();
  const adminPassword = envStr(env, 'ADMIN_PASSWORD');
  const isHttps = url.protocol === 'https:';

  if (path === '/_auth/status') {
    const authenticated = adminPassword ? await isRequestAuthenticated(request, env) : false;
    return jsonResponse({ configured: Boolean(adminPassword), authenticated }, 200);
  }

  if (path === '/_auth/logout') {
    const clearCookie = cookieHeader('', 0, isHttps);
    if (method === 'GET') {
      return new Response(null, {
        status: 302,
        headers: {
          Location: '/',
          'Set-Cookie': clearCookie,
          'Cache-Control': 'no-store',
        },
      });
    }
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  if (!adminPassword) {
    if (
      (isShellOrUiPath(path) && isHtmlResourcePath(path, request))
      || ((path === '/_auth/login' || path === '/_auth/hibernated') && method === 'GET')
      || (method === 'GET' && (isArtifactPath(path) || isAgentArtifactPath(path)) && acceptsHtml(request))
    ) {
      return notConfiguredPageResponse();
    }
    return jsonResponse(
      { error: 'auth_not_configured', message: 'ADMIN_PASSWORD is not configured' },
      503,
    );
  }

  if (path === '/_auth/login') {
    if (method === 'GET') {
      if (await isRequestAuthenticated(request, env)) {
        return new Response(null, {
          status: 302,
          headers: { Location: '/', 'Cache-Control': 'no-store' },
        });
      }
      return loginPageResponse();
    }
    if (method === 'POST') {
      const submitted = await parseSubmittedPassword(request);
      if (!await verifyAdminPassword(submitted, adminPassword)) {
        const delayMs = resolveAuthFailDelayMs(env);
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        return jsonResponse({ ok: false, error: '密码错误' }, 401);
      }
      const secret = await resolveSessionSecret(env);
      const jwt = await signSessionJwt(secret, SESSION_TTL_SECONDS);
      return jsonResponse(
        { ok: true },
        200,
        { 'Set-Cookie': cookieHeader(jwt, SESSION_TTL_SECONDS, isHttps) },
      );
    }
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }

  if (path === '/_auth/hibernated') {
    if (await isRequestAuthenticated(request, env)) {
      return hibernatedPageResponse();
    }
    return new Response(null, {
      status: 302,
      headers: { Location: '/', 'Cache-Control': 'no-store' },
    });
  }

  const authenticated = await isRequestAuthenticated(request, env);

  if (authenticated) {
    if (isAgentBackendPath(path)) {
      const nextHeaders = {
        'x-public-origin': url.origin,
      };
      if (!request.headers.get('makers-conversation-id')) {
        if (isAgentArtifactPath(path) || isStopPath(path)) {
          nextHeaders['makers-conversation-id'] = DEFAULT_ARTIFACT_CONVERSATION_ID;
        } else if (isAgentToolboxPath(path)) {
          nextHeaders['makers-conversation-id'] = generateTempToolboxConversationId();
        }
      }
      return context.next({
        request: {
          headers: nextHeaders,
        },
      });
    }
    return context.next();
  }

  if (isShellOrUiPath(path) && isHtmlResourcePath(path, request)) {
    return loginPageResponse();
  }
  if (method === 'GET' && (isArtifactPath(path) || isAgentArtifactPath(path)) && acceptsHtml(request)) {
    return loginPageResponse();
  }
  return jsonResponse({ error: 'unauthorized', reason: 'authentication required' }, 401);
}

export const config = {
  matcher: [
    '/',
    '/index.html',
    '/dsh.html',
    '/toolbox-ui/:path*',
    '/_auth/:path*',
    '/api/:path*',
    '/rpc/:path*',
    '/stop',
    '/stop/:path*',
    '/toolbox/:path*',
    '/artifacts',
    '/artifacts/:path*',
  ],
};
