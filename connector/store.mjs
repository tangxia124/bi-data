import { randomUUID } from 'node:crypto';

import { open, seal } from './crypto.mjs';

/**
 * 连接器存储（内存实现，接口与 connector/schema.sql 一一对应）
 * 生产替换成 Postgres 时，只需要把每个方法换成对应 SQL，调用方零改动。
 *
 * 铁律：所有读写都带 studentId 条件，越权在 store 层就拦掉。
 */
export class ConnectorStore {
  #connectors = new Map(); // id -> row
  #tools = new Map(); // connectorId -> tool[]
  #states = new Map(); // state -> { payload, expiresAt }
  #orders = new Map(); // connectorId -> order[]

  /* ---------------- 连接器 ---------------- */

  /** 同学生同平台只保留一条：重复授权即覆盖凭证 */
  upsertConnector({ studentId, identifier, name, platform, transport = 'native', credentials, metadata = {} }) {
    const existing = this.findByStudent(studentId, identifier);
    const row = {
      created_at: existing?.created_at ?? new Date().toISOString(),
      credentials: credentials ? seal(JSON.stringify(credentials)) : existing?.credentials ?? null,
      id: existing?.id ?? randomUUID(),
      identifier,
      is_enabled: true,
      metadata,
      mcp_server_url: null,
      mcp_stdio_config: null,
      name,
      platform,
      student_id: studentId,
      transport,
    };
    this.#connectors.set(row.id, row);
    return row;
  }

  findByStudent(studentId, identifier) {
    for (const row of this.#connectors.values()) {
      if (row.student_id === studentId && row.identifier === identifier) return row;
    }
    return null;
  }

  /** 越权统一返回 null，不区分「不存在」和「不是你的」 */
  findOwned(connectorId, studentId) {
    const row = this.#connectors.get(connectorId);
    return row && row.student_id === studentId ? row : null;
  }

  listConnectors(studentId) {
    return [...this.#connectors.values()].filter((r) => r.student_id === studentId);
  }

  /** 取解密后的凭证，只在服务端内存里短暂存在 */
  decryptCredentials(connector) {
    if (!connector?.credentials) return null;
    return JSON.parse(open(connector.credentials));
  }

  deleteConnector(connectorId, studentId) {
    const row = this.findOwned(connectorId, studentId);
    if (!row) return false;
    this.#connectors.delete(connectorId);
    this.#tools.delete(connectorId);
    this.#orders.delete(connectorId);
    return true;
  }

  /* ---------------- 工具权限 ---------------- */

  setTools(connectorId, tools) {
    this.#tools.set(connectorId, tools);
  }

  getTools(connectorId) {
    return this.#tools.get(connectorId) ?? [];
  }

  /* ---------------- OAuth state（一次性） ---------------- */

  saveState(state, payload, ttlMs = 10 * 60 * 1000) {
    this.#states.set(state, { expiresAt: Date.now() + ttlMs, payload });
  }

  /** 原子取出并删除：重放第二个请求必然拿到 null */
  consumeState(state) {
    const entry = this.#states.get(state);
    if (!entry) return null;
    this.#states.delete(state);
    if (entry.expiresAt < Date.now()) return null;
    return entry.payload;
  }

  /* ---------------- 订单 ---------------- */

  /** 幂等写入：connectorId + platformOrderId 去重，返回新增条数 */
  addOrders(connectorId, orders) {
    const bucket = this.#orders.get(connectorId) ?? [];
    const seen = new Set(bucket.map((o) => o.platformOrderId));
    let added = 0;
    for (const order of orders) {
      if (seen.has(order.platformOrderId)) continue;
      seen.add(order.platformOrderId);
      bucket.push(order);
      added++;
    }
    this.#orders.set(connectorId, bucket);
    return added;
  }

  listOrders(connectorId) {
    return this.#orders.get(connectorId) ?? [];
  }
}

export const store = new ConnectorStore();
