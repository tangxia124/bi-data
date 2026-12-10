import { beijingTimestamp, jdCommonParams, jdSign, taobaoCommonParams, taobaoSign } from './sign.mjs';
import { fromJd, fromTaobao } from './unify.mjs';

/**
 * 平台适配器。只放真实开放平台实现——
 * 没有凭证就报错，不用样例数据掩盖失败。
 *
 * 每个适配器实现：
 *   buildAuthorizeUrl({ appKey, redirectUri, state }) => string
 *   exchangeToken({ appKey, appSecret, code, redirectUri }) => { accessToken, expiresIn, refreshToken }
 *   pullOrders({ appKey, appSecret, token, since, pageSize }) => raw[]
 *   mapOrder(raw) => unifiedOrder
 */

const TAOBAO_API = 'https://eco.taobao.com/router/rest';
const JD_API = 'https://api.jd.com/routerjson';

/** 拉单默认回溯窗口：两家都有时间跨度上限，30 天最安全 */
const DEFAULT_LOOKBACK_DAYS = 30;

const lookbackStart = (since) => {
  const from = since ? new Date(since) : new Date(Date.now() - DEFAULT_LOOKBACK_DAYS * 86_400_000);
  return beijingTimestamp(from);
};

/* ------------------------------------------------------------------ *
 * 淘宝 / 天猫
 * 文档：https://open.taobao.com/doc.htm?docId=102635
 * ------------------------------------------------------------------ */
export const taobao = {
  authMode: 'oauth',
  capabilities: ['taobao.trades.sold.get', 'taobao.trade.fullinfo.get'],
  id: 'taobao',
  label: '淘宝 / 天猫',

  buildAuthorizeUrl({ appKey, redirectUri, state }) {
    const u = new URL('https://oauth.taobao.com/authorize');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', appKey); // 淘宝的 client_id 就是 appkey
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('view', 'web');
    return u.toString();
  },

  /** POST https://oauth.taobao.com/token */
  async exchangeToken({ appKey, appSecret, code, redirectUri }) {
    const res = await fetch('https://oauth.taobao.com/token', {
      body: new URLSearchParams({
        client_id: appKey,
        client_secret: appSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    const json = await res.json();
    if (!json.access_token) throw new Error(`淘宝换取 token 失败: ${JSON.stringify(json)}`);
    return {
      accessToken: json.access_token,
      expiresIn: json.expires_in,
      refreshToken: json.refresh_token,
    };
  },

  /** taobao.trades.sold.get：只能查近 3 个月，返回的是精简字段，详情要 trade.fullinfo.get */
  async pullOrders({ appKey, appSecret, since, token, pageSize = 100 }) {
    const params = {
      ...taobaoCommonParams(appKey, token, 'taobao.trades.sold.get'),
      end_modified: beijingTimestamp(),
      fields: 'tid,payment,created,status,trade_from,buyer_nick,receiver_state,orders',
      page_no: '1',
      page_size: String(pageSize),
      start_modified: lookbackStart(since),
      use_has_next: 'true',
    };
    params.sign = taobaoSign(params, appSecret);

    const res = await fetch(TAOBAO_API, {
      body: new URLSearchParams(params),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    const json = await res.json();
    if (json.error_response) throw new Error(`淘宝接口报错: ${json.error_response.msg}`);
    return json.trades_sold_get_response?.trades?.trade ?? [];
  },

  mapOrder: (raw) => fromTaobao(raw),
};

/* ------------------------------------------------------------------ *
 * 京东（JOS 商家自用型应用）
 * 授权文档：https://jos.jd.com/commondoc.html?listId=32
 * ------------------------------------------------------------------ */
export const jd = {
  authMode: 'oauth',
  capabilities: ['jingdong.pop.order.search', 'jingdong.pop.order.get'],
  id: 'jd',
  label: '京东',

  /** GET https://open-oauth.jd.com/oauth2/to_login —— 参数是 app_key，scope 必填 */
  buildAuthorizeUrl({ appKey, redirectUri, state }) {
    const u = new URL('https://open-oauth.jd.com/oauth2/to_login');
    u.searchParams.set('app_key', appKey);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', 'snsapi_base');
    u.searchParams.set('state', state);
    return u.toString();
  },

  /**
   * GET https://open-oauth.jd.com/oauth2/access_token
   * 京东这一步不需要 redirect_uri，也不做签名（app_secret 直接作为参数）。
   */
  async exchangeToken({ appKey, appSecret, code }) {
    const u = new URL('https://open-oauth.jd.com/oauth2/access_token');
    u.searchParams.set('app_key', appKey);
    u.searchParams.set('app_secret', appSecret);
    u.searchParams.set('grant_type', 'authorization_code');
    u.searchParams.set('code', code);

    const res = await fetch(u);
    const json = await res.json();
    if (!json.access_token) throw new Error(`京东换取 token 失败: ${JSON.stringify(json)}`);
    return {
      accessToken: json.access_token,
      expiresIn: json.expires_in,
      refreshToken: json.refresh_token,
    };
  },

  /**
   * jingdong.pop.order.search
   * 业务参数整体打包进 `360buy_param_json`，字段用 snake_case；
   * start_date / end_date 跨度不得超过 1 个月，order_state 必填。
   */
  async pullOrders({ appKey, appSecret, since, token, pageSize = 100 }) {
    const params = {
      ...jdCommonParams(appKey, 'jingdong.pop.order.search', token),
      '360buy_param_json': JSON.stringify({
        end_date: beijingTimestamp(),
        order_state: 'ALL',
        page: '1',
        page_size: String(Math.min(pageSize, 100)),
        start_date: lookbackStart(since),
      }),
    };
    params.sign = jdSign(params, appSecret);

    const res = await fetch(JD_API, {
      body: new URLSearchParams(params),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    const json = await res.json();

    // 京东把 response 拼成了 responce，这是它自己的历史拼写
    const inner = json.jingdong_pop_order_search_responce?.searchorderinfo_result;
    if (!inner) throw new Error(`京东接口报错: ${JSON.stringify(json).slice(0, 300)}`);
    return inner.orderInfoList ?? [];
  },

  mapOrder: (raw) => fromJd(raw),
};

export const registry = { jd, taobao };
