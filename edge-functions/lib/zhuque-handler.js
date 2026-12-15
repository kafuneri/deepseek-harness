/**
 * Edge V8 handler for Zhuque AIGC content detection (/toolbox/zhuque).
 * Runs at Edge (0 Agent / 0 Sandbox cost), calling Makers Models @makers/zhuque-text.
 */

import {
  envStr,
  isArtifactRequestAuthenticated,
  jsonResponse,
  redactErrorDetail,
} from './artifacts-handler.js';

export { redactErrorDetail };

const DEFAULT_MAKERS_MODELS_BASE_URL = 'https://ai-gateway.edgeone.link/v1';
const IMAGE_PORTAL_URL = 'https://matrix.tencent.com/ai-detect/';
const MAX_TEXT_CHARS = 50_000;

function resolveBaseUrl(env) {
  const raw = envStr(env, 'MAKERS_MODELS_BASE_URL') || DEFAULT_MAKERS_MODELS_BASE_URL;
  return raw.replace(/\/+$/, '');
}

function resolveHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return 'ai-gateway.edgeone.link';
  }
}

function redactDetail(raw) {
  return redactErrorDetail(raw);
}

export async function handleZhuqueRequest(context, nowMs = Date.now()) {
  try {
    const request = context.request;
    const env = context.env || {};

    if (!envStr(env, 'ADMIN_PASSWORD')) {
      return jsonResponse({ error: 'auth_not_configured', message: 'ADMIN_PASSWORD is not configured' }, 503);
    }
    if (!await isArtifactRequestAuthenticated(request, env, nowMs)) {
      return jsonResponse({ error: 'unauthorized', reason: 'authentication required' }, 401);
    }

    const method = (request.method || 'GET').toUpperCase();
    const baseUrl = resolveBaseUrl(env);
    const baseUrlHost = resolveHost(baseUrl);
    const envKey = envStr(env, 'MAKERS_MODELS_API_KEY');

    if (method === 'GET') {
      return jsonResponse({
        ok: true,
        configured: Boolean(envKey),
        baseUrlHost,
        endpoint: '/v1/providers/zhuque-text/classify',
        supportedModes: ['text'],
        maxTextChars: MAX_TEXT_CHARS,
        imagePortalUrl: IMAGE_PORTAL_URL,
      }, 200);
    }

    if (method !== 'POST') {
      return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: 'invalid_json', message: '请求体必须是有效 JSON' }, 400);
    }

    const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!rawText) {
      return jsonResponse({ ok: false, error: 'invalid_text', message: '请输入待检测的文本内容' }, 400);
    }
    if (rawText.length > MAX_TEXT_CHARS) {
      return jsonResponse(
        { ok: false, error: 'text_too_long', message: `单次文本检测上限为 ${MAX_TEXT_CHARS} 字符` },
        400,
      );
    }

    const headerKey = (request.headers.get('x-makers-models-key') || '').trim();
    const apiKey = envKey || headerKey;
    if (!apiKey) {
      return jsonResponse({
        ok: false,
        error: 'makers_models_key_missing',
        message: '未配置 MAKERS_MODELS_API_KEY 环境变量（也可在页面填入临时 Key），请在 EdgeOne 控制台添加 Makers Models API Key 后重试。',
      }, 503);
    }

    const isMerge = body?.is_merge === true;
    let upstream;
    try {
      upstream = await fetch(`${baseUrl}/providers/zhuque-text/classify`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: rawText,
          is_merge: isMerge,
        }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (fetchErr) {
      if (fetchErr && typeof fetchErr === 'object' && (fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError')) {
        return jsonResponse({
          ok: false,
          error: 'zhuque_timeout',
          message: '朱雀检测网关请求超时，请稍后重试',
        }, 504);
      }
      throw fetchErr;
    }

    const rawResp = await upstream.text();
    let parsed = null;
    try {
      parsed = rawResp ? JSON.parse(rawResp) : null;
    } catch {
      parsed = null;
    }

    if (!upstream.ok) {
      const parsedErrorText = typeof parsed?.error === 'string'
        ? parsed.error
        : typeof parsed?.error?.message === 'string'
          ? parsed.error.message
          : '';
      const detail = redactDetail(parsed?.message || parsed?.msg || parsedErrorText || rawResp || `HTTP ${upstream.status}`);
      return jsonResponse({
        ok: false,
        error: 'zhuque_upstream_error',
        status: upstream.status,
        message: detail || `朱雀网关返回 HTTP ${upstream.status}`,
      }, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502);
    }

    const labelsRatioRaw = parsed?.labels_ratio && typeof parsed.labels_ratio === 'object' ? parsed.labels_ratio : {};
    const labelsRatio = {
      human: Number(labelsRatioRaw['0'] ?? 0),
      ai: Number(labelsRatioRaw['1'] ?? 0),
      suspected: Number(labelsRatioRaw['2'] ?? 0),
    };
    const segments = Array.isArray(parsed?.segment_labels)
      ? parsed.segment_labels.map(seg => ({
          text: String(seg?.text || ''),
          label: Number(seg?.label ?? 0),
          conf: Number(seg?.conf ?? 0),
          order: Number(seg?.order ?? 0),
          ...(Array.isArray(seg?.position) ? { position: seg.position } : {}),
        }))
      : [];

    return jsonResponse({
      ok: true,
      status: String(parsed?.status || 'success'),
      isMerge,
      softmaxConfidence: Number(parsed?.softmax_confidence ?? 0),
      ratioConfidence: Number(parsed?.ratio_confidence ?? 0),
      labelsRatio,
      segments,
      usage: {
        chars: Number(parsed?.usage?.total_tokens ?? rawText.length),
        makersTokens: Number(parsed?.makers_models_usage?.total_tokens ?? 0),
      },
      ...(parsed?.msg ? { msg: String(parsed.msg) } : {}),
    }, 200);
  } catch (error) {
    return jsonResponse({
      ok: false,
      error: 'zhuque_handler_error',
      message: redactDetail(error instanceof Error ? error.message : String(error)) || 'Unknown error',
    }, 500);
  }
}
