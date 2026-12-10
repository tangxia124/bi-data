import { randomUUID } from 'node:crypto';

import { registry } from '../src/adapters.mjs';
import { readCredentials } from './credentials.mjs';
import { store } from './store.mjs';

/**
 * 授权编排：发起 → 回调 → 落 access_token
 *
 * 凭证归属：每个学生填自己的 AppKey / AppSecret（见 credentials.mjs），
 * 服务端不持有任何全局应用凭证。
 *
 * 与 lobework 的差异（有意为之）：lobework 走标准 MCP OAuth（PRM 发现 + DCR + PKCE），
 * 因为它的 connector 连的是「第三方 MCP Server」，对方本身就实现了 MCP 授权。
 * 淘宝/京东不是 MCP Server，只提供经典 OAuth2 授权码模式，所以这里保留平台原生流程，
 * 但 state 一次性 + TTL + 服务端暂存的纪律完全一致。
 */

const PUBLIC_BASE = process.env.PUBLIC_BASE ?? 'http://127.0.0.1:4317';

export const redirectUriFor = (platform) => `${PUBLIC_BASE}/api/oauth/${platform}/callback`;

const httpError = (message, status) => Object.assign(new Error(message), { status });

/**
 * 发起连接。
 * 未填凭证 → 400 明确报错；已拿过 access_token → 直接复用。
 */
export function startConnect({ studentId, platform, returnTo }) {
  const adapter = registry[platform];
  if (!adapter) throw httpError(`未知数据源: ${platform}`, 404);

  const credentials = readCredentials(studentId, platform);

  if (!credentials?.appKey || !credentials?.appSecret) {
    throw httpError(
      `尚未填写 ${adapter.label} 的应用凭证。请先在平台开放平台创建应用，把 AppKey 与 AppSecret 填进来。`,
      400,
    );
  }

  if (credentials.accessToken) {
    return { alreadyConnected: true, authorizeUrl: null, connectorId: store.findByStudent(studentId, platform).id, platform };
  }

  const state = randomUUID().replaceAll('-', '');
  // state 里带 studentId：回调没有请求上下文，必须靠它找回归属
  store.saveState(state, { platform, returnTo, studentId });

  return {
    alreadyConnected: false,
    // 回调地址要让学生去平台后台配置，这里一并返回
    authorizeUrl: adapter.buildAuthorizeUrl({
      appKey: credentials.appKey,
      redirectUri: redirectUriFor(platform),
      state,
    }),
    connectorId: null,
    platform,
    redirectUri: redirectUriFor(platform),
    state,
  };
}

/**
 * 手动用授权码换 token（配不了回调地址时用）。
 *
 * 京东官方 FAQ 给的临时方案：把应用回调地址设为 `https://www.baidu.com`，
 * 授权后从地址栏拿 code，再用 code 换 token。京东换 token 时不校验 redirect_uri，
 * 所以这里不需要传；淘宝则必须与授权时一致。
 *
 * 淘宝不需要走这里——官方「用户授权工具」直接给 session，粘贴即可。
 */
export async function exchangeAuthorizationCode({ code, platform, studentId }) {
  const adapter = registry[platform];
  if (!adapter) throw httpError(`未知数据源: ${platform}`, 404);

  const credentials = readCredentials(studentId, platform);
  if (!credentials?.appKey || !credentials?.appSecret) {
    throw httpError('请先保存 AppKey 与 AppSecret，再用授权码换取 Token', 400);
  }
  if (!code) throw httpError('请填写授权码 code', 400);

  let token;
  try {
    token = await adapter.exchangeToken({
      appKey: credentials.appKey,
      appSecret: credentials.appSecret,
      code,
      redirectUri: platform === 'jd' ? undefined : redirectUriFor(platform),
    });
  } catch (error) {
    throw httpError(error.message, 400);
  }

  const now = new Date().toISOString();
  store.upsertConnector({
    credentials: { ...credentials, ...token, verifiedAt: now },
    identifier: platform,
    metadata: { credentialSource: 'student', exchangedAt: now },
    name: credentials.shopName ?? '学生自建应用',
    platform,
    studentId,
    transport: 'native',
  });

  return { expiresIn: token.expiresIn ?? null, mode: 'token', verifiedAt: now };
}

/**
 * 回调换 token。
 * state 校验失败 / 过期 / 重放 → 抛错；这是防 CSRF 的唯一闸门。
 */
export async function completeConnect({ code, state }) {
  const payload = store.consumeState(state);
  if (!payload) throw httpError('state 无效或已过期，请重新发起授权', 400);

  const { platform, studentId } = payload;
  const adapter = registry[platform];
  const credentials = readCredentials(studentId, platform);

  if (!adapter) throw httpError(`未知数据源: ${platform}`, 404);
  if (!credentials?.appKey || !credentials?.appSecret) {
    throw httpError('该数据源的应用凭证已被删除，请重新填写', 400);
  }
  if (!code) throw httpError('缺少授权码 code', 400);

  const token = await adapter.exchangeToken({
    appKey: credentials.appKey,
    appSecret: credentials.appSecret,
    code,
    redirectUri: redirectUriFor(platform),
  });

  // 合并保存：AppKey / AppSecret 保留，追加 access_token
  store.upsertConnector({
    credentials: { ...credentials, ...token, authorizedAt: new Date().toISOString() },
    identifier: platform,
    metadata: { credentialSource: 'student' },
    name: `${adapter.label}·学生自建应用`,
    platform,
    studentId,
    transport: 'native',
  });

  return {
    connectorId: store.findByStudent(studentId, platform).id,
    platform,
    studentId,
  };
}
