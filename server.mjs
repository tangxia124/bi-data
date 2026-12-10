import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 注意：.env 必须由启动参数加载（`node --env-file-if-exists=.env server.mjs`），
 * 不能在这里调 process.loadEnvFile() —— ESM 的 import 会被提升到顶层代码之前，
 * 届时 connector/crypto.mjs 已经读完 process.env 了。
 */

import { describeCredentials, removeCredentials, saveCredentials } from './connector/credentials.mjs';
import { issueStudentToken, studentFromAuthHeader } from './connector/crypto.mjs';
import { diagnose } from './connector/diagnose.mjs';
import { completeConnect, exchangeAuthorizationCode, startConnect } from './connector/oauth.mjs';
import { store } from './connector/store.mjs';
import { handleMcpRequest } from './mcp/server.mjs';
import { registry } from './src/adapters.mjs';
import { exportFileName, toCsv } from './src/export.mjs';
import { aggregate } from './src/unify.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const PORT = Number(process.env.PORT ?? 4317);
const PUBLIC_BASE = process.env.PUBLIC_BASE ?? `http://127.0.0.1:${PORT}`;

/** 本地演示用：允许用 /api/dev/session 换学生令牌。生产关掉。 */
const ENABLE_DEV_SESSION = process.env.ENABLE_DEV_SESSION !== 'false';

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const json = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, null, 2));
};

const html = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
};

/** 认证：所有业务接口都必须拿到学生身份，拿不到直接 401 */
const requireStudent = (req) => studentFromAuthHeader(req.headers.authorization);
const UNAUTHORIZED = { error: '未登录或身份令牌无效' };

/** 读取并解析 JSON 请求体 */
async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
  }
}

/** 静态文件：只允许 public 目录内的路径，防目录穿越 */
async function serveStatic(pathname, res) {
  const relative = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  if (relative.includes('..')) return json(res, 403, { error: 'forbidden' });

  const filePath = join(PUBLIC_DIR, relative === '' ? 'index.html' : relative);

  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'Cache-Control': 'no-cache',
      'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream',
    });
    return res.end(body);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, PUBLIC_BASE);
  const { pathname } = url;

  try {
    /* ---------- MCP 端点：自己接管 req/res ---------- */
    if (pathname === '/mcp') return await handleMcpRequest(req, res);

    /* ---------- 本地演示：换取学生令牌 ---------- */
    if (req.method === 'GET' && pathname === '/api/dev/session') {
      if (!ENABLE_DEV_SESSION) return json(res, 404, { error: 'not found' });
      const studentId = url.searchParams.get('studentId')?.trim();
      if (!studentId) return json(res, 400, { error: '缺少 studentId' });
      return json(res, 200, { studentId, token: issueStudentToken(studentId) });
    }

    /* ---------- 数据源清单（含该学生连接状态） ---------- */
    if (req.method === 'GET' && pathname === '/api/datasources') {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const items = Object.values(registry).map((adapter) => {
        const connector = store.findByStudent(studentId, adapter.id);
        const describe = describeCredentials(studentId, adapter.id);
        return {
          authMode: adapter.authMode,
          appKeyMasked: describe.appKeyMasked ?? null,
          capabilities: adapter.capabilities,
          // token 模式（学生贴了 access_token）直接算已连接，不需要再跳 OAuth
          connected: describe.mode === 'token',
          connectedAt: connector?.created_at ?? null,
          connectorId: connector?.id ?? null,
          // 学生是否已填写自己的 AppKey / AppSecret
          configured: describe.configured,
          identifier: adapter.id,
          label: adapter.label,
          mode: describe.mode,
          shopName: connector?.name ?? null,
        };
      });
      return json(res, 200, { items, studentId });
    }

    /* ---------- 学生自持凭证：保存 / 查看 / 删除 ---------- */
    const credentials = pathname.match(/^\/api\/sources\/([\w-]+)\/credentials$/);
    if (credentials) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const platform = credentials[1];
      if (!registry[platform]) return json(res, 404, { error: '未知数据源' });

      if (req.method === 'GET') {
        return json(res, 200, describeCredentials(studentId, platform));
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        // saveCredentials 会先向平台验真，失败不落库
        const result = await saveCredentials({
          accessToken: body.accessToken,
          appKey: body.appKey,
          appSecret: body.appSecret,
          platform,
          studentId,
        });
        return json(res, 200, { ...result, configured: true, platform });
      }

      if (req.method === 'DELETE') {
        const removed = removeCredentials(studentId, platform);
        return json(res, 200, { configured: false, removed, platform });
      }

      return json(res, 405, { error: 'method not allowed' });
    }

    /* ---------- 用授权码换 Token（配不了回调地址时的兜底路径） ---------- */
    const exchange = pathname.match(/^\/api\/sources\/([\w-]+)\/exchange-code$/);
    if (req.method === 'POST' && exchange) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const platform = exchange[1];
      if (!registry[platform]) return json(res, 404, { error: '未知数据源' });

      const body = await readJsonBody(req);
      const result = await exchangeAuthorizationCode({ code: body.code, platform, studentId });
      return json(res, 200, { ...result, platform });
    }

    /* ---------- 发起授权 ---------- */
    const start = pathname.match(/^\/api\/oauth\/([\w-]+)\/start$/);
    if (req.method === 'GET' && start) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const result = startConnect({
        platform: start[1],
        returnTo: url.searchParams.get('returnTo') ?? undefined,
        studentId,
      });
      return json(res, 200, result);
    }

    /* ---------- OAuth 回调（code 只在这里出现，且只在服务端） ---------- */
    const cb = pathname.match(/^\/api\/oauth\/([\w-]+)\/callback$/);
    if (req.method === 'GET' && cb) {
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      if (url.searchParams.get('error')) {
        return html(res, 400, `<h2>授权被拒绝</h2><p>${url.searchParams.get('error')}</p>`);
      }
      try {
        const result = await completeConnect({ code, state });
        return html(
          res,
          200,
          `<h2>授权成功</h2><p>学号：${result.studentId}</p><p>数据源：${result.platform}</p><p>可以关闭本页回到工作台。</p>`,
        );
      } catch (error) {
        return html(res, 400, `<h2>授权失败</h2><p>${error.message}</p>`);
      }
    }

    /* ---------- 同步 ---------- */
    const sync = pathname.match(/^\/api\/sources\/([\w-]+)\/sync$/);
    if (req.method === 'POST' && sync) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const connector = store.findOwned(sync[1], studentId);
      if (!connector) return json(res, 404, { error: '数据源不存在或不属于当前学生' });

      const adapter = registry[connector.platform];
      const credentials = store.decryptCredentials(connector);
      if (!credentials?.appKey || !credentials?.appSecret) {
        return json(res, 409, { error: '尚未填写应用凭证，请先填写 AppKey / AppSecret' });
      }
      if (!credentials.accessToken) {
        return json(res, 409, { error: '数据源尚未完成授权，请先点击「授权连接」' });
      }

      const raw = await adapter.pullOrders({
        appKey: credentials.appKey,
        appSecret: credentials.appSecret,
        token: credentials.accessToken,
      });
      const orders = raw.map((r) => ({ ...adapter.mapOrder(r), shopName: connector.name }));
      const added = store.addOrders(connector.id, orders);

      return json(res, 200, {
        added,
        fetched: raw.length,
        platform: connector.platform,
        totalOrders: store.listOrders(connector.id).length,
      });
    }

    /* ---------- 汇总（面板一次拿全） ---------- */
    const summary = pathname.match(/^\/api\/sources\/([\w-]+)\/summary$/);
    if (req.method === 'GET' && summary) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const connector = store.findOwned(summary[1], studentId);
      if (!connector) return json(res, 404, { error: '数据源不存在或不属于当前学生' });

      const orders = store.listOrders(connector.id);
      return json(res, 200, {
        ...aggregate(orders),
        shopName: connector.name,
        syncedAt: orders.length > 0 ? new Date().toISOString() : null,
      });
    }

    /* ---------- 连通性诊断：逐环节验证，定位断点 ---------- */
    const diagnoseRoute = pathname.match(/^\/api\/sources\/([\w-]+)\/diagnose$/);
    if (req.method === 'POST' && diagnoseRoute) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const result = await diagnose({ platform: diagnoseRoute[1], studentId });
      return json(res, 200, result);
    }

    /* ---------- 导出 CSV：字段对齐 BI 平台的零售案例结构 ---------- */
    const exportCsv = pathname.match(/^\/api\/sources\/([\w-]+)\/export$/);
    if (req.method === 'GET' && exportCsv) {
      const studentId = requireStudent(req);
      if (!studentId) return json(res, 401, UNAUTHORIZED);

      const connector = store.findOwned(exportCsv[1], studentId);
      if (!connector) return json(res, 404, { error: '数据源不存在或不属于当前学生' });

      const orders = store.listOrders(connector.id);
      if (orders.length === 0) return json(res, 409, { error: '还没有数据，请先同步' });

      const csv = toCsv(orders);
      res.writeHead(200, {
        'Content-Disposition': `attachment; filename="${exportFileName(connector.platform)}"`,
        'Content-Type': 'text/csv; charset=utf-8',
      });
      return res.end(csv);
    }

    /* ---------- 静态资源 ---------- */
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      return await serveStatic(pathname, res);
    }

    return json(res, 404, { error: 'not found' });
  } catch (error) {
    return json(res, error.status ?? 500, { error: error.message });
  }
});

server.listen(PORT, () => {
  console.log(`BFF + MCP 已启动: ${PUBLIC_BASE}`);
  console.log(`  数据源面板: ${PUBLIC_BASE}/`);
  console.log(`  MCP 端点:   ${PUBLIC_BASE}/mcp`);
});
