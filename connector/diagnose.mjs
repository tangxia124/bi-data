import { registry } from '../src/adapters.mjs';
import {
  maskAppKey,
  readCredentials,
  verifyJdCredentials,
  verifyJdToken,
  verifyTaobaoCredentials,
  verifyTaobaoToken,
} from './credentials.mjs';

/**
 * 连通性诊断：按调用链逐环节验证，哪一步断了就停在哪一步。
 *
 *   1. 凭证是否已保存（AppKey / AppSecret）
 *   2. AppKey / AppSecret 是否有效   → 调免权限接口
 *   3. access_token 是否有效         → 调需权限接口
 *   4. 订单接口能否调通              → 真实拉 1 条
 *
 * 学生遇到「同步失败」时，看这个比看一句 error 有用得多。
 */

const APP_PROBES = { jd: verifyJdCredentials, taobao: verifyTaobaoCredentials };
const TOKEN_PROBES = { jd: verifyJdToken, taobao: verifyTaobaoToken };

export async function diagnose({ platform, studentId }) {
  const adapter = registry[platform];
  if (!adapter) throw Object.assign(new Error(`未知数据源: ${platform}`), { status: 404 });

  const steps = [];
  const add = (name, ok, detail) => steps.push({ detail, name, ok });
  const result = () => ({ ok: steps.every((s) => s.ok), platform, steps });

  /* 1. 凭证存在性 */
  const credentials = readCredentials(studentId, platform);
  if (!credentials?.appKey || !credentials?.appSecret) {
    add('凭证已保存', false, '尚未填写 AppKey / AppSecret');
    return result();
  }
  add('凭证已保存', true, `AppKey ${maskAppKey(credentials.appKey)}`);

  /* 2. AppKey / AppSecret 有效性（免权限接口，不消耗订单配额） */
  try {
    const probe = await APP_PROBES[platform](credentials);
    add('AppKey / AppSecret 有效', true, probe.serverTime ? `平台时间 ${probe.serverTime}` : '已通过');
  } catch (error) {
    add('AppKey / AppSecret 有效', false, error.message);
    return result();
  }

  /* 3. access_token 有效性 */
  if (!credentials.accessToken) {
    add('access_token', false, '尚未授权：走 OAuth 回调，或手动粘贴 token');
    return result();
  }
  try {
    const probe = await TOKEN_PROBES[platform](credentials);
    add('access_token 有效', true, probe.sellerNick ? `卖家 ${probe.sellerNick}` : '已通过');
  } catch (error) {
    add('access_token 有效', false, error.message);
    return result();
  }

  /* 4. 订单接口：真实拉 1 条，验证参数结构是否正确 */
  try {
    const raw = await adapter.pullOrders({
      appKey: credentials.appKey,
      appSecret: credentials.appSecret,
      pageSize: 1,
      token: credentials.accessToken,
    });
    add('订单接口可调用', true, `返回 ${raw.length} 条`);
  } catch (error) {
    add('订单接口可调用', false, error.message);
  }

  return result();
}
