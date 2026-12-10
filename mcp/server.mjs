import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { studentFromAuthHeader } from '../connector/crypto.mjs';
import { store as defaultStore } from '../connector/store.mjs';
import { TOOL_DEFINITIONS } from './tools.mjs';

/**
 * 一个学生一个 MCP 会话，工具只能看见自己的数据。
 * 与 lobework 一致：connector 的 tools 被构建成 manifest 注入模型，
 * 权限通过 humanIntervention / annotations 表达。
 */
export function createMcpServer({ studentId, store = defaultStore }) {
  const server = new McpServer(
    { name: 'bi-data', version: '0.2.0' },
    { capabilities: { tools: {} }, instructions: '电商数据源连接与分析。所有工具都只作用于当前学生自己的数据源。' },
  );

  for (const tool of TOOL_DEFINITIONS) {
    server.registerTool(
      tool.name,
      {
        annotations: tool.annotations,
        description: `[permission: ${tool.permission}] ${tool.description}`,
        inputSchema: tool.inputSchema,
        title: tool.annotations.title,
      },
      async (args) => {
        try {
          const data = await tool.handler(args, { store, studentId });
          return {
            content: [{ text: JSON.stringify(data, null, 2), type: 'text' }],
            structuredContent: data,
          };
        } catch (error) {
          // MCP 约定：工具级失败用 isError，不抛协议错误
          return {
            content: [{ text: `调用失败: ${error.message}`, type: 'text' }],
            isError: true,
          };
        }
      },
    );
  }

  return server;
}

/* ------------------------- HTTP 传输 ------------------------- */

const transports = new Map(); // sessionId -> transport
const sessionOwners = new Map(); // sessionId -> studentId，防止跨学生复用会话

const unauthorized = (res) => {
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'missing or invalid student token' }));
};

/**
 * 挂到原生 http handler 上：/mcp
 * 鉴权用 Authorization: Bearer <issueStudentToken(studentId)>
 */
export async function handleMcpRequest(req, res, store = defaultStore) {
  const studentId = studentFromAuthHeader(req.headers.authorization);
  if (!studentId) return unauthorized(res);

  const sessionId = req.headers['mcp-session-id'];
  if (sessionId && transports.has(sessionId)) {
    // 会话必须属于同一个学生，否则就是越权
    if (sessionOwners.get(sessionId) !== studentId) return unauthorized(res);
    return transports.get(sessionId).handleRequest(req, res);
  }

  if (req.method !== 'POST') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(
      JSON.stringify({ error: '新建会话必须是 POST；GET 需要带 mcp-session-id 头' }),
    );
  }

  const transport = new StreamableHTTPServerTransport({
    onsessioninitialized: (sid) => {
      transports.set(sid, transport);
      sessionOwners.set(sid, studentId);
    },
    sessionIdGenerator: () => randomUUID(),
  });

  transport.onclose = () => {
    if (transport.sessionId) {
      transports.delete(transport.sessionId);
      sessionOwners.delete(transport.sessionId);
    }
  };

  const server = createMcpServer({ store, studentId });
  await server.connect(transport);

  return transport.handleRequest(req, res);
}
