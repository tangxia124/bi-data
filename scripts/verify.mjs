/**
 * 连通性自检 CLI
 *
 *   npm run verify                     # 检查全部平台
 *   npm run verify -- --platform=jd    # 只查京东
 *   npm run verify -- --student=s20240102
 *
 * 依赖服务已启动（npm start），脚本通过 HTTP 调诊断接口，
 * 这样读到的是服务端内存里真实的凭证状态，而不是脚本自己猜的。
 */
const BASE = process.env.BASE ?? `http://127.0.0.1:${process.env.PORT ?? 4317}`;

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const platform = arg('platform');
const studentId = arg('student', 's20240101');

const MARK = { false: '✗', true: '✓' };

const getToken = async () => {
  let res;
  try {
    res = await fetch(`${BASE}/api/dev/session?studentId=${encodeURIComponent(studentId)}`);
  } catch {
    console.error(`无法连接 ${BASE}\n请先启动服务：npm start`);
    process.exitCode = 1;
    return null;
  }
  if (!res.ok) {
    console.error('换取学生令牌失败，请确认 ENABLE_DEV_SESSION 未被关闭');
    process.exitCode = 1;
    return null;
  }
  const { token } = await res.json();
  return token;
};

const main = async () => {
  const token = await getToken();
  if (!token) return;

  const { items } = await fetch(`${BASE}/api/datasources`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());

  const targets = platform ? items.filter((i) => i.identifier === platform) : items;
  if (targets.length === 0) {
    console.error(`未知数据源：${platform}`);
    process.exitCode = 1;
    return;
  }

  let allOk = true;

  for (const item of targets) {
    console.log(`\n${item.label}`);

    if (!item.configured) {
      console.log('  ✗ 尚未填写 AppKey / AppSecret，跳过');
      allOk = false;
      continue;
    }

    const result = await fetch(`${BASE}/api/sources/${item.identifier}/diagnose`, {
      headers: { Authorization: `Bearer ${token}` },
      method: 'POST',
    }).then((r) => r.json());

    for (const step of result.steps) {
      const detail = step.detail ? `  ${step.detail}` : '';
      console.log(`  ${MARK[step.ok]} ${step.name.padEnd(20, ' ')}${detail}`);
    }

    if (!result.ok) allOk = false;
  }

  console.log(allOk ? '\n全部通过' : '\n存在未通过项，按上面第一条 ✗ 定位');
  process.exitCode = allOk ? 0 : 1;
};

main();
