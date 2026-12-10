/**
 * 端到端验证：鉴权、未配置凭证的明确拒绝、租户隔离、以及业务层映射与聚合。
 *
 * 说明：本仓库不再提供样例数据兜底，因此 HTTP 全链路（授权 → 同步）需要真实平台
 * AppKey 才能跑通。没有凭证时，正确的产品行为就是「明确失败」，测试断言的正是这一点。
 */
import { jd, taobao } from './src/adapters.mjs';
import { credentialMode, maskAppKey, validateCredentials } from './connector/credentials.mjs';
import { issueStudentToken } from './connector/crypto.mjs';
import { ConnectorStore } from './connector/store.mjs';
import { EXPORT_COLUMNS, toCsv, toExportRow, toExportRows } from './src/export.mjs';
import { jdCommonParams, jdSign, taobaoCommonParams, taobaoSign } from './src/sign.mjs';
import { ORDER_FIELDS, fromJd, fromTaobao, aggregate } from './src/unify.mjs';

const BASE = process.env.BASE ?? 'http://127.0.0.1:4317';
const as = (studentId) => ({ Authorization: `Bearer ${issueStudentToken(studentId)}` });

const call = async (path, headers, init = {}) => {
  const res = await fetch(BASE + path, { ...init, headers: { ...headers, ...init.headers } });
  return { body: await res.json(), status: res.status };
};

const check = (name, ok) => {
  if (!ok) throw new Error(name);
  console.log(`  ✓ ${name}`);
};

async function httpTests() {
  console.log('\n[HTTP] 接口行为');

  const noAuth = await call('/api/datasources', {});
  check('无令牌访问 → 401', noAuth.status === 401);

  const alice = as('s20240101');
  const sources = await call('/api/datasources', alice);
  const list = sources.body.items;

  check(`数据源只有真实平台，共 ${list.length} 个`, list.length === 2);
  check('不再包含样例数据集', !list.some((i) => i.identifier === 'sample'));
  check('未填凭证时 configured=false', list.every((i) => i.configured === false));

  // 未填凭证：必须明确拒绝，并引导学生去填
  const start = await call('/api/oauth/taobao/start', alice);
  check('未填凭证授权 → 400', start.status === 400);
  check('提示去填写凭证', start.body.error.includes('尚未填写'));

  // 凭证格式校验：空值 / 粘错位必须被挡住
  const empty = await call('/api/sources/taobao/credentials', alice, {
    body: JSON.stringify({ appKey: '', appSecret: '' }),
    method: 'POST',
  });
  check('空凭证 → 400', empty.status === 400);

  const sameValue = await call('/api/sources/taobao/credentials', alice, {
    body: JSON.stringify({ appKey: 'aaaaaaaaaa', appSecret: 'aaaaaaaaaa' }),
    method: 'POST',
  });
  check('AppKey 与 AppSecret 相同 → 400', sameValue.status === 400);

  const describe = await call('/api/sources/taobao/credentials', alice);
  check('校验失败不落库', describe.body.configured === false);

  // 诊断接口：没凭证时应该停在第 1 步，而不是报 500
  const diag = await call('/api/sources/taobao/diagnose', alice, { method: 'POST' });
  check('诊断：未填凭证停在第一步', diag.body.ok === false && diag.body.steps.length === 1);
  check('诊断：给出可操作提示', diag.body.steps[0].detail.includes('尚未填写'));

  // 越权：不存在的连接器对任何学生都返回 404
  const steal = await call('/api/sources/00000000-0000-0000-0000-000000000000/summary', alice);
  check('不存在的数据源 → 404', steal.status === 404);
}

function unitTests() {
  console.log('\n[Unit] 凭证脱敏与校验');

  check('脱敏：长 key 保留首尾 4 位', maskAppKey('1234567890abcdef') === '1234****cdef');
  check('脱敏：短 key 只留 2 位', maskAppKey('abc123') === 'ab****');
  check('脱敏：空值返回空串', maskAppKey('') === '');

  const throws = (fn, name) => {
    let threw = false;
    try {
      fn();
    } catch {
      threw = true;
    }
    check(name, threw);
  };

  throws(() => validateCredentials({ appKey: '', appSecret: 'x'.repeat(10) }), '空 AppKey 被拒绝');
  throws(() => validateCredentials({ appKey: 'x'.repeat(10), appSecret: '' }), '空 AppSecret 被拒绝');
  throws(() => validateCredentials({ appKey: 'short', appSecret: 'x'.repeat(10) }), '过短 AppKey 被拒绝');
  throws(
    () => validateCredentials({ appKey: 'samevalue1', appSecret: 'samevalue1' }),
    '相同的 Key/Secret 被拒绝',
  );

  // token 模式：AccessToken 选填，但填了就要校验
  throws(
    () => validateCredentials({ accessToken: 'short', appKey: 'x'.repeat(10), appSecret: 'y'.repeat(10) }),
    '过短 AccessToken 被拒绝',
  );
  throws(
    () =>
      validateCredentials({
        accessToken: 'y'.repeat(10),
        appKey: 'x'.repeat(10),
        appSecret: 'y'.repeat(10),
      }),
    'AccessToken 与 AppSecret 相同被拒绝',
  );

  const ok = validateCredentials({ appKey: '  1234567890  ', appSecret: ' abcdefghij ' });
  check('合法凭证自动去空格', ok.appKey === '1234567890' && ok.appSecret === 'abcdefghij');
  check('不填 token 时 accessToken 为 undefined', ok.accessToken === undefined);

  const withToken = validateCredentials({
    accessToken: '  tok_abcdefghijklmnop  ',
    appKey: '1234567890',
    appSecret: 'abcdefghij',
  });
  check('token 模式自动去空格', withToken.accessToken === 'tok_abcdefghijklmnop');

  // 凭证模式判定
  check('无 token → oauth 模式', credentialMode({ appKey: 'a', appSecret: 'b' }) === 'oauth');
  check(
    '有 token → token 模式',
    credentialMode({ accessToken: 't', appKey: 'a', appSecret: 'b' }) === 'token',
  );
}

function oauthTests() {
  console.log('\n[Unit] 授权端点与签名（对齐官方文档）');

  /* --- 淘宝 --- */
  const tbUrl = new URL(
    taobao.buildAuthorizeUrl({ appKey: 'k', redirectUri: 'https://a.com/cb', state: 's' }),
  );
  check(
    '淘宝 authorize = oauth.taobao.com/authorize',
    tbUrl.origin === 'https://oauth.taobao.com' && tbUrl.pathname === '/authorize',
  );
  check('淘宝 client_id 即 appkey', tbUrl.searchParams.get('client_id') === 'k');
  check('淘宝带 response_type=code', tbUrl.searchParams.get('response_type') === 'code');
  check('淘宝带上 state', tbUrl.searchParams.get('state') === 's');

  /* --- 京东 --- */
  const jdUrl = new URL(
    jd.buildAuthorizeUrl({ appKey: 'k', redirectUri: 'https://a.com/cb', state: 's' }),
  );
  check(
    '京东 authorize = open-oauth.jd.com/oauth2/to_login',
    jdUrl.origin === 'https://open-oauth.jd.com' && jdUrl.pathname === '/oauth2/to_login',
  );
  check(
    '京东参数是 app_key（不是 client_id）',
    jdUrl.searchParams.get('app_key') === 'k' && !jdUrl.searchParams.has('client_id'),
  );
  check('京东必带 scope=snsapi_base', jdUrl.searchParams.get('scope') === 'snsapi_base');

  /* --- 公共参数时间戳：两家都要求 yyyy-MM-dd HH:mm:ss --- */
  const pattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  check(
    '京东 timestamp 是日期字符串（不是秒级时间戳）',
    pattern.test(jdCommonParams('k', 'jingdong.pop.order.search', 't').timestamp),
  );
  check(
    '淘宝 timestamp 是日期字符串',
    pattern.test(taobaoCommonParams('k', 's', 'taobao.trades.sold.get').timestamp),
  );

  /* --- 签名 --- */
  const sig = taobaoSign({ a: '1', b: '2' }, 'secret');
  check('签名是 32 位大写十六进制', /^[0-9A-F]{32}$/.test(sig));
  check('参数顺序不影响签名结果', sig === taobaoSign({ b: '2', a: '1' }, 'secret'));
  check('京东签名规则与淘宝同构', jdSign({ a: '1' }, 'secret') === taobaoSign({ a: '1' }, 'secret'));
}

function mappingTests() {
  console.log('\n[Unit] 字段映射与聚合（不依赖外部接口）');

  const taobaoRaw = {
    buyer_nick: 'buyer_8891',
    created: '2026-12-01 10:20:00',
    orders: [{ num: 2, title: '女装/连衣裙' }],
    payment: '356.00',
    receiver_state: '浙江省',
    status: 'TRADE_FINISHED',
    tid: '3900000000001',
    trade_from: 'TAOBAO',
  };
  const jdRaw = {
    itemInfoList: [{ itemCount: 1, skuName: '手机通讯/智能手机' }],
    orderId: 'JD20261201001',
    orderStartTime: '2026-12-02 09:00:00',
    orderState: 'WaitOut',
    orderTotalPrice: 4999,
  };

  const t = fromTaobao(taobaoRaw, '淘宝店铺');
  check('淘宝映射：金额为数字', t.amount === 356);
  check('淘宝映射：类目归一化', t.category === '服饰');
  check('淘宝映射：买家脱敏', t.buyerMasked === 'bu***91');
  check('淘宝映射：件数求和', t.itemCount === 2);
  check('淘宝映射：商品名带出', t.productName === '女装/连衣裙');
  check('淘宝映射：只保留收货省份', t.province === '浙江省');
  check(
    '淘宝映射字段与 ORDER_FIELDS 契约一致',
    ORDER_FIELDS.length === Object.keys(t).length && ORDER_FIELDS.every((f) => f in t),
  );

  const j = fromJd(jdRaw, '京东店铺');
  check('京东映射：类目归一化', j.category === '3C数码');
  check('京东映射：状态映射', j.status === '已付款');

  const summary = aggregate([t, j]);
  check('聚合：GMV 正确', summary.totalGmv === 5355);
  check('聚合：订单数正确', summary.orderCount === 2);
  check('聚合：客单价正确', summary.unitPrice === 2677.5);
  check('聚合：类目排序（金额降序）', summary.byCategory[0].name === '3C数码');
  check('聚合：按日期升序', summary.byDate[0].date === '2026-12-01');

  // 租户隔离：store 层直接验证
  const store = new ConnectorStore();
  const a = store.upsertConnector({
    credentials: { accessToken: 'token-a' },
    identifier: 'taobao',
    name: 'A 的店铺',
    platform: 'taobao',
    studentId: 's20240101',
  });
  check('store：A 能读到自己的连接器', store.findOwned(a.id, 's20240101')?.id === a.id);
  check('store：B 读不到 A 的连接器', store.findOwned(a.id, 's20240102') === null);
  check('store：凭证可解密还原', store.decryptCredentials(a).accessToken === 'token-a');

  const added = store.addOrders(a.id, [t]);
  const again = store.addOrders(a.id, [t]);
  check('store：首次写入 1 条', added === 1);
  check('store：重复写入幂等', again === 0 && store.listOrders(a.id).length === 1);
}

function exportTests() {
  console.log('\n[Unit] 导出宽表（对齐 BI 案例数据结构）');

  const single = {
    amount: 356,
    category: '服饰',
    channel: '淘宝App',
    itemCount: 2,
    items: [{ amount: 356, itemId: '9001', name: '碎花连衣裙, 夏季款', quantity: 2 }],
    paidAt: '2026-12-01T02:20:00.000Z',
    platformOrderId: '3900000000001',
    productName: '碎花连衣裙, 夏季款',
    province: '浙江省',
    shopName: '淘宝店铺',
    status: '已完成',
  };

  const row = toExportRow(single, single.items[0], single.items);
  check('单价 = 销售额 ÷ 数量', row.unitPrice === 178);
  check('UTC 时间转为北京时间', row.orderedAt === '2026-12-01 10:20:00');
  check('成本额留空而不是编造', row.cost === '');
  check('毛利额留空（依赖成本价）', row.grossProfit === '');
  check('库存量留空（需商品接口）', row.stock === '');
  check('物流运单号留空（需物流接口）', row.trackingNo === '');
  check('收货城市留空（只采集到省）', row.city === '');

  /* 多商品订单必须展开成多行，否则商品维度失真 */
  const multi = {
    ...single,
    amount: 500,
    itemCount: 3,
    items: [
      { amount: 400, itemId: '9001', name: '连衣裙', quantity: 2 },
      { amount: 100, itemId: '9002', name: '腰带', quantity: 1 },
    ],
    platformOrderId: '3900000000002',
  };

  const multiRows = toExportRows(multi);
  check('多商品订单展开为多行', multiRows.length === 2);
  check('每行金额来自子订单', multiRows[0].amount === 400 && multiRows[1].amount === 100);
  check(
    '明细金额之和等于订单金额（不丢单、不重复）',
    multiRows.reduce((sum, r) => sum + r.amount, 0) === 500,
  );
  check('子订单号写入明细行', multiRows[1].itemId === '9002');
  check('单价按各行单独计算', multiRows[0].unitPrice === 200 && multiRows[1].unitPrice === 100);

  /* 子订单金额全缺失时按数量分摊，不能每行都记整单金额 */
  const noAmount = {
    ...multi,
    items: [
      { amount: 0, itemId: 'a', name: 'A', quantity: 3 },
      { amount: 0, itemId: 'b', name: 'B', quantity: 1 },
    ],
  };
  const shared = toExportRows(noAmount);
  check('金额缺失时按数量分摊', shared[0].amount === 375 && shared[1].amount === 125);

  /* 无子订单明细时退化为单行 */
  const plain = { ...single, items: [] };
  check('无明细时退化为单行', toExportRows(plain).length === 1);

  const csv = toCsv([single]);
  const headerLine = csv.replace(/^\uFEFF/, '').split('\r\n')[0];

  check('CSV 带 UTF-8 BOM（Excel 中文不乱码）', csv.startsWith('\uFEFF'));
  check('表头为中文列名', headerLine.startsWith('订单编号,子订单号,下单时间,商品名称'));
  check('列数与列定义一致', headerLine.split(',').length === EXPORT_COLUMNS.length);
  check('含逗号的商品名被引号包裹', csv.includes('"碎花连衣裙, 夏季款"'));
  check('单行订单 CSV 只有一行数据', csv.split('\r\n').length === 2);
  check('多商品订单 CSV 展开为两行数据', toCsv([multi]).split('\r\n').length === 3);
}

async function main() {
  await httpTests();
  unitTests();
  oauthTests();
  mappingTests();
  exportTests();
  console.log(
    '\n✅ 全部通过：鉴权 → 未填凭证拒绝 → 凭证校验 → 授权端点 → 字段映射 → 聚合 → 幂等 → 导出',
  );
}

main().catch((error) => {
  console.error('\n❌ 失败:', error.message);
  // 用 exitCode 而不是 process.exit()，避免 Windows 上 fetch keep-alive 未关闭时的 libuv 断言
  process.exitCode = 1;
});
