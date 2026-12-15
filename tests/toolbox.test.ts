import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guessContentType, publishWorkspaceArtifacts, requestOrigin } from '../agents/_artifacts.ts'
import { createLocalFileBlobStore, loadManifest, type BlobStoreLike } from '../agents/_blob-store.ts'
import {
  extractReadableMarkdownFromHtml,
  resolveAndValidatePublicUrl,
  sanitizeFilename,
  validatePublicHttpUrl,
  writeBinaryToSandbox,
} from '../agents/_toolbox.ts'
import { handleSandboxRequest } from '../agents/toolbox/sandbox.ts'
import { handleScrapeRequest } from '../agents/toolbox/scrape.ts'
import { handleConvertRequest } from '../agents/toolbox/convert.ts'

function unquoteShellArg(raw: string): string {
  if (raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/'\\''/g, "'")
  }
  return raw
}

function splitArgsRespectingQuotes(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]
    if (quote) {
      if (quote === "'" && cmd.slice(i, i + 4) === "'\\''") {
        cur += "'"
        i += 3
        continue
      }
      if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

interface MockSandboxOptions {
  onPython?: (cwd: string, scriptPath: string, files: Map<string, Buffer>) => { exitCode: number; stdout?: string; stderr?: string }
  onCustomShell?: (cwd: string, command: string, files: Map<string, Buffer>) => { exitCode: number; stdout?: string; stderr?: string } | null
}

function createMockSandbox(opts: MockSandboxOptions = {}) {
  const files = new Map<string, Buffer>()
  const commandsRun: Array<{ command: string; cwd?: string }> = []
  let killCount = 0

  function resolvePath(cwd: string | undefined, target: string): string {
    const clean = unquoteShellArg(target).replace(/^\.\//, '')
    if (clean.startsWith('/')) return clean
    return cwd ? `${cwd.replace(/\/+$/, '')}/${clean}` : clean
  }

  return {
    filesMap: files,
    commandsRun,
    getKillCount: () => killCount,
    sandbox: {
      files: {
        async makeDir(_dir: string) {},
        async write(filePath: string, content: string | Uint8Array | ArrayBuffer) {
          const buf = typeof content === 'string'
            ? Buffer.from(content, 'utf8')
            : content instanceof ArrayBuffer
              ? Buffer.from(content)
              : Buffer.from(content)
          files.set(filePath, buf)
        },
        async read(filePath: string) {
          const buf = files.get(filePath)
          if (!buf) throw new Error(`File not found: ${filePath}`)
          return buf.toString('utf8')
        },
      },
      commands: {
        async run(command: string, runOpts?: { cwd?: string; timeout?: number }) {
          const cwd = runOpts?.cwd || ''
          commandsRun.push({ command, cwd })

          if (command.trim() === 'pwd') {
            return { exitCode: 0, stdout: `${cwd || '/home/user'}\n`, stderr: '' }
          }

          if (command.startsWith('rm -f ')) {
            for (const part of splitArgsRespectingQuotes(command.slice('rm -f '.length))) {
              files.delete(resolvePath(cwd, part))
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          }

          if (command.includes(' | base64 -d > ')) {
            const [left, right] = command.split(' | base64 -d > ')
            const inputs = splitArgsRespectingQuotes(left.replace(/^cat\s+/, ''))
            const combinedB64 = inputs.map(p => (files.get(resolvePath(cwd, p)) || Buffer.alloc(0)).toString('utf8')).join('')
            files.set(resolvePath(cwd, right.trim()), Buffer.from(combinedB64.replace(/\s+/g, ''), 'base64'))
            return { exitCode: 0, stdout: '', stderr: '' }
          }

          if (command.startsWith('find ') && command.includes("-printf '%s\\t%p\\n'")) {
            const pruneMarker = ' \\('
            const targetSegment = command.slice('find '.length, command.indexOf(pruneMarker))
            const targets = splitArgsRespectingQuotes(targetSegment).map(t => (t === '.' ? '.' : t.replace(/^\.\//, '')))
            const prefix = cwd ? `${cwd.replace(/\/+$/, '')}/` : ''
            const matchedLines: string[] = []
            for (const [absPath, buf] of files.entries()) {
              if (prefix && !absPath.startsWith(prefix)) continue
              const rel = absPath.slice(prefix.length)
              if (targets.includes('.') || targets.some(t => rel === t || rel.startsWith(`${t}/`))) {
                matchedLines.push(`${String(buf.byteLength)}\t./${rel}`)
              }
            }
            return { exitCode: 0, stdout: `${matchedLines.join('\n')}\n`, stderr: '' }
          }

          if (command.startsWith('base64 ')) {
            const target = resolvePath(cwd, command.slice('base64 '.length).trim())
            const buf = files.get(target)
            if (!buf) return { exitCode: 1, stdout: '', stderr: 'No such file' }
            return { exitCode: 0, stdout: buf.toString('base64'), stderr: '' }
          }

          if (command.startsWith('curl -sS ')) {
            return { exitCode: 0, stdout: 'HTTP_STATUS:200\nCURL_EXIT:0\n', stderr: '' }
          }

          if (command.startsWith('python3 ') && opts.onPython) {
            const arg = splitArgsRespectingQuotes(command.slice('python3 '.length))[0] || ''
            return opts.onPython(cwd, resolvePath(cwd, arg), files)
          }

          if (opts.onCustomShell) {
            const custom = opts.onCustomShell(cwd, command, files)
            if (custom) return custom
          }

          return { exitCode: 0, stdout: 'ok\n', stderr: '' }
        },
      },
      async kill() {
        killCount += 1
      },
    },
  }
}

test('validatePublicHttpUrl blocks private, loopback, numeric-IP and non-HTTP URLs', () => {
  const valid = validatePublicHttpUrl('https://example.com/path?a=1')
  assert.equal(valid.ok, true)
  if (valid.ok) assert.equal(valid.url.hostname, 'example.com')

  const validIp = validatePublicHttpUrl('http://8.8.8.8/dns')
  assert.equal(validIp.ok, true)

  // Domains starting with fc/fd must NOT be treated as IPv6 ULA literals
  assert.equal(validatePublicHttpUrl('https://fc2.com/video').ok, true)
  assert.equal(validatePublicHttpUrl('https://fdroid.org/packages').ok, true)

  const blockedInputs = [
    '',
    'not a url',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ftp://example.com/file',
    'http://localhost:3000',
    'http://127.0.0.1:8080/admin',
    'http://10.0.0.1/secret',
    'http://172.16.5.4/internal',
    'http://192.168.1.10/router',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/local',
    'http://[fc00::1]/ula',
    'http://[fd12:3456::1]/ula',
    'http://[fe80::1]/link',
    'http://[fe9f::1]/link-cidr',
    'http://[ff02::1]/multicast',
    'http://[64:ff9b::192.0.2.1]/nat64',
    'http://[::ffff:127.0.0.1]/v4mapped',
    'http://[::ffff:7f00:1]/v4mapped-hex',
    'http://metadata.internal/token',
    'http://printer.local/',
    'http://2130706433/',
    'http://0177.0.0.1/',
    'http://0x7f.0.0.1/',
  ]
  for (const candidate of blockedInputs) {
    const res = validatePublicHttpUrl(candidate)
    assert.equal(res.ok, false, `Expected URL to be blocked: ${candidate}`)
  }
})

test('extractReadableMarkdownFromHtml parses content and detects SPA shells', () => {
  const richHtml = [
    '<html><head><title>测试页面标题</title><meta name="description" content="页面摘要" /></head>',
    '<body><script>window.__BAD__=1;</script><main>',
    `<h1>主标题</h1><p>${'这是一篇结构完整的静态文章正文内容，用于验证 HTML 正文提取与 Markdown 转换逻辑在常规网页长度下不会误判为动态渲染壳。'.repeat(2)}</p><ul><li>条目一</li><li>条目二</li></ul>`,
    '<a href="/docs/guide">阅读文档</a>',
    '</main></body></html>',
  ].join('\n')

  const parsed = extractReadableMarkdownFromHtml(richHtml, 'https://example.com/home')
  assert.equal(parsed.title, '测试页面标题')
  assert.equal(parsed.description, '页面摘要')
  assert.ok(parsed.markdown.includes('# 主标题'))
  assert.ok(parsed.markdown.includes('- 条目一'))
  assert.ok(!parsed.markdown.includes('__BAD__'))
  assert.deepEqual(parsed.links[0], { text: '阅读文档', url: 'https://example.com/docs/guide' })
  assert.equal(parsed.looksLikeSpaShell, false)

  const spaHtml = '<html><body><div id="root"></div><script src="/assets/app.js"></script></body></html>'
  const spaParsed = extractReadableMarkdownFromHtml(spaHtml, 'https://spa.example.com/')
  assert.equal(spaParsed.looksLikeSpaShell, true)
})

test('writeBinaryToSandbox splits multi-chunk base64 payloads cleanly and cleans temp chunks', async () => {
  const { sandbox, filesMap } = createMockSandbox()
  // 800 KB raw -> > 1.06M base64 chars -> guaranteed >= 2 chunk files (>900k threshold)
  const payload = Buffer.alloc(800 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251

  const written = await writeBinaryToSandbox(sandbox, 'work/large.bin', payload)
  assert.equal(written, payload.byteLength)
  assert.deepEqual(filesMap.get('work/large.bin'), payload)
  for (const key of filesMap.keys()) {
    assert.ok(!key.includes('.b64.'), `Chunk file was not cleaned: ${key}`)
  }
})

test('toolbox/sandbox handles auth, shell/python artifact publish, screenshot/pdf, and kill lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-sandbox-'))
  try {
    const store = createLocalFileBlobStore(dir)
    const now = 1_700_000_000_000

    const unauth = await handleSandboxRequest({
      request: { method: 'POST', headers: {}, body: { mode: 'shell', command: 'ls' } },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now })
    assert.equal(unauth.status, 401)

    const metaRes = await handleSandboxRequest({
      request: {
        method: 'GET',
        headers: { authorization: 'Bearer pw-test-user-only' },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now })
    assert.equal(metaRes.status, 200)
    const meta = await metaRes.json()
    assert.deepEqual(meta.modes, ['shell', 'python', 'screenshot', 'html_to_pdf', 'kill'])

    // 1. Shell auto-kill
    const shellMock = createMockSandbox()
    const shellRes = await handleSandboxRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: { mode: 'shell', command: 'echo hello' },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: shellMock.sandbox,
      conversationId: 'tb-shell-1',
    }, { store, now })
    assert.equal(shellRes.status, 200)
    const shellJson = await shellRes.json()
    assert.equal(shellJson.ok, true)
    assert.equal(shellJson.sandboxKilled, true)
    assert.equal(shellMock.getKillCount(), 1)

    // 2. Python keepAlive + publishPaths, then explicit kill
    const pyMock = createMockSandbox({
      onPython(cwd, _script, files) {
        files.set(`${cwd}/out.txt`, Buffer.from('python-output-ok\n', 'utf8'))
        return { exitCode: 0, stdout: 'generated\n', stderr: '' }
      },
    })
    const pyRes = await handleSandboxRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: {
          mode: 'python',
          code: 'open("out.txt","w").write("python-output-ok\\n")',
          publishPaths: ['out.txt'],
          keepAlive: true,
        },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: pyMock.sandbox,
      conversationId: 'tb-py-1',
    }, { store, now })
    assert.equal(pyRes.status, 200)
    const pyJson = await pyRes.json()
    assert.equal(pyJson.ok, true)
    assert.equal(pyJson.keepAlive, true)
    assert.equal(pyJson.sandboxKilled, false)
    assert.equal(pyMock.getKillCount(), 0)
    assert.equal(pyJson.artifact.files[0].path, 'out.txt')

    const killRes = await handleSandboxRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only' },
        body: { mode: 'kill' },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: pyMock.sandbox,
      conversationId: 'tb-py-1',
    }, { store, now })
    assert.equal((await killRes.json()).sandboxKilled, true)
    assert.equal(pyMock.getKillCount(), 1)

    // 3. Screenshot generates Chromium executable_path script and publishes PNG
    let generatedShotScript = ''
    const shotMock = createMockSandbox({
      onPython(cwd, scriptPath, files) {
        generatedShotScript = (files.get(scriptPath) || Buffer.alloc(0)).toString('utf8')
        files.set(`${cwd}/screenshot.png`, Buffer.from('\x89PNG\r\n\x1a\nMOCKPNG'))
        return { exitCode: 0, stdout: '__RESULT__:{"title":"Example Domain","finalUrl":"https://example.com/"}\n', stderr: '' }
      },
    })
    const shotRes = await handleSandboxRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: { mode: 'screenshot', url: 'https://example.com' },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: shotMock.sandbox,
      conversationId: 'tb-shot-1',
    }, { store, now })
    assert.equal(shotRes.status, 200)
    const shotJson = await shotRes.json()
    assert.equal(shotJson.title, 'Example Domain')
    assert.equal(shotJson.sandboxKilled, true)
    assert.equal(shotMock.getKillCount(), 1)
    assert.ok(generatedShotScript.includes('executable_path="/usr/bin/chromium"'))
    assert.equal(shotJson.artifact.files[0].path, 'screenshot.png')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('toolbox/scrape handles Tier 1 static fetch, Tier 2 SPA browser fallback, and AI summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-scrape-'))
  const originalFetch = globalThis.fetch
  try {
    const store = createLocalFileBlobStore(dir)
    const now = 1_700_000_000_000

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('static.example.com')) {
        return new Response(
          `<html><head><title>静态文章</title></head><body><article><h1>核心结论</h1><p>${'这里是足够长的高质量静态正文内容。'.repeat(25)}</p></article></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      if (url.includes('spa.example.com')) {
        return new Response(
          '<html><body><div id="app"></div><script src="/bundle.js"></script></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      if (url.includes('gateway.example.com/v1/chat/completions')) {
        return new Response(JSON.stringify({
          model: 'Xing4.1-Preview',
          choices: [{ message: { content: '总览：这是 AI 自动提炼的三点结论。' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    // Tier 1 fetch: 0 sandbox usage
    const unusedMock = createMockSandbox()
    const fetchRes = await handleScrapeRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only' },
        body: { url: 'https://static.example.com/post', mode: 'auto', summarize: true },
      },
      env: {
        ADMIN_PASSWORD: 'pw-test-user-only',
        AI_GATEWAY_BASE_URL: 'https://gateway.example.com/v1',
        AI_GATEWAY_API_KEY: 'gw-key',
        AI_GATEWAY_MODEL: 'Xing4.1-Preview',
      },
      sandbox: unusedMock.sandbox,
    }, { store, now })
    assert.equal(fetchRes.status, 200)
    const fetchJson = await fetchRes.json()
    assert.equal(fetchJson.engine, 'fetch')
    assert.equal(fetchJson.sandboxUsed, false)
    assert.equal(fetchJson.sandboxKilled, false)
    assert.equal(unusedMock.commandsRun.length, 0)
    assert.equal(fetchJson.summary, '总览：这是 AI 自动提炼的三点结论。')

    // Tier 2 fallback on SPA shell -> Playwright browser + artifact publish + sandbox.kill()
    const spaMock = createMockSandbox({
      onPython(cwd, _script, files) {
        files.set(`${cwd}/screenshot.png`, Buffer.from('\x89PNG\r\n\x1a\nSPASHOT'))
        return {
          exitCode: 0,
          stdout: '__SCRAPE__:{"title":"动态 SPA 页面","description":"JS渲染内容","text":"渲染后的完整正文内容","links":[{"text":"详情","url":"https://spa.example.com/detail"}],"finalUrl":"https://spa.example.com/"}\n',
          stderr: '',
        }
      },
    })
    const spaRes = await handleScrapeRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: { url: 'https://spa.example.com/', mode: 'auto', screenshot: true, saveArtifact: true },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: spaMock.sandbox,
      conversationId: 'tb-scrape-1',
    }, { store, now })
    assert.equal(spaRes.status, 200)
    const spaJson = await spaRes.json()
    assert.equal(spaJson.engine, 'browser')
    assert.equal(spaJson.fallbackReason, 'requested_screenshot')
    assert.equal(spaJson.sandboxUsed, true)
    assert.equal(spaJson.sandboxKilled, true)
    assert.equal(spaMock.getKillCount(), 1)
    assert.equal(spaJson.title, '动态 SPA 页面')
    assert.deepEqual(
      spaJson.artifact.files.map((f: { path: string }) => f.path).sort(),
      ['report.md', 'screenshot.png'],
    )
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('toolbox/convert handles presign-upload, tempKey lifecycle, text conversions, and binary conversions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-convert-'))
  try {
    const baseStore = createLocalFileBlobStore(dir)
    const store: BlobStoreLike & { createUploadUrl: NonNullable<BlobStoreLike['createUploadUrl']> } = {
      ...baseStore,
      async createUploadUrl(key, opts) {
        return {
          key,
          url: `https://blob-upload.example.com/${encodeURIComponent(key)}`,
          expiresAt: Date.now() + (opts?.expireSeconds || 600) * 1000,
        }
      },
    }
    const now = 1_700_000_000_000

    // Reject binary action without binary input
    const badBinary = await handleConvertRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only' },
        body: { action: 'pdf_compress', textContent: 'not binary' },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now })
    assert.equal(badBinary.status, 400)
    assert.equal((await badBinary.json()).error, 'binary_input_required')

    // Presign upload validates 23MB max & issues tmp-uploads/... key
    const oversize = await handleConvertRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only' },
        body: { action: 'presign-upload', filename: 'big.pdf', bytes: 24 * 1024 * 1024 },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now })
    assert.equal(oversize.status, 400)
    assert.equal((await oversize.json()).error, 'presign_failed')

    const presignRes = await handleConvertRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only' },
        body: { action: 'presign-upload', filename: '测试 文档.pdf', contentType: 'application/pdf', bytes: 1234 },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now })
    assert.equal(presignRes.status, 200)
    const presignJson = await presignRes.json()
    assert.ok(presignJson.tempKey.startsWith('tmp-uploads/'))
    assert.ok(presignJson.uploadUrl.startsWith('https://blob-upload.example.com/'))

    // Simulate client PUT to tempKey, then run pdf_compress with tempKey and verify cleanup
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n' + '0'.repeat(1000))
    await store.set(presignJson.tempKey, fakePdf.buffer.slice(fakePdf.byteOffset, fakePdf.byteOffset + fakePdf.byteLength))

    const gsMock = createMockSandbox({
      onCustomShell(cwd, command, files) {
        if (command.startsWith('gs ') && command.includes('-sDEVICE=pdfwrite')) {
          files.set(`${cwd}/compressed.pdf`, Buffer.from('%PDF-1.4\nsmall\n'))
          return { exitCode: 0, stdout: '16\n', stderr: '' }
        }
        return null
      },
    })
    const compressRes = await handleConvertRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: {
          action: 'pdf_compress',
          tempKey: presignJson.tempKey,
          filename: 'report.pdf',
          options: { quality: 'ebook' },
        },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: gsMock.sandbox,
      conversationId: 'tb-conv-1',
    }, { store, now })
    assert.equal(compressRes.status, 200)
    const compressJson = await compressRes.json()
    assert.equal(compressJson.ok, true)
    assert.equal(compressJson.compressedBytes, 16)
    assert.equal(compressJson.sandboxKilled, true)
    assert.equal(gsMock.getKillCount(), 1)
    // Temp upload must be cleaned up automatically after conversion
    assert.equal(await store.get(presignJson.tempKey, { type: 'text' }), null)

    // Verify table_analyze builds fontTools SC script (without tabulate) and publishes chart.png + summary.md
    let tableScript = ''
    const tableMock = createMockSandbox({
      onPython(cwd, scriptPath, files) {
        tableScript = (files.get(scriptPath) || Buffer.alloc(0)).toString('utf8')
        files.set(`${cwd}/chart.png`, Buffer.from('\x89PNG\r\n\x1a\nCHART'))
        files.set(`${cwd}/summary.md`, Buffer.from('# 表格分析报告\n', 'utf8'))
        return { exitCode: 0, stdout: '__TABLE__:{"rows":2,"cols":2,"markdownPreview":"| 月份 | 收入 |\\n| --- | --- |\\n| 1月 | 100 |","columns":[]}\n', stderr: '' }
      },
    })
    const tableRes = await handleConvertRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: {
          action: 'table_analyze',
          filename: 'sales.csv',
          textContent: '月份,收入\n1月,100\n2月,200\n',
        },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: tableMock.sandbox,
      conversationId: 'tb-conv-2',
    }, { store, now })
    assert.equal(tableRes.status, 200)
    const tableJson = await tableRes.json()
    assert.equal(tableJson.rows, 2)
    assert.equal(tableJson.sandboxKilled, true)
    assert.ok(tableScript.includes('TTCollection'))
    assert.ok(!tableScript.includes('to_markdown('), 'Must not depend on unverified tabulate package')

    const manifest = await loadManifest(store)
    assert.equal(Object.keys(manifest.artifacts).length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requestOrigin skips internal .qcloudteo.com hosts and honors x-public-origin', () => {
  assert.equal(
    requestOrigin({
      request: {
        headers: {
          host: 'pages-pro-9-d890.pages-scf-bj-pro.qcloudteo.com',
          'x-public-origin': 'https://deepseek-harness-ihc6qftj.edgeone.run',
        },
        url: 'https://pages-pro-9-d890.pages-scf-bj-pro.qcloudteo.com/toolbox/sandbox',
      },
    }),
    'https://deepseek-harness-ihc6qftj.edgeone.run',
  )

  assert.equal(
    requestOrigin({
      request: {
        headers: { host: 'pages-pro-9-d890.pages-scf-bj-pro.qcloudteo.com' },
        url: 'https://pages-pro-9-d890.pages-scf-bj-pro.qcloudteo.com/toolbox/sandbox',
      },
    }),
    undefined,
  )
})

test('sandbox shell handles SDK command throw on non-zero exit without unhandled 500', async () => {
  let killCount = 0
  const res = await handleSandboxRequest({
    request: {
      method: 'POST',
      headers: { authorization: 'Bearer pw-test-user-only' },
      body: { mode: 'shell', command: 'false' },
    },
    env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    sandbox: {
      files: { makeDir: async () => {}, write: async () => {}, read: async () => '' },
      commands: {
        async run() {
          throw new Error('Sandbox command failed: exit status 1')
        },
      },
      async kill() {
        killCount += 1
      },
    },
    conversationId: 'tb-fail-cmd',
  })
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.ok, false)
  assert.equal(json.exitCode, 1)
  assert.match(json.stderr, /exit status 1/)
  assert.equal(json.sandboxKilled, true)
  assert.equal(killCount, 1)
})

test('scrape browser script embeds syntactically valid JS inside raw triple-quoted evaluate block', async () => {
  let capturedScript = ''
  const mock = createMockSandbox({
    onPython(_cwd, scriptPath, files) {
      capturedScript = (files.get(scriptPath) || Buffer.alloc(0)).toString('utf8')
      return {
        exitCode: 0,
        stdout: '__SCRAPE__:{"title":"OK","description":"","text":"content","links":[],"finalUrl":"https://example.com/"}\n',
        stderr: '',
      }
    },
  })
  const res = await handleScrapeRequest({
    request: {
      method: 'POST',
      headers: { authorization: 'Bearer pw-test-user-only' },
      body: { url: 'https://example.com', mode: 'browser' },
    },
    env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    sandbox: mock.sandbox,
    conversationId: 'tb-scrape-js-check',
  })
  assert.equal(res.status, 200)
  const match = /page\.evaluate\(r"""([\s\S]*?)"""\)/.exec(capturedScript)
  assert.ok(match && match[1], 'Missing r""" page.evaluate payload')
  assert.doesNotThrow(() => new Function(`return (${match[1]})`))
})

test('hardening checks: DNS rebinding, redirect hop SSRF, entity bounds, find injection, AVIF MIME, and safe convert', async () => {
  const rebindRes = await resolveAndValidatePublicUrl('https://rebind.example.com/', async () => [
    { address: '127.0.0.1', family: 4 },
  ])
  assert.equal(rebindRes.ok, false)

  assert.equal(sanitizeFilename('-delete'), 'delete')
  assert.equal(guessContentType('photo.avif'), 'image/avif')

  // Out-of-range numeric HTML entities must not throw RangeError
  const entityHtml = '<html><head><title>Entity &#99999999; &#x110000; Test</title></head><body><p>Valid body</p></body></html>'
  const parsedEntities = extractReadableMarkdownFromHtml(entityHtml, 'https://example.com/')
  assert.match(parsedEntities.title, /^Entity\s+Test$/)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-tb-hardening-'))
  const originalFetch = globalThis.fetch
  try {
    const store = createLocalFileBlobStore(dir)
    const now = 1_700_000_000_000

    // find option injection in publishPaths is rejected
    const mock = createMockSandbox()
    await assert.rejects(
      publishWorkspaceArtifacts({
        env: {},
        sandbox: mock.sandbox,
      }, 'conv-safe', { path: '-delete' }, { store, now }),
      /Invalid artifact path/,
    )

    // scrape blocks 302 redirect to loopback without following internal request, and auto+screenshot skips Tier 1 fetch
    let fetchCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls += 1
      const url = String(input)
      if (url.includes('redir.example.com')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/latest/meta-data' } })
      }
      if (url.includes('static-save.example.com')) {
        return new Response(
          `<html><head><title>静态直存</title></head><body><p>${'完整静态正文内容。'.repeat(25)}</p></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }
      throw new Error(`Unexpected fetch to ${url}`)
    }) as typeof fetch

    const redirRes = await handleScrapeRequest({
      request: { method: 'POST', headers: { authorization: 'Bearer pw-test-user-only' }, body: { url: 'https://redir.example.com/', mode: 'fetch' } },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] })
    assert.equal(redirRes.status, 400)
    assert.equal((await redirRes.json()).error, 'blocked_redirect')
    assert.equal(fetchCalls, 1)

    // mode: fetch + saveArtifact: true saves report.md directly without Sandbox
    const fetchSaveRes = await handleScrapeRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: { url: 'https://static-save.example.com/', mode: 'fetch', saveArtifact: true },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
    }, { store, now, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] })
    assert.equal(fetchSaveRes.status, 200)
    const fetchSaveJson = await fetchSaveRes.json()
    assert.equal(fetchSaveJson.sandboxUsed, false)
    assert.equal(fetchSaveJson.artifact.files[0].path, 'report.md')

    // mode: auto + screenshot: true skips Tier 1 fetch completely
    const prevCalls = fetchCalls
    const shotScrapeMock = createMockSandbox({
      onPython(cwd, _sp, files) {
        files.set(`${cwd}/screenshot.png`, Buffer.from('\x89PNG\r\n\x1a\nOK'))
        return { exitCode: 0, stdout: '__SCRAPE__:{"title":"Shot","description":"","text":"ok","links":[],"finalUrl":"https://shot.example.com/"}\n', stderr: '' }
      },
    })
    const autoShotRes = await handleScrapeRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only', host: 'demo.edgeone.run' },
        body: { url: 'https://shot.example.com/', mode: 'auto', screenshot: true },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: shotScrapeMock.sandbox,
    }, { store, now, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] })
    assert.equal(autoShotRes.status, 200)
    assert.equal(fetchCalls, prevCalls, 'auto+screenshot must not perform redundant Tier 1 fetch')

    // convert uses runSandboxCommandSafe when commands.run throws and always kills sandbox
    let convertKill = 0
    const throwConvRes = await handleConvertRequest({
      request: {
        method: 'POST',
        headers: { authorization: 'Bearer pw-test-user-only' },
        body: { action: 'pdf_compress', filename: '-dNOSAFER.pdf', contentBase64: Buffer.from('%PDF-1.4\n').toString('base64') },
      },
      env: { ADMIN_PASSWORD: 'pw-test-user-only' },
      sandbox: {
        files: { makeDir: async () => {}, write: async () => {}, read: async () => '' },
        commands: {
          async run(cmd: string) {
            if (cmd.startsWith('gs ')) {
              throw Object.assign(new Error('exit status 1'), { stderr: 'gs syntax error' })
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          },
        },
        async kill() { convertKill += 1 },
      },
    }, { store, now })
    assert.equal(throwConvRes.status, 500)
    const throwConvJson = await throwConvRes.json()
    assert.match(throwConvJson.message, /gs syntax error/)
    assert.equal(throwConvJson.sandboxKilled, true)
    assert.equal(convertKill, 1)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})
