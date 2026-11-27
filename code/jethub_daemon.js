// 常驻守护：保持 CDP session 不关 → Page.setBypassCSP 一直有效 → 面板可自由访问 127.0.0.1:8327
// 同时负责：注入面板、侧栏图标被 React 冲掉时重插、断线重连
// 用法: node jethub_daemon.js [--port 9333] [--wait 60] [--noreload]
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const args = process.argv.slice(2);
function argOf(n, d) { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; }
const PORT = parseInt(argOf('--port', '9333'), 10);
const WAIT = parseInt(argOf('--wait', '60'), 10);
const NO_RELOAD = args.includes('--noreload');
const PANEL = path.join(__dirname, 'jethub_panel.js');
const LOG = path.join(__dirname, '_jethub_daemon.log');
const BEAT = path.join(__dirname, '_daemon.beat');
function beat() { try { fs.writeFileSync(BEAT, String(Date.now())); } catch (e) {} }

// 单实例：多个 daemon 同时注入会互相抢 DOM（日志里三行 inject 打架就是这么来的）
const LOCK = path.join(__dirname, '_daemon.pid');
try {
  if (fs.existsSync(LOCK)) {
    const old = parseInt(fs.readFileSync(LOCK, 'utf8').trim(), 10);
    if (old && old !== process.pid) {
      try {
        process.kill(old, 0);
        console.log('another daemon pid=' + old + ' alive, exit');
        process.exit(0);
      } catch (e) {}
    }
  }
} catch (e) {}
try { fs.writeFileSync(LOCK, String(process.pid)); } catch (e) {}
process.on('exit', () => {
  try { if (fs.readFileSync(LOCK, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCK); } catch (e) {}
});

function log(o) {
  const line = new Date().toISOString() + ' ' + (typeof o === 'string' ? o : JSON.stringify(o));
  try { fs.appendFileSync(LOG, line + '\n'); } catch (e) {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ★ CDP 的监听地址不一定是 127.0.0.1。
// 2026-11-14 15:01 冷启动实测：chatgpt-desktop.exe --remote-debugging-port=9333
// 起来之后 Get-NetTCPConnection 显示监听在 ::1（IPv6 回环），于是这里只连
// 127.0.0.1 直接 ECONNREFUSED，守护进程一直打 "no page target"，
// 面板在冷启动后根本不出现（但热重载时因为有旧连接所以看不出来）。
// 所以两个回环都要试，谁通用谁。
const HOSTS = ['127.0.0.1', '::1'];
let cdposHost = HOSTS[0];

function getJSONOne(host, p) {
  return new Promise((r, j) => {
    const q = http.get({ host: host, port: PORT, path: p, timeout: 4000 }, (s) => {
      let d = '';
      s.on('data', (c) => (d += c));
      s.on('end', () => { try { r(JSON.parse(d)); } catch (e) { j(e); } });
    });
    q.on('error', j);
    q.on('timeout', () => q.destroy(new Error('timeout')));
  });
}

async function getJSON(p) {
  let lastErr = null;
  for (const h of HOSTS) {
    try {
      const v = await getJSONOne(h, p);
      cdposHost = h;
      return v;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no host');
}


// ★ 2026-11-27 实测事故：别的程序（闲鱼抓取的 Chrome，--remote-debugging-port=9333）
// 占了 127.0.0.1:9333，而 Codex 绑在 ::1:9333 —— 两个回环可以同时被不同进程占用。
// 旧逻辑「谁先 HTTP 200 就用谁」会锁死到 127.0.0.1（Chrome），然后在那儿永远找不到
// app:// 页面，只打 "no page target"，面板再也不注入，看着像 mepering 坏了。
// 正确做法：两个回环都查，只在「真的有 app:// 页面」的那个上面认 Codex。
async function findPage(sec) {
  const end = Date.now() + sec * 1000;
  while (Date.now() < end) {
    for (const h of HOSTS) {
      try {
        const l = await getJSONOne(h, '/json/list');
        const p = (l || []).find((t) => t.type === 'page' && /app:\/\//.test(t.url || ''));
        if (p && p.webSocketDebuggerUrl) { cdposHost = h; return p; }
      } catch (e) {}
    }
    await sleep(1000);
  }
  return null;
}

let ws = null;
let seq = 0;
const pend = new Map();

function send(method, params) {
  return new Promise((a, b) => {
    if (!ws) return b(new Error('no ws'));
    const id = ++seq;
    pend.set(id, { a, b });
    try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { b(e); }
  });
}

async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r && r.exceptionDetails) return 'ERR:' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || '');
  return r && r.result ? r.result.value : undefined;
}

async function connect() {
  const page = await findPage(WAIT);
  if (!page) { log('no page target'); return false; }
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('ws open timeout')), 8000);
    ws.addEventListener('open', () => { clearTimeout(t); res(); });
    ws.addEventListener('error', (e) => { clearTimeout(t); rej(new Error('ws error ' + String(e))); });
  });
  ws.addEventListener('message', (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id);
      pend.delete(m.id);
      if (m.error) p.b(new Error(JSON.stringify(m.error)));
      else p.a(m.result);
    }
  });
  ws.addEventListener('close', () => { log('ws closed'); ws = null; });
  await send('Page.enable');
  await send('Runtime.enable');
  // 关键：bypass 与 session 同生共死，所以这个连接必须一直开着
  await send('Page.setBypassCSP', { enabled: true });
  beat();
  log('connected, bypassCSP on');
  return true;
}

async function inject() {
  // 用户 m35557：Codex-optimized 已整体删除（弊大于利），这里不再注入任何性能插件。
  const src = fs.readFileSync(PANEL, 'utf8');
  // 不再探反代网关：这个插件的用量功能已经完全不依赖 8327（用户 m26822）
  const r = await ev(src);
  log('inject=' + r);
  return r;
}

async function ensure() {
  if (!ws) return;
  try {
    await ev('1');
  } catch (e) {
    log('keepalive fail: ' + e.message);
    return;
  }
  const has = await ev("!!document.getElementById('jethub-nav-entry')");
  if (!has) {
    log('entry missing, reinject');
    await inject();
    return;
  }
  const mounted = await ev("!!(window.__jethub && window.__jethub.mounted)");
  if (!mounted) { log('not mounted, reinject'); await inject(); }
}

// ---------- 用量数据直连服务（不经过反代网关 8327） ----------
// 面板在 Electron 渲染进程里没有 require / fs，file:// 也被挡，读不了账本；
// 所以由本守护（node 侧有 fs）把 token-ledger.json 汇总成一个只读小接口，
// 面板只在「打开用量」那一刻来取一次。用户 m26822：这个功能不许依赖反代插件。
const DATA_PORT = parseInt(argOf('--data-port', '8412'), 10);
const LEDGER = process.env.DSH_LEDGER
  || path.join(os.homedir(), '.dsh', 'jet-hub', 'token-ledger.json');
// 与网关 build_daily() 完全同口径（总账 token-ledger.js 的 finalizeAverages）：
//   total = inputTokens + cacheWriteTokens + cacheReadTokens + outputTokens
//   reasoning 是 output 的子集，只能单列，不能再加到 total 上
const LEDGER_FIELDS = ['requests', 'errors', 'inputTokens', 'cacheReadTokens',
  'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'ttftSumMs', 'ttftCount', 'tpsCount'];

function buildDaily() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  } catch (e) {
    return { ok: false, error: '读不到账本：' + String(e && e.message), days: [], path: LEDGER };
  }
  const days = raw && raw.days;
  if (!days || typeof days !== 'object') {
    return { ok: false, error: '账本结构异常（没有 days）', days: [], path: LEDGER };
  }
  const out = [];
  Object.keys(days).sort().forEach((day) => {
    const buckets = days[day];
    if (!buckets || typeof buckets !== 'object') return;
    const a = {};
    LEDGER_FIELDS.forEach((f) => { a[f] = 0; });
    let tpsSum = 0;
    Object.keys(buckets).forEach((k) => {
      const b = buckets[k];
      if (!b || typeof b !== 'object') return;
      LEDGER_FIELDS.forEach((f) => {
        const v = Number(b[f]);
        if (isFinite(v)) a[f] += f === 'tpsCount' ? v : Math.trunc(v);
      });
      const ts = Number(b.tpsSum);
      if (isFinite(ts)) tpsSum += ts;
    });
    const input = a.inputTokens + a.cacheWriteTokens;
    const reason = Math.min(a.reasoningTokens, a.outputTokens);
    const reply = Math.max(0, a.outputTokens - reason);
    const total = input + a.cacheReadTokens + a.outputTokens;
    const tps = a.tpsCount > 0 ? tpsSum / a.tpsCount : 0;
    const genMs = tps > 0 ? Math.round(a.outputTokens / tps * 1000) : 0;
    out.push({
      day: day, total: total, input: input, cacheRead: a.cacheReadTokens,
      reply: reply, reason: reason, requests: a.requests, errors: a.errors,
      ttftMs: Math.round(a.ttftSumMs), ttftCount: a.ttftCount, genMs: genMs
    });
  });
  return { ok: true, days: out, path: LEDGER, generated: Date.now() };
}

// ---------- 本地端点：把网关里「只读本地文件」的那批搬过来 ----------
// 目的（用户 m26822「这个插件完全别依赖反代插件」）：面板不再碰 8327。
// 只搬纯本地的读操作；需要真网络的（积分、签到、拉模型清单）不在这里伪造。
const JET_HUB_DIR = process.env.DSH_JET_HUB_DIR
  || path.join(os.homedir(), '.dsh', 'jet-hub');
const STATE_JSON = path.join(JET_HUB_DIR, 'state.json');
const CHECKIN_JSON = path.join(JET_HUB_DIR, 'auto-checkin.json');
const USAGE_JSON = path.join(__dirname, 'jethub-usage.json');
const SELECTION_JSON = path.join(__dirname, 'jethub-selection.json');
const THREAD_JSON = path.join(__dirname, 'jethub-thread.json');

function readJSONFile(p, dflt) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return dflt;
  }
}

// 只读安全写：先写临时文件再 rename，避免面板读到半截 JSON
function writeJSONFile(p, obj) {
  try {
    const tmp = p + '.tmp' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, p);
    return true;
  } catch (e) {
    log('write ' + p + ' failed: ' + (e && e.message));
    return false;
  }
}

// ---- /jethub/state：模型树 + 当前选择（原来由网关 fetch_models + load_selection 拼） ----
// 模型清单上游（DSH 8326）不可达时退回磁盘快照 jethub-models.json，网关也是这么做的（stale-if-error）。
const MODELS_JSON = path.join(__dirname, 'jethub-models.json');
const PROVIDER_ORDER = ['aggregate', 'raccoon', 'qoder', 'qodercn', 'minimax', 'buddy', 'zhipu',
  'deepseek', 'moonshot', 'siliconflow', 'openrouter'];

function loadModelsDisk() {
  const d = readJSONFile(MODELS_JSON, null);
  return d && typeof d === 'object' ? d : null;
}

function modelsList(models) {
  // 磁盘快照格式：{at, data:{object, data:[{id, owned_by, name, reasoning:{efforts}, ...}]}}
  if (!models) return [];
  const d = models.data && Array.isArray(models.data.data) ? models.data.data : null;
  if (d) return d;
  if (Array.isArray(models.data)) return models.data;
  return [];
}

function modelTreeOf(models) {
  const tree = {};
  modelsList(models).forEach(function (m) {
    const id = String((m && m.id) || '');
    if (!id) return;
    const parts = id.split('/');
    const prov = m.owned_by || (parts.length > 1 ? parts[0] : 'aggregate');
    const name = parts.length > 1 ? parts.slice(1).join('/') : id;
    if (!tree[prov]) tree[prov] = [];
    if (tree[prov].indexOf(name) < 0) tree[prov].push(name);
  });
  // 厂商按固定顺序排，未知的排后面
  const ordered = {};
  const keys = Object.keys(tree).sort(function (a, b) {
    const ia = PROVIDER_ORDER.indexOf(a), ib = PROVIDER_ORDER.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || (a < b ? -1 : 1);
  });
  keys.forEach(function (k) {
    tree[k].sort();
    ordered[k] = tree[k];
  });
  return ordered;
}

// 某个模型支持的思考强度档位（上游 reasoning.efforts），拿不到给默认三档
function effortsOf(models, provider, model) {
  const full = provider && model ? provider + '/' + model : String(model || '');
  let hit = null;
  modelsList(models).some(function (m) {
    if (!m) return false;
    if (String(m.id) === full) { hit = m; return true; }
    const parts = String(m.id || '').split('/');
    const name = parts.length > 1 ? parts.slice(1).join('/') : m.id;
    if (name === model) { hit = m; return true; }
    return false;
  });
  const eff = hit && hit.reasoning && Array.isArray(hit.reasoning.efforts)
    ? hit.reasoning.efforts : null;
  if (!eff || !eff.length) return ['low', 'medium', 'high'];
  return eff.map(function (e) { return String(e && e.id || e); }).filter(Boolean);
}

function buildState(tid) {
  const sel = readJSONFile(SELECTION_JSON, null) || {};
  const thread = readJSONFile(THREAD_JSON, null) || {};
  const modelsRaw = loadModelsDisk();
  const tree = modelTreeOf(modelsRaw);

  // 当前选择：会话级优先，其次全局
  let cur = null;
  const threads = sel.threads && typeof sel.threads === 'object' ? sel.threads : {};
  const key = normTid(tid) || normTid(thread && (thread.threadId || thread.id)) || null;
  if (key && threads[key] && threads[key].full) cur = threads[key];
  if (!cur && sel.provider && sel.model) cur = sel;

  const accounts = buildAccountsForState();
  return {
    ok: true,
    tree: tree,
    selection: cur ? {
      provider: cur.provider, model: cur.model, full: cur.full,
      effort: cur.effort || 'medium'
    } : null,
    accountsEnabled: accounts.enabledCount,
    accountsTotal: accounts.total,
    efforts: effortsOf(modelsRaw, cur && cur.provider, cur && cur.model),
    offline: !modelsRaw,
    source: 'daemon'
  };
}

function buildAccountsForState() {
  const st = readJSONFile(STATE_JSON, {}) || {};
  const accs = Array.isArray(st.accounts) ? st.accounts : [];
  const total = accs.length;
  const enabled = accs.filter(function (a) { return a && a.enabled; }).length;
  return { total: total, enabledCount: enabled };
}

// ---- /jethub/accounts：账号列表（纯本地 state.json + auto-checkin.json） ----
// 必须与网关 jethub_proxy.py 的 LOGIN_SUPPORTED 完全一致，
// 否则账号面板会莫名少显示厂商（漏过 loomy / trae）。
const LOGIN_SUPPORTED = ['buddy', 'loomy', 'raccoon', 'minimax', 'qoder', 'qodercn', 'trae'];

function buildAccounts() {
  const st = readJSONFile(STATE_JSON, {}) || {};
  const ck = readJSONFile(CHECKIN_JSON, {}) || {};
  const accs = Array.isArray(st.accounts) ? st.accounts : [];
  const order = Array.isArray(st.providerOrder) ? st.providerOrder : [];
  const out = [];
  accs.forEach(function (a) {
    if (!a || LOGIN_SUPPORTED.indexOf(a.provider) < 0) return;
    out.push({
      id: a.id, provider: a.provider, nickname: a.nickname,
      enabled: !!a.enabled, refreshable: !!a.refreshable,
      createdAt: a.createdAt, expiresAt: a.expiresAt
    });
  });
  const groups = {};
  out.forEach(function (a) {
    const p = a.provider || 'unknown';
    if (!groups[p]) groups[p] = { name: p, total: 0, enabled: 0 };
    groups[p].total++;
    if (a.enabled) groups[p].enabled++;
  });
  const provs = Object.keys(groups).map(function (k) { return groups[k]; });
  if (order.length) {
    const rank = {};
    order.forEach(function (n, i) { rank[n] = i; });
    provs.sort(function (x, y) {
      const rx = rank[x.name] === undefined ? 999 : rank[x.name];
      const ry = rank[y.name] === undefined ? 999 : rank[y.name];
      return rx - ry || (x.name < y.name ? -1 : 1);
    });
  } else {
    provs.sort(function (x, y) { return y.total - x.total; });
  }
  return {
    ok: true,
    accounts: out,
    providers: provs,
    total: out.length,
    enabledCount: out.filter(function (a) { return a.enabled; }).length,
    checkin: {
      enabled: !!ck.enabled,
      times: Array.isArray(ck.times) ? ck.times : [],
      lastResult: ck.lastResult || '',
      lastRunAt: ck.lastRunAt || ck.lastCheckedAt || 0
    },
    gateway: {
      enabled: !!st.gatewayEnabled,
      allowLan: !!st.gatewayAllowLan
    }
  };
}

// ---- /jethub/usage：最近若干轮的汇总（读 jethub-usage.json，纯本地） ----
function buildUsage() {
  const d = readJSONFile(USAGE_JSON, null);
  const turns = d && Array.isArray(d.turns) ? d.turns : [];
  let tin = 0, tout = 0, tcache = 0, tall = 0;
  turns.forEach(function (t) {
    tin += Number(t.in) || 0;
    tout += Number(t.out) || 0;
    tcache += Number(t.cache) || 0;
    tall += Number(t.total) || 0;
  });
  const recent = turns.slice(-8);
  let rin = 0, rcache = 0, rout = 0, rgen = 0;
  recent.forEach(function (t) {
    rin += Number(t.in) || 0;
    rcache += Number(t.cache) || 0;
    rout += Number(t.out) || 0;
    let g = Number(t.gen) || 0;
    if (g <= 0) g = Math.max(1, Math.round((Number(t.ms) || 0) * 0.8));
    rgen += g;
  });
  return {
    ok: true,
    turns: turns.length,
    totalTokens: tall,
    inputTokens: tin,
    outputTokens: tout,
    cachedTokens: tcache,
    cacheRate: rin ? Math.round(rcache / rin * 1000) / 10 : 0,
    tokensPerSec: rgen ? Math.round(rout / (rgen / 1000) * 100) / 100 : 0,
    window: recent.length,
    last: turns.length ? turns[turns.length - 1] : null,
    source: 'daemon'
  };
}

// ---- 选择写回（/jethub/select）：只写本地文件，不碰上游 ----
// ★ 必须与网关 save_selection() 同语义：有会话上下文就只写 threads[tid]，
//   不动全局顶层。否则网关 resolve_session_selection()（会话槽优先）会把
//   面板写的选择整个盖掉 —— 表现为「点了没反应，下一轮还是老模型」。
function normTid(tid) {
  let t = String(tid == null ? '' : tid).trim();
  if (!t) return '';
  // 侧栏给的是 `local:<uuid>`、新会话是 `local:client-new-thread:<uuid>`
  if (t.indexOf('local:') === 0) t = t.slice(6);
  if (t === '__new-chat__') return '';
  return t;
}

function saveSelection(body) {
  const tid = normTid(body.thread || body.tid);
  const d = { provider: '', model: '', full: '', effort: '', updated: Date.now() };
  const sel = readJSONFile(SELECTION_JSON, {}) || {};
  const base = tid && sel.threads && sel.threads[tid] ? sel.threads[tid] : sel;
  d.provider = String(body.provider || base.provider || '');
  d.model = String(body.model || base.model || '');
  // 面板点模型时 effort 传的是空串（表示「不指定档位」），此时应继承该槽位/全局原有的档位，
  // 否则一次普通点选会把 high 洗成空，下一轮请求就没有思考强度了。
  d.effort = String(body.effort ? body.effort : (base.effort || ''));
  d.full = d.provider && d.model ? d.provider + '/' + d.model : (d.model || d.provider);
  if (!d.full) return { ok: false, error: 'empty selection' };
  if (tid) {
    if (!sel.threads || typeof sel.threads !== 'object') sel.threads = {};
    sel.threads[tid] = d;
    // 超过 200 条按 updated 淘汰最老的（网关同款上限）
    const keys = Object.keys(sel.threads);
    if (keys.length > 200) {
      keys.sort((a, b) => Number((sel.threads[a] || {}).updated || 0) - Number((sel.threads[b] || {}).updated || 0));
      keys.slice(0, keys.length - 200).forEach((k) => { delete sel.threads[k]; });
    }
  } else {
    Object.assign(sel, d);
  }
  const ok = writeJSONFile(SELECTION_JSON, sel);
  log('已切换模型 -> ' + d.full + (tid ? '（会话 ' + tid.slice(0, 8) + '）' : ''));
  return { ok: ok, selection: { provider: d.provider, model: d.model, full: d.full, effort: d.effort }, thread: tid || null };
}

function startDataServer() {
  try {
    http.createServer((req, res) => {
      const h = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const p = u.pathname;
      const method = (req.method || 'GET').toUpperCase();
      // 读 body（只有 POST /jethub/select 用）
      const withBody = (cb) => {
        if (method !== 'POST') return cb({});
        let raw = '';
        req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
        req.on('end', () => {
          let o = {};
          try { o = JSON.parse(raw || '{}'); } catch (e) { o = {}; }
          cb(o);
        });
      };
      const send = (obj) => {
        let body;
        try { body = JSON.stringify(obj); } catch (e) { body = JSON.stringify({ ok: false, error: String(e) }); }
        res.writeHead(200, h);
        res.end(body);
      };
      // ★ 跨域 POST 必带预检：面板在 app:// 里，daemon 在 127.0.0.1，属于跨源。
      //   不答 OPTIONS 的话浏览器直接把请求掐掉，fetch 抛 TypeError: Failed to fetch，
      //   面板就显示「切换失败（8327 没起？）」。GET 不触发预检，所以只有切模型这条坏。
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400'
        });
        return res.end();
      }
      try {
        if (p === '/jethub/daily') return send(buildDaily());
        if (p === '/jethub/health') return send({ ok: true, port: DATA_PORT, source: 'daemon' });
        if (p === '/jethub/state') {
          const raw = u.searchParams.get('thread') || u.searchParams.get('tid') || '';
          const tid = normTid(raw) || null;
          return send(buildState(tid));
        }
        if (p === '/jethub/accounts') return send(buildAccounts());
        if (p === '/jethub/usage') return send(buildUsage());
        if (p === '/jethub/select') return withBody((b) => send(saveSelection(b)));
      } catch (e) {
        log('route ' + p + ' failed: ' + (e && e.message));
        return send({ ok: false, error: String(e && e.message) });
      }
      res.writeHead(404, h);
      res.end('{"ok":false}');
    }).on('error', (e) => { log('data server error: ' + (e && e.message)); })
      .listen(DATA_PORT, '127.0.0.1', () => { log('data server on ' + DATA_PORT); });
  } catch (e) {
    log('data server failed: ' + (e && e.message));
  }
}
startDataServer();

(async () => {
  log('daemon start port=' + PORT);
  for (;;) {
    if (!ws) {
      try {
        const ok = await connect();
        if (ok) {
          if (!NO_RELOAD) {
            // 必须先等应用 bootstrap 完成再 reload：
            // 应用刚启动时 app://-/index.html 还在加载，此时 Page.reload 会把导航打断，
            // 触发 [window-manager] ERR_ABORTED (-3) + "Desktop bootstrap failed to start
            // the main app" + 568x168 的 "ChatGPT failed to start" 弹窗。
            let ready = false;
            for (let i = 0; i < 40; i++) {
              ready = await ev("document.readyState === 'complete' && !!document.querySelector('nav')").catch(() => false);
              if (ready === true) break;
              await sleep(1000);
            }
            if (!ready) {
              log('page not ready after 40s, skip reload (protect bootstrap)');
            } else {
              // 只探自己的本地数据口：它由本进程提供，一定在，不会把注入与否
              // 绑到反代网关上（用户 m26822 要求这个插件完全别依赖反代插件）。
              const pre = await ev("fetch('http://127.0.0.1:" + DATA_PORT + "/jethub/daily').then(()=>'OK').catch(()=>'FAIL')");
              if (pre !== 'OK') {
                log('pre-fetch fail, reload page (page ready)');
                await send('Page.reload', { ignoreCache: false });
                for (let i = 0; i < 30; i++) {
                  await sleep(1000);
                  const nav = await ev("document.readyState === 'complete' && !!document.querySelector('nav')").catch(() => false);
                  if (nav === true) break;
                }
                await sleep(2500);
              }
            }
          }
          await inject();
        }
      } catch (e) {
        log('connect fail: ' + (e && e.message));
        try { if (ws) ws.close(); } catch (err) {}
        ws = null;
        await sleep(3000);
        continue;
      }
    }
    beat();
    await sleep(5000);
    try { await ensure(); } catch (e) { log('ensure fail: ' + (e && e.message)); }
  }
})();
