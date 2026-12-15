import assert from 'node:assert/strict'
import test from 'node:test'
import { isTeleAiGateway, normalizeGatewayRequest, resolveFallbackModel } from '../agents/_gateway-proxy.ts'

test('Gateway adapter normalizes developer messages without mutating other fields', () => {
  const input = {
    model: 'test-model',
    messages: [
      { role: 'developer', content: 'system instructions' },
      { role: 'user', content: 'hello' },
    ],
    stream: true,
  }
  assert.deepEqual(normalizeGatewayRequest(input), {
    model: 'test-model',
    messages: [
      { role: 'system', content: 'system instructions' },
      { role: 'user', content: 'hello' },
    ],
    stream: true,
  })
})

test('Gateway adapter maps enable_thinking to chat_template_kwargs for TeleAI gateway and models', () => {
  const offPayload = {
    model: 'Xing4.1-Preview',
    messages: [{ role: 'user', content: 'hi' }],
    enable_thinking: false,
    chat_template_kwargs: { customFlag: 1 },
  }
  assert.deepEqual(normalizeGatewayRequest(offPayload, 'https://api-maas.teleai.com.cn/v1'), {
    model: 'Xing4.1-Preview',
    messages: [{ role: 'user', content: 'hi' }],
    chat_template_kwargs: {
      customFlag: 1,
      enable_thinking: false,
    },
  })

  const onPayload = {
    model: 'Xing4.1-Preview',
    messages: [{ role: 'user', content: 'hi' }],
    enable_thinking: true,
  }
  assert.deepEqual(normalizeGatewayRequest(onPayload), {
    model: 'Xing4.1-Preview',
    messages: [{ role: 'user', content: 'hi' }],
    chat_template_kwargs: {
      enable_thinking: true,
    },
  })
})

test('Gateway adapter preserves top-level enable_thinking for non-TeleAI providers while matching teleai/ prefix', () => {
  const input = {
    model: 'XingChenAGI/Xing4.1-Preview',
    messages: [{ role: 'user', content: 'hi' }],
    enable_thinking: false,
  }
  assert.deepEqual(normalizeGatewayRequest(input, 'https://api.siliconflow.cn/v1'), input)

  assert.deepEqual(
    normalizeGatewayRequest({
      model: 'teleai/Xing4.1-Preview',
      messages: [{ role: 'user', content: 'hi' }],
      enable_thinking: false,
    }, 'https://custom-proxy.example/v1'),
    {
      model: 'teleai/Xing4.1-Preview',
      messages: [{ role: 'user', content: 'hi' }],
      chat_template_kwargs: { enable_thinking: false },
    },
  )
})

test('isTeleAiGateway matches only teleai.com.cn hosts', () => {
  assert.equal(isTeleAiGateway('https://api-maas.teleai.com.cn/v1'), true)
  assert.equal(isTeleAiGateway('https://api.siliconflow.cn/v1'), false)
  assert.equal(isTeleAiGateway('https://ai-gateway.edgeone.link/v1'), false)
  assert.equal(isTeleAiGateway('not-a-url'), false)
  assert.equal(isTeleAiGateway(undefined), false)
})

test('resolveFallbackModel picks first comma-separated model and strips :think suffix', () => {
  assert.equal(
    resolveFallbackModel({ env: { AI_GATEWAY_MODEL: '  Qwen/Qwen3:think , Other-Model  ' } }),
    'Qwen/Qwen3',
  )
  assert.equal(resolveFallbackModel({ env: { AI_GATEWAY_MODEL: '  ,  ' } }), '@makers/deepseek-v4-flash')
  assert.equal(resolveFallbackModel({ env: {} }), '@makers/deepseek-v4-flash')
})
