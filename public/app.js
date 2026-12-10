/* ============================================================
   数据源面板 · 交互逻辑
   零依赖：原生 ESM + 手写 SVG 图表
   ============================================================ */

const $ = (selector) => document.querySelector(selector);

const PLATFORMS = {
  jd: { color: 'var(--jd)', short: '京' },
  taobao: { color: 'var(--taobao)', short: '淘' },
};

const FALLBACK_PLATFORM = { color: 'var(--brand)', short: '源' };

const state = {
  activeConnectorId: null,
  sources: [],
  studentId: localStorage.getItem('bi-data:studentId') ?? 's20240101',
  token: null,
};

/* ---------------- 基础工具 ---------------- */

const fmtMoney = (value) =>
  new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, minimumFractionDigits: 2 }).format(value);

let toastTimer;
function toast(message, tone = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.dataset.tone = tone;
  el.dataset.show = 'true';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.dataset.show = 'false';
  }, 2600);
}

function setLoading(button, loading, label) {
  if (!button) return;
  if (loading) {
    button.dataset.label = button.textContent;
    button.disabled = true;
    button.innerHTML = '<span class="spinner"></span> 处理中';
  } else {
    button.disabled = false;
    button.textContent = label ?? button.dataset.label ?? '完成';
  }
}

/* ---------------- API ---------------- */

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}), Authorization: `Bearer ${state.token}` },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `请求失败 (${res.status})`);
  return data;
}

/** 换取学生身份令牌（生产替换成真实登录） */
async function ensureSession(studentId) {
  const res = await fetch(`/api/dev/session?studentId=${encodeURIComponent(studentId)}`);
  if (!res.ok) throw new Error('无法获取学生身份，请确认服务已启动');
  const { token } = await res.json();
  state.token = token;
  state.studentId = studentId;
  localStorage.setItem('bi-data:studentId', studentId);
}

/* ---------------- 渲染：数据源卡片 ---------------- */

function renderSources() {
  const grid = $('#sourceGrid');
  grid.removeAttribute('aria-busy');
  grid.textContent = '';

  if (state.sources.length === 0) {
    grid.innerHTML = '<div class="empty">暂无可用数据源</div>';
    return;
  }

  for (const source of state.sources) {
    const platform = PLATFORMS[source.identifier] ?? FALLBACK_PLATFORM;
    const card = document.createElement('article');
    card.className = 'source-card';
    card.dataset.connected = String(source.connected);
    card.style.setProperty('--platform-color', platform.color);

    const statusState = source.connected ? 'connected' : source.configured ? 'idle' : 'unconfigured';
    const statusText = source.connected ? '已连接' : source.configured ? '待授权' : '未配置';

    card.innerHTML = `
      <div class="source-head">
        <div class="source-title">
          <span class="source-logo">${platform.short}</span>
          <div>
            <div class="source-name"></div>
            <div class="source-shop"></div>
          </div>
        </div>
        <span class="status" data-state="${statusState}">
          <span class="status-dot"></span>${statusText}
        </span>
      </div>
      <div class="capabilities"></div>
      <div class="source-actions"></div>
    `;

    card.querySelector('.source-name').textContent = source.label;
    card.querySelector('.source-shop').textContent =
      source.shopName ??
      (source.configured ? `AppKey ${source.appKeyMasked ?? '****'}` : '未填写 AppKey / AppSecret');

    const caps = card.querySelector('.capabilities');
    for (const capability of source.capabilities ?? []) {
      const tag = document.createElement('span');
      tag.className = 'capability';
      tag.textContent = capability;
      caps.append(tag);
    }

    const actions = card.querySelector('.source-actions');

    if (source.connected) {
      actions.append(
        buildButton('同步数据', 'btn btn-primary', (event) => syncSource(source, event.currentTarget)),
      );
      actions.append(
        buildButton('查看分析', 'btn btn-ghost', () =>
          loadSummary(source.connectorId, { scroll: true }),
        ),
      );
    } else if (source.configured) {
      actions.append(
        buildButton('授权连接', 'btn btn-primary', (event) =>
          connectSource(source, event.currentTarget),
        ),
      );
      actions.append(buildButton('修改凭证', 'btn btn-ghost', () => openCredentialDialog(source)));
    } else {
      // 没有凭证就引导去填，而不是给一个点了报错的按钮
      actions.append(buildButton('填写凭证', 'btn btn-primary', () => openCredentialDialog(source)));
    }

    grid.append(card);
  }
}

function buildButton(label, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

/* ---------------- 凭证弹窗 ---------------- */

let dialogPlatform = null;

/** 各平台「怎么拿 Access Token」的官方路径 */
const TOKEN_GUIDES = {
  jd: `
    <ol>
      <li>在应用配置里把「授权回调地址」临时设为 <code>https://www.baidu.com</code>（京东官方 FAQ 推荐的临时地址）。</li>
      <li>浏览器打开下面链接，把 <code>YOUR_APP_KEY</code> 换成你的 AppKey：
        <code class="guide-url">https://open-oauth.jd.com/oauth2/to_login?app_key=YOUR_APP_KEY&amp;response_type=code&amp;redirect_uri=https%3A%2F%2Fwww.baidu.com&amp;state=test&amp;scope=snsapi_base</code>
      </li>
      <li>登录后跳转到 baidu.com，地址栏里 <code>?code=</code> 后面那串就是授权码（<strong>只能用一次</strong>）。</li>
      <li>把授权码填到下面，点「换取 Token」。</li>
    </ol>
  `,
  taobao: `
    <ol>
      <li>打开淘宝开放平台的「用户授权工具」：
        <a href="https://open.taobao.com/apitools/sessionPage.htm" target="_blank" rel="noopener">open.taobao.com/apitools/sessionPage.htm</a>
      </li>
      <li>登录要取数的卖家账号。</li>
      <li>输入你的 AppKey，点「登录并授权」。</li>
      <li>页面上显示的 <code>session</code> 就是 Access Token，复制粘贴到上面的输入框。</li>
    </ol>
    <p class="guide-note">
      淘宝明确禁止用 <code>127.0.0.1</code> 作回调地址；开发测试阶段可以填内网 IP，例如
      <code>http://192.168.1.88:4317</code>。
    </p>
  `,
};

function openCredentialDialog(source) {
  dialogPlatform = source.identifier;
  $('#dialogTitle').textContent = `填写 ${source.label} 应用凭证`;
  $('#dialogDesc').textContent = `在${source.label}开放平台创建「自用型应用」，把 AppKey 与 AppSecret 填进来。保存时会先向平台发一次验真请求，失败不会保存。`;
  $('#redirectUri').textContent = `${location.origin}/api/oauth/${source.identifier}/callback`;
  $('#appKeyInput').value = '';
  $('#appSecretInput').value = '';
  $('#accessTokenInput').value = '';
  $('#authCodeInput').value = '';

  // 按平台填充「怎么拿 Token」的引导；京东需要额外走授权码换取
  $('#tokenGuideSteps').innerHTML = TOKEN_GUIDES[source.identifier] ?? '';
  $('#jdCodeBox').hidden = source.identifier !== 'jd';

  // 清空上一次的错误提示
  const error = $('#dialogError');
  error.hidden = true;
  error.textContent = '';
  $('#credentialDialog').showModal();
}

/** 京东：用授权码换 Token（服务端会固定用 baidu.com 作 redirect_uri） */
async function exchangeCode() {
  const button = $('#exchangeCodeBtn');
  const errorBox = $('#dialogError');
  errorBox.hidden = true;
  setLoading(button, true);

  try {
    // 换 token 前必须先有 AppKey / AppSecret
    await api(`/api/sources/${dialogPlatform}/credentials`, {
      method: 'POST',
      body: JSON.stringify({
        appKey: $('#appKeyInput').value.trim(),
        appSecret: $('#appSecretInput').value.trim(),
      }),
    }).catch((error) => {
      throw new Error(`请先填写有效的 AppKey / AppSecret：${error.message}`);
    });

    const result = await api(`/api/sources/${dialogPlatform}/exchange-code`, {
      method: 'POST',
      body: JSON.stringify({ code: $('#authCodeInput').value.trim() }),
    });

    $('#credentialDialog').close();
    toast(`Token 换取成功${result.expiresIn ? `，${Math.round(result.expiresIn / 3600)} 小时后过期` : ''}`);
    await loadSources();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  } finally {
    setLoading(button, false, '换取 Token');
  }
}

async function submitCredentials(event) {
  event.preventDefault();
  const button = $('#dialogSubmit');
  const errorBox = $('#dialogError');
  errorBox.hidden = true;

  setLoading(button, true);
  try {
    const result = await api(`/api/sources/${dialogPlatform}/credentials`, {
      method: 'POST',
      body: JSON.stringify({
        accessToken: $('#accessTokenInput').value.trim(),
        appKey: $('#appKeyInput').value.trim(),
        appSecret: $('#appSecretInput').value.trim(),
      }),
    });
    $('#credentialDialog').close();
    toast(result.mode === 'token' ? '凭证已验证，可直接同步数据' : '凭证已验证，请继续授权');
    await loadSources();
  } catch (error) {
    // dialog 在 top layer，全局 toast 会被遮住，错误必须显示在弹窗内部
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  } finally {
    setLoading(button, false, '保存并验证');
  }
}

/* ---------------- 动作 ---------------- */

async function connectSource(source, button) {
  setLoading(button, true);
  try {
    const result = await api(`/api/oauth/${source.identifier}/start`);

    if (result.alreadyConnected) {
      toast('该数据源已授权，可直接同步');
      await loadSources();
      return;
    }

    // 真实 OAuth：新窗口让平台登录，回调由服务端处理
    window.open(result.authorizeUrl, '_blank', 'noopener');
    toast('已打开平台授权页，完成登录后回到本页点「授权连接」继续');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setLoading(button, false, '授权连接');
  }
}

async function syncSource(source, button) {
  setLoading(button, true);
  try {
    const result = await api(`/api/sources/${source.connectorId}/sync`, { method: 'POST' });
    toast(result.added > 0 ? `新增 ${result.added} 笔订单` : '数据已是最新');
    await loadSummary(source.connectorId);
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setLoading(button, false, '同步数据');
  }
}

/** 导出 CSV：字段已对齐 BI 平台的零售案例结构（订单明细/商品类目/销售额列） */
async function exportSource() {
  if (!state.activeConnectorId) {
    toast('请先同步数据再导出', 'error');
    return;
  }

  const button = $('#exportBtn');
  setLoading(button, true);

  try {
    const res = await fetch(`/api/sources/${state.activeConnectorId}/export`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });

    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error(data?.error ?? `导出失败 (${res.status})`);
    }

    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') ?? '';
    const fileName = /filename="(.+?)"/.exec(disposition)?.[1] ?? 'bi-data.csv';

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(url);

    toast('已导出；成本额 / 毛利额 / 库存量 / 运单号 四列需要你自己补');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    setLoading(button, false, '导出 CSV');
  }
}

/* ---------------- 分析面板 ---------------- */

async function loadSummary(connectorId, options = {}) {
  if (!connectorId) return;
  try {
    const summary = await api(`/api/sources/${connectorId}/summary`);
    state.activeConnectorId = connectorId;
    renderAnalysis(summary, options);
  } catch (error) {
    toast(error.message, 'error');
  }
}

function renderAnalysis(summary, { scroll = false } = {}) {
  const panel = $('#analysis');
  panel.hidden = false;

  $('#analysisMeta').textContent = summary.orderCount
    ? `${summary.shopName} · 共 ${summary.orderCount} 笔订单 · 同步于 ${new Date(
        summary.syncedAt,
      ).toLocaleString('zh-CN', { hour12: false })}`
    : `${summary.shopName} · 暂无数据，点击「同步数据」拉取`;

  /* KPI */
  const kpiRow = $('#kpiRow');
  kpiRow.textContent = '';
  const kpis = [
    { foot: '实付总额', label: '总 GMV', unit: '元', value: fmtMoney(summary.totalGmv) },
    { foot: '已支付订单', label: '订单数', unit: '笔', value: String(summary.orderCount) },
    { foot: 'GMV ÷ 订单数', label: '客单价', unit: '元', value: fmtMoney(summary.unitPrice) },
    {
      foot: 'Top 类目',
      label: '主力类目',
      unit: '',
      value: summary.byCategory[0]?.name ?? '—',
    },
  ];

  for (const kpi of kpis) {
    const card = document.createElement('div');
    card.className = 'kpi';
    card.innerHTML = `
      <div class="kpi-label"></div>
      <div class="kpi-value"><span></span><small></small></div>
      <div class="kpi-foot"></div>
    `;
    card.querySelector('.kpi-label').textContent = kpi.label;
    card.querySelector('.kpi-value span').textContent = kpi.value;
    card.querySelector('.kpi-value small').textContent = kpi.unit;
    card.querySelector('.kpi-foot').textContent = kpi.foot;
    kpiRow.append(card);
  }

  renderCategoryChart(summary.byCategory, summary.totalGmv);
  renderTrendChart(summary.byDate);

  // 只有用户主动点「查看分析」时才滚动，首次加载不打断视线
  if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderCategoryChart(byCategory, totalGmv) {
  const host = $('#categoryChart');
  host.textContent = '';

  if (!byCategory.length) {
    host.innerHTML = '<div class="empty">暂无类目数据</div>';
    return;
  }

  const max = Math.max(...byCategory.map((c) => c.amount));

  for (const item of byCategory) {
    const row = document.createElement('div');
    row.className = 'category-row';
    row.innerHTML = `
      <span class="category-name">
        <span data-role="name"></span>
        <span class="category-pct" data-role="pct"></span>
      </span>
      <div class="category-track"><div class="category-bar"></div></div>
      <span class="category-amount" data-role="amount"></span>
    `;

    row.querySelector('[data-role="name"]').textContent = item.name;
    row.querySelector('[data-role="pct"]').textContent = totalGmv
      ? `${((item.amount / totalGmv) * 100).toFixed(1)}%`
      : '—';
    row.querySelector('[data-role="amount"]').textContent = `¥${fmtMoney(item.amount)}`;
    row.title = `${item.name} · ¥${fmtMoney(item.amount)} · 占比 ${((item.amount / totalGmv) * 100).toFixed(1)}%`;

    host.append(row);

    // 下一帧再设宽度，保证过渡动画触发
    requestAnimationFrame(() => {
      row.querySelector('.category-bar').style.width = `${(item.amount / max) * 100}%`;
    });
  }
}

/* ---------------- 折线图 ---------------- */

function renderTrendChart(byDate) {
  const host = $('#trendChart');
  const tooltip = $('#trendTooltip');
  host.querySelector('svg')?.remove();

  if (!byDate.length) {
    tooltip.hidden = true;
    return;
  }

  const width = host.clientWidth || 480;
  const height = 196;
  const pad = { bottom: 22, left: 46, right: 8, top: 14 };
  const innerW = Math.max(width - pad.left - pad.right, 10);
  const innerH = height - pad.top - pad.bottom;

  const max = Math.max(...byDate.map((d) => d.amount)) * 1.15 || 1;
  const count = byDate.length;

  const xAt = (index) => pad.left + (count === 1 ? innerW / 2 : (index * innerW) / (count - 1));
  const yAt = (value) => pad.top + innerH - (value / max) * innerH;

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `日 GMV 趋势，共 ${count} 天`);

  /* 渐变 */
  const defs = document.createElementNS(svgNS, 'defs');
  defs.innerHTML = `
    <linearGradient id="trendGradient" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--brand)" stop-opacity="0.22" />
      <stop offset="100%" stop-color="var(--brand)" stop-opacity="0" />
    </linearGradient>
  `;
  svg.append(defs);

  /* 网格 + Y 轴刻度 */
  const grid = document.createElementNS(svgNS, 'g');
  grid.setAttribute('class', 'trend-grid');
  for (let i = 0; i <= 3; i++) {
    const value = (max / 1.15) * (i / 3);
    const y = yAt(value);

    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', String(pad.left));
    line.setAttribute('x2', String(width - pad.right));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    grid.append(line);

    const label = document.createElementNS(svgNS, 'text');
    label.setAttribute('class', 'trend-axis-label');
    label.setAttribute('x', String(pad.left - 8));
    label.setAttribute('y', String(y + 3.5));
    label.setAttribute('text-anchor', 'end');
    label.textContent = value >= 10000 ? `${(value / 10000).toFixed(1)}万` : String(Math.round(value));
    grid.append(label);
  }
  svg.append(grid);

  /* 面积 + 折线 */
  const points = byDate.map((d, i) => [xAt(i), yAt(d.amount)]);
  const linePath = points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
  const areaPath = `${linePath} L${points.at(-1)[0].toFixed(2)},${(pad.top + innerH).toFixed(2)} L${points[0][0].toFixed(2)},${(pad.top + innerH).toFixed(2)} Z`;

  const area = document.createElementNS(svgNS, 'path');
  area.setAttribute('class', 'trend-area');
  area.setAttribute('d', areaPath);
  svg.append(area);

  const line = document.createElementNS(svgNS, 'path');
  line.setAttribute('class', 'trend-line');
  line.setAttribute('d', linePath);
  svg.append(line);

  /* X 轴：只标首/中/尾，避免拥挤 */
  const tickIndexes = count <= 3 ? [...Array(count).keys()] : [0, Math.floor((count - 1) / 2), count - 1];
  for (const index of tickIndexes) {
    const text = document.createElementNS(svgNS, 'text');
    text.setAttribute('class', 'trend-axis-label');
    text.setAttribute('x', String(xAt(index)));
    text.setAttribute('y', String(height - 4));
    text.setAttribute('text-anchor', index === 0 ? 'start' : index === count - 1 ? 'end' : 'middle');
    text.textContent = byDate[index].date.slice(5);
    svg.append(text);
  }

  /* 悬停层 */
  const hoverLine = document.createElementNS(svgNS, 'line');
  hoverLine.setAttribute('class', 'trend-hover-line');
  hoverLine.setAttribute('y1', String(pad.top));
  hoverLine.setAttribute('y2', String(pad.top + innerH));
  hoverLine.style.opacity = '0';
  svg.append(hoverLine);

  const hoverDot = document.createElementNS(svgNS, 'circle');
  hoverDot.setAttribute('class', 'trend-dot');
  hoverDot.setAttribute('r', '4');
  hoverDot.style.opacity = '0';
  svg.append(hoverDot);

  const hide = () => {
    hoverLine.style.opacity = '0';
    hoverDot.style.opacity = '0';
    tooltip.hidden = true;
  };

  svg.addEventListener('mousemove', (event) => {
    const rect = svg.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / rect.width;
    const index = Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
    const [x, y] = points[index];

    hoverLine.setAttribute('x1', String(x));
    hoverLine.setAttribute('x2', String(x));
    hoverLine.style.opacity = '1';

    hoverDot.setAttribute('cx', String(x));
    hoverDot.setAttribute('cy', String(y));
    hoverDot.style.opacity = '1';

    tooltip.hidden = false;
    tooltip.style.left = `${(x / width) * rect.width}px`;
    tooltip.style.top = `${(y / height) * rect.height}px`;
    tooltip.textContent = `${byDate[index].date} · ¥${fmtMoney(byDate[index].amount)}`;
  });

  svg.addEventListener('mouseleave', hide);

  host.append(svg);
}

/* ---------------- 加载 ---------------- */

async function loadSources() {
  const { items } = await api('/api/datasources');
  state.sources = items;
  $('#tenantBadge').textContent = `学号 ${state.studentId}`;
  renderSources();

  // 自动展开第一个已连接的数据源，省一次点击
  const connected = items.find((item) => item.connected);
  if (connected) await loadSummary(connected.connectorId);
  else $('#analysis').hidden = true;
}

async function boot() {
  /* 主题 */
  const savedTheme = localStorage.getItem('bi-data:theme') ?? 'light';
  document.documentElement.dataset.theme = savedTheme;

  $('#themeToggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('bi-data:theme', next);
    // 图表颜色依赖 CSS 变量，重绘一次
    if (state.activeConnectorId) loadSummary(state.activeConnectorId);
  });

  /* 学生切换 */
  const select = $('#studentSelect');
  select.value = state.studentId;
  select.addEventListener('change', async (event) => {
    state.activeConnectorId = null;
    $('#analysis').hidden = true;
    $('#sourceGrid').setAttribute('aria-busy', 'true');
    $('#sourceGrid').innerHTML = '<div class="skeleton-card"></div><div class="skeleton-card"></div>';
    try {
      await ensureSession(event.target.value);
      await loadSources();
      toast(`已切换到 ${event.target.value}`);
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#refreshBtn').addEventListener('click', () => {
    if (state.activeConnectorId) loadSummary(state.activeConnectorId);
  });

  $('#exportBtn').addEventListener('click', exportSource);

  /* 凭证弹窗 */
  $('#credentialForm').addEventListener('submit', submitCredentials);
  $('#dialogClose').addEventListener('click', () => $('#credentialDialog').close());
  $('#dialogCancel').addEventListener('click', () => $('#credentialDialog').close());
  $('#exchangeCodeBtn').addEventListener('click', exchangeCode);
  $('#copyRedirect').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#redirectUri').textContent);
      toast('回调地址已复制');
    } catch {
      toast('复制失败，请手动选中复制', 'error');
    }
  });

  /* 窗口尺寸变化：重绘折线图 */
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.activeConnectorId) loadSummary(state.activeConnectorId);
    }, 180);
  });

  try {
    await ensureSession(state.studentId);
    await loadSources();
  } catch (error) {
    toast(error.message, 'error');
    $('#sourceGrid').innerHTML = `<div class="empty">${error.message}</div>`;
  }
}

boot();
