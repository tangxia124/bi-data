import { jdCommonParams, jdSign, taobaoCommonParams, taobaoSign } from '../src/sign.mjs';
import { store } from './store.mjs';

/**
 * 学生自持凭证：每个学生填自己的 AppKey / AppSecret。
 *
 * 安全铁律：
 * 1. AppSecret 只写不读 —— 接口永远只返回脱敏后的 AppKey，绝不回显 secret；
 * 2. 落库前 AES-256-GCM 加密，密钥来自 TOKEN_ENC_KEY；
 * 3. 保存时立即向平台发一次轻量请求验真，避免「填错了还以为连上了」。
 */

const TAOBAO_API = 'https://eco.taobao.com/router/rest';
const JD_API = 'https://api.jd.com/routerjson';

/** 只露出前 4 位 + 后 4 位，中间固定 **** */
export const maskAppKey = (appKey) => {
  if (!appKey) return '';
  const key = String(appKey);
  if (key.length <= 8) return `${key.slice(0, 2)}****`;
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
};

/**
 * 校验学生提交的凭证格式。
 *
 * 两种模式：
 * - `oauth`：只填 AppKey + AppSecret，保存后需要走 OAuth 跳转拿 token；
 * - `token`：额外填 AccessToken，保存后直接可用，跳过 OAuth 跳转
 *   （适合「没有备案域名、配不了回调地址」的场景）。
 *
 * 注意：AccessToken **不能**替代 AppSecret —— 淘宝/京东每次调用都要用
 * AppSecret 现算 sign，三者缺一不可。
 */
export function validateCredentials({ appKey, appSecret, accessToken }) {
  const key = String(appKey ?? '').trim();
  const secret = String(appSecret ?? '').trim();
  const token = String(accessToken ?? '').trim();

  if (!key) throw Object.assign(new Error('AppKey 不能为空'), { status: 400 });
  if (!secret) throw Object.assign(new Error('AppSecret 不能为空（签名必需，access_token 替代不了）'), { status: 400 });
  if (key.length < 8) throw Object.assign(new Error('AppKey 长度不正确，请从平台后台完整复制'), { status: 400 });
  if (secret.length < 8) throw Object.assign(new Error('AppSecret 长度不正确，请从平台后台完整复制'), { status: 400 });
  if (key === secret) throw Object.assign(new Error('AppKey 与 AppSecret 不能相同，请检查是否粘贴错位'), { status: 400 });
  if (token && token.length < 16) {
    throw Object.assign(new Error('AccessToken 长度不正确，请完整复制（通常 32 位以上）'), { status: 400 });
  }
  if (token && token === secret) {
    throw Object.assign(new Error('AccessToken 与 AppSecret 不能相同，请检查是否粘贴错位'), { status: 400 });
  }

  return { accessToken: token || undefined, appKey: key, appSecret: secret };
}

/** 凭证模式：有 token 就是直接可用，否则还要走 OAuth */
export const credentialMode = (credentials) => (credentials?.accessToken ? 'token' : 'oauth');

/** 淘宝验真（无 token 模式）：taobao.time.get 是最轻的接口，无需任何权限即可调用 */
export async function verifyTaobaoCredentials({ appKey, appSecret }) {
  const params = { ...taobaoCommonParams(appKey, null, 'taobao.time.get') };
  params.sign = taobaoSign(params, appSecret);

  const json = await postTaobao(params);
  if (json.error_response) {
    const { msg, sub_msg: subMsg } = json.error_response;
    throw Object.assign(new Error(`淘宝拒绝该凭证：${subMsg ?? msg}`), { status: 400 });
  }
  return { serverTime: json.time_get_response?.time ?? null };
}

/** 京东验真（无 token 模式）：jingdong.area.province.get 无需权限 */
export async function verifyJdCredentials({ appKey, appSecret }) {
  const params = { ...jdCommonParams(appKey, 'jingdong.area.province.get', null) };
  params.sign = jdSign(params, appSecret);

  const json = await postJd(params);
  if (json.error_response) {
    throw Object.assign(new Error(`京东拒绝该凭证：${json.error_response.zh_desc}`), { status: 400 });
  }
  return { serverTime: null };
}

/**
 * 淘宝 token 验真：user.seller.get 需要有效 session。
 * 成功说明 AppKey / AppSecret / AccessToken 三者都可用且互相匹配。
 */
export async function verifyTaobaoToken({ appKey, appSecret, accessToken }) {
  const params = {
    ...taobaoCommonParams(appKey, accessToken, 'taobao.user.seller.get'),
    fields: 'nick,user_id',
  };
  params.sign = taobaoSign(params, appSecret);

  const json = await postTaobao(params);
  if (json.error_response) {
    const { msg, sub_msg: subMsg } = json.error_response;
    throw Object.assign(new Error(`淘宝拒绝该 AccessToken：${subMsg ?? msg}（可能已过期或不属于该 AppKey）`), {
      status: 400,
    });
  }
  const user = json.user_seller_get_response?.user;
  // 有些账号类型返回空对象，此时只能认为「接口没报错」= 有效
  return { sellerNick: user?.nick ?? null };
}

/** 京东 token 验真：pop.order.search 需要 access_token */
export async function verifyJdToken({ appKey, appSecret, accessToken }) {
  const params = {
    ...jdCommonParams(appKey, 'jingdong.pop.order.search', accessToken),
    '360buy_param_json': JSON.stringify({ page: '1', pageSize: '1' }),
  };
  params.sign = jdSign(params, appSecret);

  const json = await postJd(params);
  if (json.error_response) {
    throw Object.assign(
      new Error(`京东拒绝该 AccessToken：${json.error_response.zh_desc}（可能已过期或不属于该 AppKey）`),
      { status: 400 },
    );
  }
  return { serverTime: null };
}

/** 统一的 HTTP 请求包装：网络错误给出可操作的提示 */
async function postTaobao(params) {
  let res;
  try {
    res = await fetch(TAOBAO_API, {
      body: new URLSearchParams(params),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
  } catch {
    throw Object.assign(new Error('无法连接淘宝开放平台，请检查服务器网络或代理设置'), { status: 502 });
  }
  return res.json();
}

async function postJd(params) {
  let res;
  try {
    res = await fetch(JD_API, {
      body: new URLSearchParams(params),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
  } catch {
    throw Object.assign(new Error('无法连接京东开放平台，请检查服务器网络或代理设置'), { status: 502 });
  }
  return res.json();
}

const APP_VERIFIERS = { jd: verifyJdCredentials, taobao: verifyTaobaoCredentials };
const TOKEN_VERIFIERS = { jd: verifyJdToken, taobao: verifyTaobaoToken };

/**
 * 保存凭证：校验格式 → 向平台验真 → 加密落库。
 * 带 AccessToken 时用需要鉴权的接口验真，验证三者是否匹配；
 * 不带时只验 AppKey/AppSecret，保存后仍需走 OAuth。
 */
export async function saveCredentials({ accessToken, appKey, appSecret, platform, studentId }) {
  if (!APP_VERIFIERS[platform]) throw Object.assign(new Error(`未知数据源: ${platform}`), { status: 404 });

  const normalized = validateCredentials({ accessToken, appKey, appSecret });
  const probe = normalized.accessToken
    ? await TOKEN_VERIFIERS[platform](normalized)
    : await APP_VERIFIERS[platform](normalized);

  const now = new Date().toISOString();

  store.upsertConnector({
    // 只存 AppKey 与加密后的 Secret / Token；verifiedAt 供前端展示「上次验证时间」
    credentials: {
      accessToken: normalized.accessToken,
      appKey: normalized.appKey,
      appSecret: normalized.appSecret,
      verifiedAt: now,
    },
    identifier: platform,
    metadata: { credentialSource: 'student', serverTime: probe.serverTime },
    name: probe.sellerNick ? `${platform === 'taobao' ? '淘宝' : '京东'}·${probe.sellerNick}` : '学生自建应用',
    platform,
    studentId,
    transport: 'native',
  });

  return {
    appKeyMasked: maskAppKey(normalized.appKey),
    mode: credentialMode(normalized),
    verifiedAt: now,
  };
}

/** 读取学生凭证（解密），仅供服务端内部使用 */
export function readCredentials(studentId, platform) {
  const connector = store.findByStudent(studentId, platform);
  if (!connector) return null;
  return store.decryptCredentials(connector);
}

/** 对外展示：永远不含 secret / token */
export function describeCredentials(studentId, platform) {
  const credentials = readCredentials(studentId, platform);
  if (!credentials?.appKey) return { configured: false, mode: null };
  return {
    appKeyMasked: maskAppKey(credentials.appKey),
    configured: true,
    mode: credentialMode(credentials),
    verifiedAt: credentials.verifiedAt ?? null,
  };
}

/** 删除凭证：连同 access_token 一起清掉 */
export function removeCredentials(studentId, platform) {
  const connector = store.findByStudent(studentId, platform);
  if (!connector) return false;
  return store.deleteConnector(connector.id, studentId);
}
