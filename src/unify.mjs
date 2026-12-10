/**
 * 统一数据契约（前端只认这一套字段，不认平台差异）
 * 这是整个方案的核心：换平台 = 换 adapter，前端零改动。
 */
export const ORDER_FIELDS = [
  'source', // 'taobao' | 'jd'
  'platformOrderId', // 平台订单号
  'shopName',
  'paidAt', // ISO 时间
  'amount', // 实付金额（元，数字）
  'itemCount',
  'category', // 归一化后的类目
  'channel', // 归一化后的来源渠道
  'status',
  'buyerMasked', // 脱敏买家标识
  'productName', // 商品名（BI 建图需要）
  'province', // 收货省份（只到省，不落市以下）
  'items', // 子订单明细（一个订单可能含多个商品）
];

/** 类目归一化：平台类目名千奇百怪，落到实训用的固定类目桶 */
const CATEGORY_MAP = [
  [/(女装|男装|服饰|连衣裙|T恤|裤)/, '服饰'],
  [/(手机|数码|电脑|耳机|3C|家电)/, '3C数码'],
  [/(食品|零食|生鲜|饮料|茶)/, '食品生鲜'],
  [/(家居|家装|厨房|收纳|床品)/, '家居日用'],
  [/(美妆|护肤|口红|洗护)/, '美妆个护'],
];

export function normalizeCategory(raw) {
  if (!raw) return '其他';
  for (const [re, name] of CATEGORY_MAP) if (re.test(raw)) return name;
  return '其他';
}

/** 粗粒度脱敏：只留首尾各 2 字符，中间固定 * */
export function maskBuyer(id) {
  if (!id) return '匿名';
  const s = String(id);
  if (s.length <= 4) return `${s[0] ?? ''}***`;
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

/**
 * 淘宝订单 → 统一订单
 * 真实字段：tid / payment / created / orders[] / receiver_state / status
 */
export function fromTaobao(raw, shopName = '淘宝店铺') {
  const orders = raw.orders ?? [];
  return {
    amount: Number(raw.payment ?? 0),
    buyerMasked: maskBuyer(raw.buyer_nick),
    category: normalizeCategory(orders[0]?.title ?? raw.category),
    channel: raw.trade_from === 'WTX' ? '微信' : '淘宝App',
    itemCount: orders.reduce((n, o) => n + Number(o.num ?? 1), 0),
    // 子订单明细：BI 的「订单明细」是行级，导出时按这里逐行展开
    items: orders.map((o) => ({
      amount: Number(o.payment ?? 0),
      itemId: String(o.oid ?? ''),
      name: o.title ?? '',
      quantity: Number(o.num ?? 1),
    })),
    paidAt: new Date(String(raw.created).replace(' ', 'T') + '+08:00').toISOString(),
    platformOrderId: String(raw.tid),
    productName: orders[0]?.title ?? '',
    // 只保留省级：地域分析够用，又不把详细地址落库
    province: raw.receiver_state ?? '',
    shopName,
    source: 'taobao',
    status: raw.status === 'TRADE_FINISHED' ? '已完成' : '已付款',
  };
}

/**
 * 京东订单 → 统一订单
 * 真实字段：orderId / orderTotalPrice / orderStartTime / itemInfoList[] / orderState
 */
export function fromJd(raw, shopName = '京东店铺') {
  const items = raw.itemInfoList ?? [];
  return {
    amount: Number(raw.orderTotalPrice ?? 0),
    buyerMasked: maskBuyer(raw.pin),
    category: normalizeCategory(items[0]?.skuName),
    channel: raw.orderSource === 'wx' ? '微信' : '京东App',
    itemCount: items.reduce((n, o) => n + Number(o.itemCount ?? 1), 0),
    items: items.map((i) => ({
      amount: Number(i.itemTotal ?? 0),
      itemId: String(i.skuId ?? ''),
      name: i.skuName ?? '',
      quantity: Number(i.itemCount ?? 1),
    })),
    paidAt: new Date(String(raw.orderStartTime).replace(' ', 'T') + '+08:00').toISOString(),
    platformOrderId: String(raw.orderId),
    productName: items[0]?.skuName ?? '',
    // order.search 不返回收货地址，只有 order.get 才有 consigneeInfo，故留空
    province: raw.consigneeInfo?.province ?? '',
    shopName,
    source: 'jd',
    status: raw.orderState === 'WaitOut' ? '已付款' : '已完成',
  };
}

/** 给前端的分析结果：一次聚合，前端直接画图 */
export function aggregate(orders) {
  const gmv = orders.reduce((s, o) => s + o.amount, 0);
  const byCategory = {};
  const byDate = {};
  for (const o of orders) {
    byCategory[o.category] = (byCategory[o.category] ?? 0) + o.amount;
    const d = o.paidAt.slice(0, 10);
    byDate[d] = (byDate[d] ?? 0) + o.amount;
  }
  return {
    byCategory: Object.entries(byCategory)
      .map(([name, amount]) => ({ amount: Number(amount.toFixed(2)), name }))
      .sort((a, b) => b.amount - a.amount),
    byDate: Object.entries(byDate)
      .map(([date, amount]) => ({ amount: Number(amount.toFixed(2)), date }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    orderCount: orders.length,
    totalGmv: Number(gmv.toFixed(2)),
    unitPrice: orders.length ? Number((gmv / orders.length).toFixed(2)) : 0,
  };
}
