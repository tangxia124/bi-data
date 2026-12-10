-- ============================================================
-- bi-data · 数据源连接器（对齐 lobework 的 connectors / connector_tools）
-- 关键设计：所有业务表都带 student_id，租户隔离在数据库层就成立
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 数据源连接器：一个学生的某个平台授权 = 一行
CREATE TABLE connectors (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id       TEXT        NOT NULL,                          -- 租户：学生
  identifier       TEXT        NOT NULL,                          -- 'taobao' | 'jd'
  name             TEXT        NOT NULL,
  platform         TEXT        NOT NULL,
  -- 传输方式：mcp-http / mcp-stdio 走 MCP 协议，native 走内置适配器
  transport        TEXT        NOT NULL CHECK (transport IN ('mcp-http', 'mcp-stdio', 'native')),
  mcp_server_url   TEXT,
  mcp_stdio_config JSONB,
  -- 加密后的凭证（AES-256-GCM），绝不存明文
  credentials      JSONB,
  is_enabled       BOOLEAN     NOT NULL DEFAULT true,
  metadata         JSONB       NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (student_id, identifier)                                 -- 同一学生同一平台只连一次
);

CREATE INDEX idx_connectors_student ON connectors (student_id);

-- 工具清单：连接器暴露给模型的能力 + 权限
CREATE TABLE connector_tools (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_id UUID        NOT NULL REFERENCES connectors (id) ON DELETE CASCADE,
  tool_name    TEXT        NOT NULL,
  description  TEXT,
  input_schema JSONB       NOT NULL,
  -- 权限：auto 直接调 / needs_approval 人工确认 / disabled 硬禁用
  permission   TEXT        NOT NULL CHECK (permission IN ('auto', 'needs_approval', 'disabled')),
  visible_to   TEXT[]      NOT NULL DEFAULT '{model}',
  UNIQUE (connector_id, tool_name)
);

-- OAuth 一次性 state（生产用 Redis，TTL 10 分钟；这里给等价表结构）
CREATE TABLE oauth_states (
  state      TEXT PRIMARY KEY,
  payload    JSONB       NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_oauth_states_expires ON oauth_states (expires_at);

-- 统一订单（每个平台映射后的结果），source_id 外键保证隔离
CREATE TABLE orders (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id        TEXT        NOT NULL,
  connector_id      UUID        NOT NULL REFERENCES connectors (id) ON DELETE CASCADE,
  platform_order_id TEXT        NOT NULL,
  shop_name         TEXT,
  paid_at           TIMESTAMPTZ NOT NULL,
  amount            NUMERIC(12, 2) NOT NULL,
  item_count        INT         NOT NULL DEFAULT 1,
  category          TEXT        NOT NULL DEFAULT '其他',
  channel           TEXT,
  status            TEXT,
  buyer_masked      TEXT,
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 幂等：同一连接器下平台订单号唯一
  UNIQUE (connector_id, platform_order_id)
);

CREATE INDEX idx_orders_student_paid_at ON orders (student_id, paid_at DESC);
CREATE INDEX idx_orders_connector_category ON orders (connector_id, category);
