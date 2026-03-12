/**
 * Lark MCP HTTP 服务
 * 将 ai-sdk + lark-mcp 封装为流式 chat 接口，供前端调用
 */
import express from 'express';
import cors from 'cors';
import {
  experimental_createMCPClient as createMCPClient,
  streamText,
} from 'ai';
import { Experimental_StdioMCPTransport as StdioMCPTransport } from 'ai/mcp-stdio';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import path from 'path';
import { fileURLToPath } from 'url';

import dotenv from 'dotenv';

import { systemPrompt } from './prompt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const PORT = parseInt(process.env.PORT || '3999', 10);

if (!process.env.OPENAI_API_KEY || !process.env.OPENAI_MODEL) {
  throw new Error('OPENAI_API_KEY, OPENAI_MODEL 是必需的');
}

const model = createOpenAICompatible({
  baseURL: process.env.OPENAI_BASE_URL || '',
  name: process.env.OPENAI_MODEL || '',
  apiKey: process.env.OPENAI_API_KEY || '',
  headers: { 'api-key': process.env.OPENAI_API_KEY || '' },
}).chatModel(process.env.OPENAI_MODEL || '');

/**
 * 创建 Lark MCP 客户端
 * @param {string} [userAccessToken] 用户 access_token，不传则使用 tenant_access_token
 */
async function createLarkMCPClient(userAccessToken) {
  let command = 'npx';
  let args = [
    '-y',
    '@larksuiteoapi/lark-mcp',
    'mcp',
    '--token-mode',
    userAccessToken ? 'user_access_token' : 'tenant_access_token',
  ];

  if (process.platform === 'win32') {
    args = ['/c', command, ...args];
    command = 'cmd.exe';
  }

  const env = {
    APP_ID: process.env.APP_ID,
    APP_SECRET: process.env.APP_SECRET,
    LARK_DOMAIN: process.env.LARK_DOMAIN || 'https://open.feishu.cn',
    ...(userAccessToken && { USER_ACCESS_TOKEN: userAccessToken }),
  };

  const transport = new StdioMCPTransport({
    transport: 'stdio',
    command,
    args,
    env,
  });
  return createMCPClient({ transport });
}

const app = express();
app.use(cors({ origin: true }));
app.use(express.json());

/**
 * POST /api/chat
 * Body: { messages: [{ role, content }], userAccessToken?: string }
 * 返回: SSE 流，格式兼容 OpenAI (data: {"choices":[{"delta":{"content":"..."}}]})
 */
app.post('/api/chat', async (req, res) => {
  const { messages = [], userAccessToken } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'messages 不能为空' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let mcpClient;
  try {
    mcpClient = await createLarkMCPClient(userAccessToken);
  } catch (err) {
    console.error('MCP 客户端初始化失败:', err);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.end();
    return;
  }

  try {
    const tools = await mcpClient.tools();
    const stream = streamText({
      model,
      system: systemPrompt,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      maxSteps: 10,
      tools,
    });

    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'text-delta') {
        const delta = { choices: [{ delta: { content: chunk.textDelta } }] };
        res.write(`data: ${JSON.stringify(delta)}\n\n`);
        res.flush?.();
      }
    }

    res.write('data: [DONE]\n\n');
  } catch (err) {
    console.error('流式生成失败:', err);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally {
    if (mcpClient?.close) await mcpClient.close();
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Lark MCP 服务运行在 http://localhost:${PORT}`);
  console.log(`   POST /api/chat 流式接口已就绪`);
});
