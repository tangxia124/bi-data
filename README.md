# bi-data · 电商数据源授权同步

给「学生端工作台」用的数据接入层。前端只认一套统一 schema，平台差异全部收敛在适配器里。

零依赖运行时（Node 20+），MCP 部分依赖 `@modelcontextprotocol/sdk`。

> **核心约束：只接真实数据源，没有样例数据兜底。**
> 平台 AppKey / AppSecret 也不在服务端统一配置——**由每个学生自己填**。
> 没填凭证时授权接口返回 400 并说明缺什么，前端把入口引导到「填写凭证」弹窗。
> 宁可明确失败，也不让学生看到假 GMV。

## 为什么由学生自己填

| 场景 | 学生自己填 AppKey/Secret 后能否打通 | 原因 |
|---|---|---|
| 签名类接口（联盟商品、类目、价格、佣金） | ✅ 能 | 只需 AppKey 签名，无 OAuth 跳转 |
| OAuth 授权类接口（订单、店铺数据） | ⚠️ 能，但学生要把回调地址填进自己的应用配置 | 回调地址必须 HTTPS 且已备案 |
| 学生完全零配置 | ❌ 不能 | 没有凭证无法签名，平台直接拒绝 |

所以产品形态是：**凭证归属学生个人**，服务端只做加密存储与回调中转。
弹窗里会把「授权回调地址」显式展示并提供复制按钮，学生照着填到平台后台即可。


## 为什么需要这一层

静态前端（`ok.kimi.link` 那类）**不可能**直接做官方 API 授权：

- `AppSecret` 参与淘宝 TOP / 京东 JOS 的签名，放浏览器等于公开；
- `code` → `access_token` 必须服务端 POST；
- 平台强制要求回调地址 HTTPS + 域名已备案。

所以架构是 **静态 SPA ←HTTPS+CORS→ BFF ←→ 开放平台**。

## 目录

```
bi-data/
├── server.mjs          # HTTP BFF：路由、OAuth、静态资源、/mcp 挂载
├── test.mjs            # 接口行为 + 字段映射 + 聚合 + 幂等
├── public/             # 数据源面板（原生 ESM，零构建）
│   ├── index.html
│   ├── style.css       # 设计 token，浅色优先，支持深色
│   └── app.js          # 卡片、KPI、类目横条、SVG 折线
├── connector/
│   ├── crypto.mjs      # AES-256-GCM 凭证加解密 + 学生身份令牌
│   ├── oauth.mjs       # 授权编排：state 一次性 + 回调换 token
│   ├── store.mjs       # ConnectorStore（接口与 schema.sql 一一对应）
│   └── schema.sql      # connectors / connector_tools / oauth_states / orders
├── mcp/
│   ├── tools.mjs       # 工具定义（与传输解耦）
│   ├── server.mjs      # McpServer + StreamableHTTP + 会话归属校验
│   └── client.mjs      # MCP 端到端验证
├── src/
│   ├── sign.mjs        # 淘宝 TOP / 京东 JOS 签名
│   ├── unify.mjs       # 统一 schema、类目归一化、聚合
│   └── adapters.mjs    # taobao / jd 适配器（只放真实实现）
└── scripts/gen-env.mjs # 生成 .env（UTF-8 无 BOM）
```

## 快速开始

```bash
# 1. 生成 .env（自动填 TOKEN_ENC_KEY / SESSION_SECRET）
node scripts/gen-env.mjs

# 2. 启动
npm start

# 3. 打开面板
#    http://127.0.0.1:4317/

# 4. 在面板里点「填写凭证」，填自己的 AppKey / AppSecret
```

验证：

```bash
npm test        # 接口行为 + 映射 + 聚合 + 幂等 + 导出
npm run mcp     # MCP 工具链路
npm run verify  # 连通性诊断（需要服务已启动）
```

`npm run verify` 逐环节检查，哪一步断了就停在哪一步：

```
京东
  ✓ 凭证已保存           AppKey 1234****cdef
  ✓ AppKey / AppSecret 有效  平台时间 2026-12-10 15:30:00
  ✓ access_token 有效    卖家 某某旗舰店
  ✗ 订单接口可调用        京东接口报错: xxx
```

```bash
npm run verify -- --platform=jd --student=s20240102   # 只查京东 / 指定学生
```

未填凭证时的预期输出：

```
[HTTP] 接口行为
  ✓ 无令牌访问 → 401
  ✓ 数据源只有真实平台，共 2 个
  ✓ 不再包含样例数据集
  ✓ 未填凭证时 configured=false
  ✓ 未填凭证授权 → 400
  ✓ 提示去填写凭证
  ✓ 空凭证 → 400
  ✓ AppKey 与 AppSecret 相同 → 400
  ✓ 校验失败不落库
  ✓ 不存在的数据源 → 404

[Unit] 凭证脱敏与校验
  ✓ 脱敏：长 key 保留首尾 4 位
  ✓ 空 AppKey 被拒绝
  ✓ 合法凭证自动去空格
  ...

[Unit] 字段映射与聚合（不依赖外部接口）
  ✓ 淘宝映射：类目归一化
  ✓ 聚合：GMV 正确
  ...

✅ 全部通过：鉴权 → 未填凭证拒绝 → 凭证校验 → 租户隔离 → 字段映射 → 聚合 → 幂等
```

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/dev/session?studentId=` | 本地演示换取学生令牌（`ENABLE_DEV_SESSION=false` 关闭） |
| GET | `/api/datasources` | 数据源清单 + `configured` / `appKeyMasked` / `connected` |
| GET | `/api/sources/:platform/credentials` | 查看凭证状态（**只返回脱敏 AppKey，绝不回显 Secret**） |
| POST | `/api/sources/:platform/credentials` | 保存凭证：格式校验 → 平台验真 → 加密落库（`accessToken` 选填，填了走 token 模式） |
| DELETE | `/api/sources/:platform/credentials` | 删除凭证（连同 access_token） |
| POST | `/api/sources/:platform/exchange-code` | 京东：用授权码换 Token（服务端固定用 `baidu.com` 作 redirect_uri） |
| POST | `/api/sources/:platform/diagnose` | 连通性诊断：逐环节验证凭证 / token / 订单接口 |
| GET | `/api/oauth/:platform/start` | 生成授权 URL + 一次性 `state`；未填凭证 → 400 |
| GET | `/api/oauth/:platform/callback` | 平台回调，`code` → `token`，AES-256-GCM 加密落库 |
| POST | `/api/sources/:id/sync` | 增量拉单 + 幂等入库 |
| GET | `/api/sources/:id/summary` | 聚合结果（GMV / 客单价 / 类目 / 日趋势） |
| GET | `/api/sources/:id/export` | 导出 CSV 宽表（字段对齐 BI 平台的零售案例结构） |
| POST/GET | `/mcp` | MCP Streamable HTTP 端点 |

`platform` ∈ `taobao` \| `jd`。所有业务接口都需要 `Authorization: Bearer <studentToken>`。

## 统一 schema

```js
{
  source, platformOrderId, shopName, paidAt,
  amount, itemCount, category, channel, status, buyerMasked
}
```

`category` 归一化到「服饰 / 3C数码 / 食品生鲜 / 家居日用 / 美妆个护 / 其他」，
平台原始类目（`女装/连衣裙`、`手机通讯/智能手机`）不会漏到前端。

## 学生如何拿到自己的凭证

1. 打开淘宝开放平台 / 京东开放平台，注册开发者并完成实名认证；
2. 创建「自用型应用」，拿到 `AppKey` 与 `AppSecret`；
3. 在应用的「授权回调地址」里填面板弹窗给出的地址：
   `https://your-domain.com/api/oauth/{platform}/callback`（**必须 HTTPS 且域名已备案**）；
4. 申请接口权限：淘宝 `taobao.trades.sold.get`、京东 `jingdong.pop.order.search`；
5. 回到面板点「填写凭证」，粘贴 `AppKey` / `AppSecret`，保存时服务端会先向平台验真。

> 淘宝个人开发者账号已不支持 `taobao.trade.fullinfo.get`（订单详情），需企业资质 + 业务场景说明。
> 京东联盟（`jd.union.open.goods.query`）实名即可用，但只给商品/价格/佣金，**没有订单**。
> 也就是说：**能拿到多少数据，取决于学生自己应用的权限等级**，服务端不做任何放大。

### 如果配不了回调地址（token 模式）

面板里的 **Access Token 是选填**。填了就直接可用，跳过 OAuth 跳转。
弹窗里有「配不了回调地址？点这里看怎么拿 Token」的折叠引导，按平台给出官方路径：

**淘宝**（最简单，官方工具直接给 session）：

1. 打开 [用户授权工具](https://open.taobao.com/apitools/sessionPage.htm)；
2. 登录要取数的卖家账号；
3. 输入你的 AppKey，点「登录并授权」；
4. 页面显示的 `session` 就是 Access Token，粘贴到面板。

**京东**（走授权码，服务端帮你换 token）：

1. 应用配置里把「授权回调地址」临时设为 `https://www.baidu.com`（京东官方 FAQ 推荐的临时地址）；
2. 浏览器打开（替换 `YOUR_APP_KEY`）：
   ```
   https://open-oauth.jd.com/oauth2/to_login?app_key=YOUR_APP_KEY&response_type=code&redirect_uri=https%3A%2F%2Fwww.baidu.com&state=test&scope=snsapi_base
   ```
3. 登录后跳转到 baidu.com，地址栏 `?code=` 后面就是授权码（只能用一次）；
4. 回面板粘贴授权码，点「换取 Token」，服务端用你的 AppKey/Secret 换好并加密保存。

> **回调地址的硬限制**：淘宝明确禁止 `127.0.0.1` 作回调（[文档](https://open.taobao.com/doc.htm?docId=118395&docType=1)），
> 开发测试阶段可以用内网 IP（如 `http://192.168.1.88:4317`）；京东要求 HTTPS + ICP 备案。
> 两者都配不了时，上面的 token 模式是唯一可行路径。

> **为什么还要 AppSecret？** 淘宝/京东每次请求都要用它现算 `sign`，
> `access_token` 只回答「谁授权的」，替代不了签名。三者缺一不可——
> 这是平台机制决定的，不是实现选择。

## 安全红线

- `AppSecret`、`AccessToken`、`access_token` 永不出服务端，接口只返回脱敏 AppKey（`1234****cdef`）；
- 凭证落库前 AES-256-GCM 加密，密钥来自 `TOKEN_ENC_KEY`；
- 保存时立即向平台验真，失败不落库，避免「填错了还以为连上了」；
- `state` 一次性校验后立即删除（防 CSRF / 重放）；
- 买家手机号、地址、真实昵称**不落库**，只存 `buyerMasked`；
- 同步做幂等（`platformOrderId` 去重），支持重复触发。

## 导出到 BI 平台

`GET /api/sources/:id/export` 输出一份 CSV 宽表，列名对齐「跨赢商务数据分析」平台的
零售案例数据集（订单明细 / 物流运单 / 商品类目 / 销售额 / 毛利额 / 库存量）。

```
订单编号,子订单号,下单时间,商品名称,商品类目,销售渠道,数量,单价,销售额,成本额,毛利额,收货省份,收货城市,物流运单号,库存量,订单状态,店铺
3900000000001,9001,2026-12-01 10:20:00,"碎花连衣裙, 夏季款",服饰,淘宝App,2,178,356,,,浙江省,,,,已完成,淘宝店铺
```

**导出是行级（一个商品一行），不是订单级。** 一个订单买了两件不同商品会拆成两行，
否则 BI 的商品维度和品类聚合都会失真。子订单金额缺失时按数量分摊订单总额，
保证明细之和等于订单金额。

细节：

- 开头带 UTF-8 BOM，Excel 双击打开中文不乱码；
- 换行 CRLF，兼容 Excel 与国内 BI 的导入解析；
- 含逗号 / 引号的字段自动加引号包裹；
- 时间是 **Asia/Shanghai**，不是 UTC（内部存 UTC，导出时转换）；
- 金额两位小数，单价 = 销售额 ÷ 数量（按行单独算）。

### 五列是空的，且必须空着

| 列 | 为什么空 | 怎么补 |
|---|---|---|
| 成本额 / 毛利额 | 平台只返回售价，不返回进货成本 | 学生自己录成本价，毛利 = 销售额 − 成本额 |
| 库存量 | 需要 `items.onsale.get` / `ware` 商品接口 | 接第二梯队接口，或从进销存系统导 |
| 物流运单号 | 需要单独接物流接口 | 接 `taobao.logistics.*` / `jingdong.etms.*` |
| 收货城市 | 只采集到省，市以下不落库 | 隐私字段，不建议补 |

留空不是没做完，是**平台数据本来就没有这块**。让学生自己撞上这个缺口，
比给一张全字段的假表更有教学价值。

**商品类目只有 6 个大桶**（服饰 / 3C数码 / 食品生鲜 / 家居日用 / 美妆个护 / 其他），
因为订单接口只返回商品标题，不返回类目路径。需要更细的品类维度时，
用「商品名称」列做分组，或另接 `taobao.itemcats.get` 用类目 ID 换名称。

## 数据源面板

`public/` 下的零构建前端：

- **数据源卡片**：平台色顶条、连接状态、能力标签；三态按钮（填写凭证 / 授权连接+修改凭证 / 同步数据+查看分析）；
- **填写凭证弹窗**：原生 `<dialog>`，含回调地址复制、AppKey/AppSecret 输入、弹窗内错误提示（dialog 在 top layer，全局 toast 会被遮住）；
- **KPI**：总 GMV / 订单数 / 客单价 / 主力类目；
- **类目分布**：横向条形 + 占比，悬停高亮；
- **日 GMV 趋势**：手写 SVG 折线 + 面积渐变，悬停显示当日金额；
- **深浅色**：`data-theme` 切换，默认浅色，选择存 `localStorage`；
- **租户隔离**：顶部切学号，三个学生的凭证、数据源与图表互不可见。

---

# MCP 形态（参考 lobework 的连接器实现）

本项目同时是一个 **MCP Server**，把数据源能力暴露成模型可调用的工具。
设计对齐 lobework 的 `connectors` / `connector_tools` 模型。

## 为什么值得走 MCP

| 维度 | 纯 HTTP BFF | + MCP |
|---|---|---|
| 学生操作 | 点按钮 | 自然语言（"拉上个月京东女装订单按类目透视"） |
| 能力扩展 | 改前端 | 加一个 tool 定义 |
| 权限控制 | 自己发明 | 标准 `annotations`（readOnlyHint / destructiveHint） |
| 多端复用 | 各端各写 | Claude / Cursor / 自研 Agent 同一套工具 |

## 工具清单

| 工具 | permission | 说明 |
|---|---|---|
| `list_datasources` | auto | 列出平台与连接状态 |
| `connect_datasource` | needs_approval | 发起 OAuth，返回 authorizeUrl；未配置凭证 → 工具失败 |
| `sync_orders` | needs_approval | 增量拉单，幂等，消耗平台配额 |
| `analyze_orders` | auto | GMV / 客单价 / 类目 / 日期聚合 |
| `query_orders` | auto | 明细筛选 |

权限 → `annotations` 的映射沿用 lobework 的规则：`auto` 是只读，`needs_approval` 是 `destructiveHint + openWorldHint`。

## 接入 AI 客户端

```json
{
  "mcpServers": {
    "bi-data": {
      "type": "http",
      "url": "https://your-domain.com/mcp",
      "headers": { "Authorization": "Bearer <issueStudentToken(studentId)>" }
    }
  }
}
```

## 租户隔离怎么保证

三道闸，缺一不可：

1. **会话归属**：`sessionOwners` 记录 `sessionId → studentId`，别人的 `mcp-session-id` 直接 401；
2. **数据归属**：`store.findOwned(connectorId, studentId)`，不是自己的返回 `null` → 工具报「数据源不存在」；
3. **错误不泄露**：不存在和没权限返回同一句提示，不暴露 id 是否存在。

## 与 lobework 的差异（有意为之）

lobework 的 connector 连的是**第三方 MCP Server**，所以走标准 MCP OAuth（PRM 发现 + DCR + PKCE）。
淘宝/京东不是 MCP Server，只提供经典 OAuth2 授权码模式，因此保留平台原生流程，
但 state 一次性 + TTL + 服务端暂存 + 凭证加密的纪律完全一致。

## 下一步

- [ ] `ConnectorStore` 从内存换成 PostgreSQL（`connector/schema.sql` 已就绪）
- [ ] 同步任务改成定时调度（`start_modified` 游标 + 失败重试）
- [ ] token 过期自动刷新（`refresh_token`）
- [ ] 部署到阿里云函数计算 / ECS + CORS 白名单
