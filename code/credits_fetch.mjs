/**
 * 账号余额抓取 —— 直接复用 DSH jet-hub 的能力表，不再自己写「哪家调哪个函数」。
 *
 * ## 为什么重写（2026-11-14）
 *
 * 旧版在这里手写了一张 `SPEC` 表，把 provider 映射到 `[模块文件, 产品文件, 函数名, 产品常量]`
 * 四元组，然后 switch 一堆调用签名。结果是 **8/21 个账号查询失败**，原因各不相同但同源：
 *
 * - `minimax-86412c3b` → HTTP 401：旧码没走 DSH 的「查询前按需自愈续期」，
 *   拿一份已过期的 access_token 直连上游；
 * - `qoder-c1978b31` → `Headers.append: "Bearer {"security_oauth_token":...` ——
 *   旧码把整包 JSON 当 token 拼进 Authorization（`fetchQoderBalanceDetailed`
 *   需要的是 `credential.access_token` 字符串）；
 * - buddy 三个账号 → 「查询返回空」：旧码调的是 `credits.js` 的 `fetchCreditBalance`，
 *   而 buddy 在能力表里同时有 `fetchBalance` / `fetchStatus` / `claim` / `afterClaim`，
 *   直接调裸函数绕过了产品上下文；
 * - `opencode` → 「未支持的供应商」：它的余额是**本地派生**的通道可用性，零网络请求；
 * - `accio` → NOT_LOGIN、`magicrew` → 上游业务码 2155：这两条是上游真状态，
 *   但旧码的调用形状不对导致文案丢了一半上下文。
 *
 * DSH 早就把「选哪个函数」抽成了数据表（`createProviderCredits()` 返回 23 家的
 * 能力字典），并且把编排逻辑（顺序查询、失败隔离、失败原因保留、含已停用账号）
 * 收在一个 `collectCreditBalances` 里。我们照搬这张表，就不再有一份会漂移的平行实现。
 *
 * ## 照搬了哪些 DSH 语义
 *
 * 1. **能力表分派**：`creditsOf(table, provider)` → 有 `fetchBalanceDetailed` 就用它
 *    （带失败原因的变体），否则退回 `fetchBalance`（null 表示查不到，与"余额为 0"不同）。
 * 2. **查不到绝不写成 0**：0 是「已用光」的语义，失败必须是 `total: null` + `error`。
 * 3. **顺序查询**：DSH 在 `collectCreditBalances` 里明确注释「这里是串行、刻意与
 *    `collectCreditsStatus` 的有限并发不同」，理由是各家余额接口有速率限制、
 *    部分还带写语义（astudio 的 `importLocalSession`、minimax 的积分端点）。
 *    我们照做 —— 旧版是 `Promise.all` 全并发，正是风控的高危形状。
 * 4. **qoder 系特例**：`fetchQoderCreditBalance` 只吃 `QoderCredential` 且 product
 *    来自同族注册表，不走 `(credential, product)` 泛型 ⇒ 必须短路在查表之前。
 * 5. **opencode 特例**：余额是本地派生的通道可用性，零网络请求。
 *
 * ## 与本项目其它部分的关系
 *
 * 只读 `.credentials.yaml`（经 `refs_lib.mjs` 的字符级扫描器）与 `state.json`，
 * 输出 `<DSH_HOME>/jet-hub/credits.json`（DSH_HOME 默认 ~/.dsh），供 8327 网关的 `/jethub/accounts`
 * 读取。**不写任何 DSH 自己的文件**。
 */
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadRefs, saveRef } from './refs_lib.mjs';
// 库路径来自 hub_lib.mjs：优先用本目录 _vendor 自带的快照，不存在才退回 DSH。
// 这样 Codex 更新后不必依赖 DSH 装在旁边。
import { LIB } from './hub_lib.mjs';
const DSH_HOME = (process.env.DSH_HOME || join(homedir(), '.dsh')).replace(/\\/g, '/');
const STATE = DSH_HOME + '/jet-hub/state.json';
const OUT = DSH_HOME + '/jet-hub/credits.json';

/** 单账号超时。DSH 那边靠各家实现自己带 AbortSignal；我们只能在编排层兜。 */
const PER_ACCOUNT_MS = 25000;

// 凭据不再从 Codex工程/_refs.json 读 —— 那个中间文件丢了之后整个余额链路静默停摆
// （credits.json 停在 2026-11-13 04:11，面板上 minimax 两个账号一直显示「无」）。
// 现在每次现读 DSH 的 .credentials.yaml（账号的 credentialRef 就是那里的键名）。
const { refs, used } = loadRefs();
// 实现侧通过 call.warn 上报的非致命问题（刷新失败 / 活动奖励没发 / 凭据回写失败）。
// 不当作账号失败 —— DSH 的语义是 warn，不是 error。
const warns = [];
const state = JSON.parse(readFileSync(STATE, 'utf8'));
const accts = state.accounts || [];

const modCache = new Map();
const mod = (n) => {
  if (!modCache.has(n)) modCache.set(n, import(LIB + n));
  return modCache.get(n);
};

// ── 能力表（DSH 的 createProviderCredits 工厂）─────────────────────────────
// deps 全空即可：loomy / raccoon / zcode 三家在 DSH 里会回退到「自由函数 + 全局 fetch」，
// 与 index.ts 的实际构造逐字等价（那三处本来也没注入 fetchImpl）。
const { createProviderCredits, creditsOf } = await mod('provider-credits.js');
const TABLE = createProviderCredits({});

// qoder 系不在能力表里（见文件头第 4 条），单独拿实现与产品常量。
const QODER_FAMILY = new Set(['qoder', 'qodercn']);

const num = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 100) / 100 : null);

function pkgs(p) {
  if (!Array.isArray(p)) return undefined;
  return p.slice(0, 6).map((x) => ({
    name: String(x && x.name || '').slice(0, 40),
    remaining: num(x && x.remaining),
    total: num(x && x.total),
    active: !!(x && x.active),
  }));
}

/** 把 DSH 的 `CreditBalance` 压成本项目网关认的形状。 */
function fromBalance(b) {
  if (b === null || b === undefined) return { total: null, error: '余额查询失败' };
  if (typeof b === 'number') return { total: num(b) };
  const out = { total: num(b.total) };
  const ps = pkgs(b.packages);
  if (ps) out.packages = ps;
  if (typeof b.expiredTotal === 'number') out.expiredTotal = b.expiredTotal;
  // loomy 的返回是扁平结构（total / permanent / daily），不是 packages
  if (out.total === null && typeof b.total !== 'object') out.total = num(b.total);
  return out;
}

/** opencode：余额是本地派生的「可用通道数」，与 DSH 端点里的同款算法。 */
function opencodeBalance(a) {
  const now = Date.now();
  const limits = Object.entries(a.modelRateLimits || {});
  const limitedUntil = limits.reduce((m, [, t]) => Math.max(m, Number(t) || 0), 0);
  const limitedModels = limits.filter(([, t]) => Number(t) > now).length;
  const available = a.enabled !== false && limitedUntil <= now ? 1 : 0;
  return {
    total: available,
    packages: [{
      name: limitedModels > 0 ? `${limitedModels} 个模型限额中` : '可用通道',
      remaining: available, total: available, active: true,
    }],
    expiredTotal: a.enabled !== false && limitedUntil > now ? 1 : 0,
  };
}

async function one(a) {
  const prov = a.provider;
  const base = { id: a.id, provider: prov, nickname: a.nickname || '', enabled: a.enabled !== false };

  // opencode 零网络请求，不需要凭据
  if (prov === 'opencode') {
    const b = opencodeBalance(a);
    return { ...base, total: b.total, packages: b.packages, expiredTotal: b.expiredTotal };
  }

  const raw = refs[a.credentialRef];
  if (!raw) return { ...base, total: null, error: '凭据缺失' };
  let cred;
  try {
    cred = JSON.parse(raw);
  } catch {
    // 少数渠道的 ref 值本身就是裸 token 字符串（如部分 ASTUDIO / MAGICREW）
    cred = { access_token: raw };
  }

  try {
    if (QODER_FAMILY.has(prov)) {
      const C = await mod('qoder-credits.js');
      const P = await mod('qoder-product.js');
      const product = prov === 'qoder' ? P.QODER : P.QODER_CN;
      // 必须用带原因的变体：`fetchQoderCreditBalance` 只回 null，
      // 会把「网络不通 / 401 / 响应变形 / 企业版无数字」压成同一句无从下手的话。
      const d = await C.fetchQoderBalanceDetailed(cred, product, {});
      if (d.balance === null) return { ...base, total: null, error: d.error || '积分查询失败' };
      return { ...base, ...fromBalance(d.balance) };
    }

    const impl = creditsOf(TABLE, prov);
    if (impl === undefined) return { ...base, total: null, error: '未支持的供应商' };

    // ★ `ProviderCallContext` —— 2026-11-14 踩到的第二个真坑。
    //
    // `ProviderCredits` 的签名只有两个形参：`fetchBalance(credential, call)` /
    // `fetchBalanceDetailed(credential, call)`（见 `provider-runtime.d.ts`）。
    // 我原先照 DSH 内部那条 deps 包装传了 `(cred, undefined, a.id)`，
    // 第三个参数直接被各家实现忽略；而第二个位置传 `undefined` 会让
    // `monkeycode` 在 `{ warn: call.warn }` 处抛
    //   Cannot read properties of undefined (reading 'warn')
    // （`provider-credits.js:943/944/957/958/987/988`，同时读 `call.warn`、
    //   非可选链）。所以这里必须给一个真实的 call 对象：
    //   - `warn`：实现用来上报「刷新失败 / 活动奖励没发」等非致命问题；
    //   - `persistCredential(ref, next)`：刷新可能轮换 refresh_token，新值要有人接住；
    //   - `accountPool`：TRAE 的设备指纹代次按 `entry.id` 读写（`provider-credits.js:356`）；
    //   - `accountId`：Gemini / minimax 国际站按账号取出口代理（`:693-739` 的 `call?.accountId`）。
    const call = {
      accountId: a.id,
      warn: (msg) => { if (msg) warns.push(`${a.id}: ${msg}`); },
      persistCredential: (ref, next) => {
        // 只写回，不主动刷新 —— 换了 token 不落盘，下次查询又会 401。
        try { saveRef(String(ref || a.credentialRef), String(next)); } catch (e) {
          warns.push(`${a.id}: 回写凭据失败 ${String((e && e.message) || e).slice(0, 80)}`);
        }
      },
      accountPool: {
        traeCheckinDeviceGenerationFor: () => undefined,
        updateTraeCheckinDeviceGeneration: () => {},
      },
    };

    if (impl.fetchBalanceDetailed !== undefined) {
      // 两形参：第二个是 call（accountId 在 call.accountId 里，不是第三个位置参数）。
      const d = await impl.fetchBalanceDetailed(cred, call);
      if (d === null || d === undefined) return { ...base, total: null, error: '余额查询失败' };
      if (d.balance === null) return { ...base, total: null, error: d.error || '余额查询失败' };
      return { ...base, ...fromBalance(d.balance) };
    }
    if (impl.fetchBalance !== undefined) {
      const b = await impl.fetchBalance(cred, call);
      if (b === null || b === undefined) return { ...base, total: null, error: '余额查询失败' };
      return { ...base, ...fromBalance(b) };
    }
    return { ...base, total: null, error: '该供应商没有余额查询能力' };
  } catch (e) {
    return { ...base, total: null, error: String((e && e.message) || e).slice(0, 200) };
  }
}

const t0 = Date.now();
const results = [];
// ★ 顺序查询，不是 Promise.all —— 见文件头第 3 条（各家余额接口有速率限制，
//   部分带写语义）。旧版的并发是风控高危形状。
for (const a of accts) {
  const r = await Promise.race([
    one(a),
    new Promise((res) => setTimeout(
      () => res({ id: a.id, provider: a.provider, nickname: a.nickname || '', total: null, error: `超时 ${PER_ACCOUNT_MS / 1000}s` }),
      PER_ACCOUNT_MS,
    )),
  ]);
  results.push(r);
}

const byProv = {};
for (const r of results) {
  byProv[r.provider] = byProv[r.provider] || { total: 0, ok: 0, fail: 0, sum: 0 };
  const b = byProv[r.provider];
  if (typeof r.total === 'number') {
    b.ok++;
    b.sum = Math.round((b.sum + r.total) * 100) / 100;
  } else {
    b.fail++;
  }
}

const payload = {
  fetchedAt: new Date().toISOString(),
  elapsedMs: Date.now() - t0,
  accounts: results,
  summary: byProv,
};

// 原子写：网关随时可能读这个文件，不能让它读到半个 JSON。
const TMP = OUT + '.tmp';
writeFileSync(TMP, JSON.stringify(payload, null, 1), 'utf8');
renameSync(TMP, OUT);

console.error('[refs] ' + used.join(' + '));
console.log(JSON.stringify({
  ok: results.filter((r) => typeof r.total === 'number').length,
  fail: results.filter((r) => typeof r.total !== 'number').length,
  elapsedMs: payload.elapsedMs,
  fails: results.filter((r) => typeof r.total !== 'number').map((r) => `${r.id}: ${r.error}`),
}, null, 0));
