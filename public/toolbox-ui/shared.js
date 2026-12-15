(() => {
  const applyTheme = (theme) => {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  };

  try {
    applyTheme(localStorage.getItem('wb-theme'));
  } catch {
    // Ignore storage restriction
  }
  window.addEventListener('storage', (e) => {
    if (e.key === 'wb-theme') applyTheme(e.newValue);
  });

  const escapeHtml = (val) => String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

  const formatBytes = (bytes) => {
    const v = Math.max(0, Number(bytes) || 0);
    if (v < 1024) return `${v} B`;
    if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / 1048576).toFixed(2)} MB`;
  };

  let toastTimer = 0;
  const showToast = (msg, kind = 'ok') => {
    let el = document.getElementById('tb-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'tb-toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.dataset.kind = kind;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  };

  const copyText = async (text) => {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制到剪贴板');
        return true;
      } catch {
        // Fallback below
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      showToast(ok ? '已复制到剪贴板' : '复制失败', ok ? 'ok' : 'error');
      return ok;
    } catch {
      showToast('复制失败', 'error');
      return false;
    }
  };

  const apiJson = async (url, options = {}) => {
    const { headers = {}, ...rest } = options;
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...rest,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    });
    const text = await res.text();
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const trimmed = text.trimStart().toLowerCase();
    if (res.status === 401 || contentType.includes('text/html') || trimmed.startsWith('<!doctype html')) {
      throw new Error('登录状态已过期或未授权，请刷新页面重新登录');
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error((data && (data.message || data.error)) || text.slice(0, 200) || `HTTP ${res.status}`);
    }
    if (!data || typeof data !== 'object') {
      throw new Error('接口返回格式异常（非有效 JSON）');
    }
    return data;
  };

  const fileToBase64 = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(';base64,');
      resolve(idx >= 0 ? res.slice(idx + 8) : res);
    };
    reader.onerror = () => reject(new Error('读取本地文件失败'));
    reader.readAsDataURL(file);
  });

  const uploadViaPresign = async (file, onStage) => {
    if (typeof onStage === 'function') onStage('正在申请 Blob 直传地址…');
    const signed = await apiJson('/toolbox/convert', {
      method: 'POST',
      body: JSON.stringify({
        action: 'presign-upload',
        filename: file.name || 'upload.bin',
        contentType: file.type || 'application/octet-stream',
        bytes: file.size,
      }),
    });
    if (!signed?.uploadUrl || !signed?.tempKey) {
      throw new Error('未获取到有效的 Blob 预签名上传地址');
    }
    if (typeof onStage === 'function') onStage(`正在上传 ${formatBytes(file.size)} 到 EdgeOne Blob…`);
    const putRes = await fetch(signed.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (!putRes.ok) {
      throw new Error(`Blob 直传失败: HTTP ${putRes.status}`);
    }
    return signed.tempKey;
  };

  const renderArtifact = (container, artifact) => {
    if (!container) return;
    if (!artifact || !Array.isArray(artifact.files) || artifact.files.length === 0) {
      container.innerHTML = '';
      container.classList.add('hidden');
      return;
    }
    container.classList.remove('hidden');
    const filesHtml = artifact.files.map((f) => {
      const href = `/artifacts/${encodeURIComponent(artifact.id)}/${f.path.split('/').map(encodeURIComponent).join('/')}`;
      const isImg = (f.contentType || '').startsWith('image/');
      const isAudio = (f.contentType || '').startsWith('audio/');
      return `
        <li>
          <span>
            <a href="${href}" target="_blank" rel="noopener noreferrer">${escapeHtml(f.path)}</a>
            <span class="pill">${formatBytes(f.bytes)}</span>
          </span>
          <span class="row" style="gap:6px">
            <button type="button" class="btn btn-sm" data-copy-url="${escapeHtml(href)}">复制直链</button>
            <a class="btn btn-sm" href="${href}?download=1">下载</a>
          </span>
          ${isImg ? `<div style="flex-basis:100%;margin-top:6px"><img class="preview-media" src="${href}" alt="${escapeHtml(f.path)}" /></div>` : ''}
          ${isAudio ? `<div style="flex-basis:100%;margin-top:6px"><audio controls src="${href}" style="width:100%"></audio></div>` : ''}
        </li>
      `;
    }).join('');

    const dirUrl = `/artifacts/${encodeURIComponent(artifact.id)}/`;
    container.innerHTML = `
      <div class="row-between">
        <div>
          <strong>产物已发布（保留 7 天）</strong>
          <span class="pill accent">${formatBytes(artifact.totalBytes)}</span>
        </div>
        <div class="row" style="gap:6px">
          <a class="btn btn-sm" href="${dirUrl}" target="_blank" rel="noopener noreferrer">目录页</a>
          <a class="btn btn-sm" href="/artifacts/" target="_blank" rel="noopener noreferrer">产物仓库</a>
        </div>
      </div>
      <ul class="file-list">${filesHtml}</ul>
    `;
  };

  document.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('[data-copy-url]');
    if (copyBtn) {
      const rel = copyBtn.getAttribute('data-copy-url') || '';
      copyText(location.origin + rel);
    }
  });

  window.TB = {
    escapeHtml,
    formatBytes,
    showToast,
    copyText,
    apiJson,
    fileToBase64,
    uploadViaPresign,
    renderArtifact,
    INLINE_MAX_BYTES: 3_500_000,
    MAX_FILE_BYTES: 23 * 1024 * 1024,
  };
})();
