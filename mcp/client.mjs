/**
 * MCP 端到端验证：工具发现、数据源清单、未配置凭证的明确拒绝、租户隔离。
 *
 * 与 HTTP 测试一致：没有真实平台 AppKey 时，「连不上」就是正确行为，
 * 断言的是错误信息是否明确、是否泄露别的学生的数据。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { issueStudentToken } from '../connector/crypto.mjs';

const BASE = process.env.MCP_BASE ?? 'http://127.0.0.1:4317/mcp';

async function connectAs(studentId) {
  const client = new Client({ name: `student-${studentId}`, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(BASE), {
    requestInit: { headers: { Authorization: `Bearer ${issueStudentToken(studentId)}` } },
  });
  await client.connect(transport);
  return client;
}

const parse = (result) => JSON.parse(result.content.find((c) => c.type === 'text').text);

const check = (name, ok) => {
  if (!ok) throw new Error(name);
  console.log(`  ✓ ${name}`);
};

const main = async () => {
  const alice = await connectAs('s20240101');

  const { tools } = await alice.listTools();
  console.log('[1] 工具清单', tools.map((t) => t.name).join(', '));
  check('5 个工具全部注册', tools.length === 5);

  const listed = parse(await alice.callTool({ arguments: {}, name: 'list_datasources' }));
  console.log('[2] 数据源', JSON.stringify(listed.items.map((i) => i.platform)));
  check('只有真实平台', listed.items.length === 2);
  check('无样例数据集', !listed.items.some((i) => i.platform === 'sample'));

  // 未填凭证：工具级失败，且信息可指导修复
  const connect = await alice.callTool({ arguments: { platform: 'taobao' }, name: 'connect_datasource' });
  console.log('[3] 未填凭证授权 →', connect.content[0].text);
  check('授权被明确拒绝', connect.isError === true);
  check('提示去填写凭证', connect.content[0].text.includes('尚未填写'));

  // 越权：不存在的 connectorId 不区分「不存在」和「不是你的」
  const ghost = await alice.callTool({
    arguments: { connectorId: '00000000-0000-0000-0000-000000000000' },
    name: 'analyze_orders',
  });
  check('不存在的连接器 → 工具失败', ghost.isError === true);

  const bob = await connectAs('s20240102');
  const bobListed = parse(await bob.callTool({ arguments: {}, name: 'list_datasources' }));
  check('学生B 看不到学生A 的数据源', bobListed.items.every((i) => !i.connected));

  console.log('\n✅ MCP 链路通过：工具发现 → 数据源清单 → 未配置明确拒绝 → 租户隔离');

  await alice.close();
  await bob.close();
};

main().catch((error) => {
  console.error('\n❌ 失败:', error.message);
  process.exit(1);
});
