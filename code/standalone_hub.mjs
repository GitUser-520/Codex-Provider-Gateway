/**
 * standalone_hub.mjs —— 独立 Jet Hub 宿主
 *
 * 目的：让 Codex 的整条链路（Codex → 8327 网关 → 本进程）在 DSH 没启动时也能工作。
 * 本进程等价于 DSH 内的那个 8326 OpenAI 兼容网关，但只用 _vendor 里的包自举，
 * 不需要 DeepSeek Harness 主进程、不需要它的 cordis 启动器。
 *
 * 组件：
 *   cordis Context
 *     ├─ LocalCredentialProvider   读 <DSH_HOME>/.credentials.yaml
 *     ├─ LlmRuntime                30 家 provider adapter、115 个模型
 *     ├─ CommandRuntime            providers-hub 的 apply() 依赖它
 *     ├─ LocalAttachmentStore      附件服务（2026-11-14 加）
 *     └─ hub.apply(ctx)            注册全部 adapter + 挂载 OpenAI 兼容网关
 *
 * 用法：
 *   node standalone_hub.mjs                # 默认 127.0.0.1:8326
 *   node standalone_hub.mjs --port 8399    # 换端口（调试用）
 *
 * 数据文件仍然复用 ~/.dsh 下的：
 *   .credentials.yaml            凭据库（只读为主，登录后会写）
 *   jet-hub/state.json           账号池 + 选择 + 各种开关
 *   jet-hub/checkin.json         签到状态
 *   jet-hub/credits.json         余额缓存（由 credits_fetch.mjs 写）
 *   openai-gateway/api-key       网关鉴权 key（没有就自动生成并落盘）
 *
 * 退出：Ctrl+C。启动失败细节看 stderr；成功会打印监听端口与模型数。
 */

import { Context } from './_vendor/node_modules/@deepseek-ai/cordis/lib/index.js';
import LocalCredentialProvider from './_vendor/node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js';
import LlmRuntime from './_vendor/node_modules/@deepseek-ai/dsh-llm/lib/index.js';
import CommandRuntime from './_vendor/node_modules/@deepseek-ai/dsh-commands/lib/index.js';
// 附件服务：网关收到 image_url 时要调 ctx.get('attachments').saveImage()，
// 没有这个服务会直接 400「当前 profile 未装载附件服务…无法接收图片」
// （2026-11-14 用户 m19116 报「上游报错」就是这么来的）。
import LocalAttachmentStore from './_vendor/node_modules/@deepseek-ai/dsh-attachment-local/lib/index.js';
import * as hub from './_vendor/node_modules/dsh-providers-hub/lib/index.js';

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 用脚本自身位置而不是 process.cwd()：双击启动、计划任务、别的目录 `node 绝对路径` 都要能跑。
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ── 参数 ────────────────────────────────────────────────────────────────
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return def;
}

const PORT = Number(arg('port', process.env.JH_HUB_PORT || 8326));
const HOST = arg('host', process.env.JH_HUB_HOST || '127.0.0.1');
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function log(msg) { console.log(`${ts()} ${msg}`); }

// providers-hub 与本地凭据服务都靠这两个变量定位数据目录；指到 DSH 的目录只为复用数据文件，
// 不启动 DSH 任何进程。
process.env.DSH_HOME = DSH_HOME;
process.env.DSH_JET_HUB_STATE_DIR = process.env.DSH_JET_HUB_STATE_DIR || DSH_HOME;
process.env.DSH_OPENAI_GATEWAY_HOST = HOST;
process.env.DSH_OPENAI_GATEWAY_PORT = String(PORT);

// ── 前置检查 ─────────────────────────────────────────────────────────────
const CRED_PATH = path.join(DSH_HOME, '.credentials.yaml');
// 首次运行：DSH 从未在这台机器装过时，凭据库根本不存在。
// 这里现场建一个空骨架（version / records / refs），让本地凭据服务能正常装载，
// 之后在 Codex 里点「+ 新建账号」就会往 refs 里写真实凭据。
// 早期版本是直接 exit(2)，普通人第一步就卡死，必须自己建。
if (!fs.existsSync(CRED_PATH)) {
  try {
    fs.mkdirSync(DSH_HOME, { recursive: true });
    fs.writeFileSync(CRED_PATH, 'version: 1\nrecords: {}\nrefs:\n  {\n  }\n', 'utf8');
    log(`已创建空凭据库骨架：${CRED_PATH}`);
  } catch (e) {
    console.error(`[fatal] 无法创建凭据库：${CRED_PATH}\n        ${String(e.message)}`);
    process.exit(2);
  }
}
const VENDOR = path.join(HERE, '_vendor', 'node_modules');
if (!fs.existsSync(VENDOR)) {
  console.error(`[fatal] 找不到 _vendor：${VENDOR}（应装在 standalone_hub.mjs 同级目录）`);
  process.exit(2);
}

// ── 装配 ────────────────────────────────────────────────────────────────
log(`启动独立 Jet Hub：${HOST}:${PORT}  DSH_HOME=${DSH_HOME}`);
const ctx = new Context();

// 必须用 ctx.plugin 而不是 new：cordis 只在 Fiber 执行时调用 [Service.init]，
// 直连构造的实例是空壳（cred.values 为空、pool 认不到任何账号）。
ctx.plugin(LocalCredentialProvider, {
  path: CRED_PATH,
  dshHome: DSH_HOME,
  watch: false,        // 凭据由登录流程显式写，不需要文件监听，省一个 inotify 线程
  debounceMs: 100,
});
ctx.plugin(LlmRuntime);
ctx.plugin(CommandRuntime);
// 附件服务（服务名 "attachments"）。网关的 makeGatewayAttachmentBridge(ctx) 靠
// ctx.get('attachments')?.saveImage 判断；缺了它就抛 400 unsupported_content，
// 表现是「发文字正常、一发图就上游报错」。
// sharp 是懒加载的（dsh-attachment-local/lib/index.js:118 createLazyRequire("sharp")），
// 所以只有真收到图片时才会 require 它 —— 意味着 _vendor 里 sharp 那套必须齐全，
// 否则前面一切正常、第一次发图才炸。
ctx.plugin(LocalAttachmentStore, {
  dshHome: DSH_HOME,
  // 这三个跟 cordis.patch.yml 里给 DSH 配的图片阀门保持一致，
  // 免得同一个模型在 DSH 里和在这里看到的图片体积不一样。
  normalizedImageMaxPixels: 1048576,
  normalizedImageMaxDimension: 2048,
  normalizedImageMaxBytes: 1572864,
});

await new Promise((r) => setTimeout(r, 1000));   // 等三个服务的 init 跑完（读凭据盘）

const cred = ctx.get('credentials');
const llm = ctx.get('llm');
if (!cred || !llm) {
  console.error('[fatal] credentials 或 llm 服务没起来');
  process.exit(2);
}
const nCred = cred.values ? cred.values.size : 0;
log(`凭据已加载：${nCred} 条`);

// 注册 30 家 adapter + 挂载 OpenAI 兼容网关。
// apply() 内部对端口占用是「降级不抛」—— 8326 被 DSH 占着时它会打一行 EADDRINUSE 然后继续，
// 所以这里要自己回读确认真的在监听，否则 Codex 会连到别人身上。
hub.apply(ctx);

await new Promise((r) => setTimeout(r, 3500));   // 等各 adapter 拉完模型目录

// ── 自检 ────────────────────────────────────────────────────────────────
let total = 0;
const per = [];
for (const p of llm.listProviders()) {
  // listProviders() 返回的是 {id, name} 对象数组，不是字符串数组。
  try {
    const m = await llm.listModels(p.id);
    if (m.length) { per.push(`${p.id}:${m.length}`); total += m.length; }
  } catch (e) {
    console.log(`${ts()} [warn] ${p.id} 取模型失败：${String(e.message).slice(0, 120)}`);
  }
}
log(`provider ${llm.listProviders().length} 家，模型 ${total} 个`);
if (per.length) log(`分布：${per.join(' ')}`);

// 端口归属校验：真在听的是不是自己。
const keyFile = path.join(DSH_HOME, 'openai-gateway', 'api-key');
// key 不存在就现场生成 —— 否则下面的读文件会抛错，自检必然失败、进程 exit(3)，
// 普通人第一次启动会看到「没有可用的网关」这种完全误导的报错。
try {
  if (!fs.existsSync(keyFile) || !fs.readFileSync(keyFile, 'utf8').trim()) {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    const k = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(keyFile, k, 'utf8');
    log(`已生成网关鉴权 key: ${keyFile}`);
  }
} catch (e) {
  console.error(`[fatal] 无法创建网关鉴权 key：${keyFile}\n        ${String(e.message)}`);
  process.exit(2);
}
let selfOk = false;
try {
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  const res = await fetch(`http://${HOST}:${PORT}/v1/models`, {
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(4000),
  });
  const body = await res.json().catch(() => ({}));
  const n = body && body.data ? body.data.length : 0;
  selfOk = res.status === 200 && n > 0;
  log(`自检 /v1/models → http=${res.status} count=${n}${selfOk ? '' : '  ← 异常'}`);
} catch (e) {
  log(`自检失败：${String(e.message).slice(0, 160)}`);
}

if (!selfOk) {
  console.error(
    `[fatal] ${HOST}:${PORT} 上没有可用的网关。最常见原因是该端口已被 DSH 占用\n` +
    `        （DSH 启动时会自己起一个 8326）。先退出 DSH，或用 --port 换一个端口。`
  );
  process.exit(3);
}

log('独立 Jet Hub 就绪。Codex 的 openai_base_url 指向 8327 时会自动落到这里。');

// 保持进程存活（cordis 的服务本身不占事件循环）。
setInterval(() => {}, 1 << 30);
