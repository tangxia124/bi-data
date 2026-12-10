/**
 * 导出宽表：字段对齐「跨赢商务数据分析」BI 平台的零售案例数据结构
 *
 * 案例数据集标注的字段是：订单明细 · 物流运单 · 商品类目 · 销售额 · 毛利额 · 库存量
 *
 * 关键点：BI 的「订单明细」是**行级**（一个商品一行），而订单对象是订单级的。
 * 一个订单含多个商品时必须展开成多行，否则商品维度和品类聚合都会失真。
 *
 * 三列留空是刻意的：
 *   - 毛利额 = 销售额 − 成本额，平台不返回进货价
 *   - 库存量 → 需要商品接口（items.onsale.get / ware）
 *   - 物流运单号 → 需要物流接口
 * 留空而不是编造，让学生自己撞上「平台数据永远缺一块」这个真实约束。
 */

/** 列定义：label 直接作为 CSV 表头，对齐 BI 的中文字段习惯 */
export const EXPORT_COLUMNS = [
  { key: 'orderId', label: '订单编号' },
  { key: 'itemId', label: '子订单号' },
  { key: 'orderedAt', label: '下单时间' },
  { key: 'productName', label: '商品名称' },
  { key: 'category', label: '商品类目' },
  { key: 'channel', label: '销售渠道' },
  { key: 'quantity', label: '数量' },
  { key: 'unitPrice', label: '单价' },
  { key: 'amount', label: '销售额' },
  { key: 'cost', label: '成本额' },
  { key: 'grossProfit', label: '毛利额' },
  { key: 'province', label: '收货省份' },
  { key: 'city', label: '收货城市' },
  { key: 'trackingNo', label: '物流运单号' },
  { key: 'stock', label: '库存量' },
  { key: 'status', label: '订单状态' },
  { key: 'shop', label: '店铺' },
];

const round2 = (n) => Number(n.toFixed(2));

/**
 * ISO(UTC) → Asia/Shanghai 的 "YYYY-MM-DD HH:mm:ss"
 * 内部存的是 UTC，BI 工具按本地时间理解，不转时区会整体差 8 小时。
 */
const toLocalTime = (iso) => {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return '';
  // sv-SE 的输出恰好是 "YYYY-MM-DD HH:mm:ss"
  return date.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 19);
};

/**
 * 单行金额：优先取子订单金额；全部缺失时按数量分摊订单总额，
 * 避免多商品订单每一行都重复计入整单金额。
 */
const resolveAmount = (order, item, items) => {
  const own = Number(item?.amount ?? 0);
  if (own > 0) return own;

  const anyKnown = items.some((i) => Number(i.amount ?? 0) > 0);
  if (anyKnown) return 0;

  const totalQuantity = items.reduce((sum, i) => sum + Math.max(Number(i.quantity ?? 1), 1), 0);
  const share = Math.max(Number(item?.quantity ?? 1), 1) / totalQuantity;
  return Number(order.amount ?? 0) * share;
};

/** 统一订单 + 单个商品 → 导出行 */
export function toExportRow(order, item, items = item ? [item] : []) {
  const quantity = Math.max(Number(item?.quantity ?? order.itemCount ?? 1), 1);
  const amount = item ? resolveAmount(order, item, items) : Number(order.amount ?? 0);

  return {
    amount: round2(amount),
    category: order.category ?? '其他',
    channel: order.channel ?? '',
    city: '', // 只采集到省，市以下不落库
    cost: '', // 平台不返回成本价
    grossProfit: '', // 依赖成本价，留空
    itemId: item?.itemId ?? '',
    orderId: order.platformOrderId ?? '',
    orderedAt: toLocalTime(order.paidAt),
    productName: item?.name || order.productName || '',
    province: order.province ?? '',
    quantity,
    shop: order.shopName ?? '',
    status: order.status ?? '',
    stock: '', // 需要商品接口
    trackingNo: '', // 需要物流接口
    unitPrice: round2(amount / quantity),
  };
}

/** 订单 → 多行（无子订单明细时退化为单行） */
export function toExportRows(order) {
  const items = order.items ?? [];
  if (items.length === 0) return [toExportRow(order, null)];
  return items.map((item) => toExportRow(order, item, items));
}

/** 单元格转义：含逗号 / 引号 / 换行时必须包起来，内部引号翻倍 */
const escapeCell = (value) => {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/**
 * 生成 CSV。
 * 开头加 UTF-8 BOM，否则 Excel 打开中文列名会乱码；
 * 换行用 CRLF，兼容 Excel 与国内 BI 工具的导入解析。
 */
export function toCsv(orders) {
  const header = EXPORT_COLUMNS.map((column) => column.label).join(',');

  const rows = orders
    .flatMap((order) => toExportRows(order))
    .map((row) => EXPORT_COLUMNS.map((column) => escapeCell(row[column.key])).join(','));

  return `\uFEFF${[header, ...rows].join('\r\n')}`;
}

/** 导出文件名：平台 + 日期，全英文避免下载时编码问题 */
export const exportFileName = (platform, date = new Date()) => {
  const stamp = date.toISOString().slice(0, 10).replaceAll('-', '');
  return `bi-data-${platform}-${stamp}.csv`;
};
