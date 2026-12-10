import { z } from 'zod';

import { startConnect } from '../connector/oauth.mjs';
import { registry } from '../src/adapters.mjs';
import { aggregate } from '../src/unify.mjs';

/**
 * MCP 工具定义（与传输方式解耦）
 *
 * 参考 lobework 的权限映射：permission 决定 humanIntervention
 *   auto            → 模型可自由调用
 *   needs_approval  → 必须人工确认（跳出浏览器 / 消耗平台配额）
 *   disabled        → 硬禁用
 *
 * MCP 协议侧用标准 annotations 表达同一语义，避免自造字段。
 */
const PERMISSION_TO_ANNOTATIONS = {
  auto: { destructiveHint: false, openWorldHint: false, readOnlyHint: true },
  needs_approval: { destructiveHint: true, openWorldHint: true, readOnlyHint: false },
};

export const TOOL_DEFINITIONS = [
  {
    annotations: { ...PERMISSION_TO_ANNOTATIONS.auto, title: '列出可用数据源' },
    description:
      '列出平台支持的数据源，以及当前学生是否已连接。返回每个数据源的 platform 标识、名称、连接状态。只需要读，不消耗平台配额。',
    handler: async (_args, { store, studentId }) => {
      const items = Object.values(registry).map((adapter) => {
        const connector = store.findByStudent(studentId, adapter.id);
        return {
          authMode: adapter.authMode,
          connected: Boolean(connector),
          connectorId: connector?.id ?? null,
          label: adapter.label,
          platform: adapter.id,
        };
      });
      return { items };
    },
    inputSchema: {},
    name: 'list_datasources',
    permission: 'auto',
  },
  {
    annotations: { ...PERMISSION_TO_ANNOTATIONS.needs_approval, title: '发起数据源授权' },
    description:
      '为当前学生发起某个平台的授权。需要学生先在工作台填写自己的 AppKey / AppSecret；未填写时会返回明确错误，不会用样例数据兜底。返回的 authorizeUrl 需学生在浏览器打开。',
    handler: async ({ platform }, { studentId }) => {
      const result = startConnect({ platform, studentId });
      return {
        alreadyConnected: result.alreadyConnected,
        authorizeUrl: result.authorizeUrl,
        connectorId: result.connectorId,
        platform,
        nextStep: result.alreadyConnected
          ? '该数据源已授权，可以直接调用 sync_orders 拉取数据'
          : '请在浏览器打开 authorizeUrl 完成授权，然后调用 sync_orders',
      };
    },
    inputSchema: {
      platform: z.enum(['taobao', 'jd']).describe('数据源平台标识'),
    },
    name: 'connect_datasource',
    permission: 'needs_approval',
  },
  {
    annotations: { ...PERMISSION_TO_ANNOTATIONS.needs_approval, title: '同步订单' },
    description:
      '从已连接的数据源增量拉取订单，映射到统一 schema 后落库。幂等：重复调用不会产生重复订单。会消耗平台接口配额，需要人工确认。',
    handler: async ({ connectorId }, { store, studentId }) => {
      const connector = store.findOwned(connectorId, studentId);
      if (!connector) throw new Error('数据源不存在或不属于当前学生');

      const adapter = registry[connector.platform];
      const credentials = store.decryptCredentials(connector);
      if (!credentials?.appKey || !credentials?.appSecret) {
        throw new Error('尚未填写应用凭证，请先在数据源面板填写 AppKey / AppSecret');
      }
      if (!credentials.accessToken) {
        throw new Error('数据源尚未完成授权，请先调用 connect_datasource');
      }

      const raw = await adapter.pullOrders({
        appKey: credentials.appKey,
        appSecret: credentials.appSecret,
        token: credentials.accessToken,
      });
      const orders = raw.map((r) => ({
        ...adapter.mapOrder(r),
        shopName: connector.name,
      }));
      const added = store.addOrders(connectorId, orders);

      return {
        added,
        platform: connector.platform,
        totalOrders: store.listOrders(connectorId).length,
      };
    },
    inputSchema: {
      connectorId: z.string().describe('list_datasources 返回的 connectorId'),
    },
    name: 'sync_orders',
    permission: 'needs_approval',
  },
  {
    annotations: { ...PERMISSION_TO_ANNOTATIONS.auto, title: '订单透视分析' },
    description:
      '对已同步的订单做多维聚合：总 GMV、订单数、客单价，以及按类目、按日期、按渠道的分布。只读，学生可以直接看到分析结果。',
    handler: async ({ connectorId }, { store, studentId }) => {
      const connector = store.findOwned(connectorId, studentId);
      if (!connector) throw new Error('数据源不存在或不属于当前学生');

      const orders = store.listOrders(connectorId);
      if (orders.length === 0) throw new Error('该数据源还没有数据，请先调用 sync_orders');

      return aggregate(orders);
    },
    inputSchema: {
      connectorId: z.string().describe('list_datasources 返回的 connectorId'),
    },
    name: 'analyze_orders',
    permission: 'auto',
  },
  {
    annotations: { ...PERMISSION_TO_ANNOTATIONS.auto, title: '订单明细查询' },
    description:
      '按类目、金额区间筛选订单明细，最多返回 limit 条。只读，用于让学生核对原始数据。',
    handler: async ({ category, connectorId, limit, minAmount }, { store, studentId }) => {
      const connector = store.findOwned(connectorId, studentId);
      if (!connector) throw new Error('数据源不存在或不属于当前学生');

      const filtered = store
        .listOrders(connectorId)
        .filter((o) => (category ? o.category === category : true))
        .filter((o) => (minAmount == null ? true : o.amount >= minAmount))
        .sort((a, b) => b.paidAt.localeCompare(a.paidAt))
        .slice(0, limit);

      return { items: filtered, total: filtered.length };
    },
    inputSchema: {
      category: z.string().optional().describe('类目名，如「3C数码」'),
      connectorId: z.string().describe('list_datasources 返回的 connectorId'),
      limit: z.number().int().min(1).max(100).default(20).describe('返回条数上限'),
      minAmount: z.number().min(0).optional().describe('最小实付金额（元）'),
    },
    name: 'query_orders',
    permission: 'auto',
  },
];
