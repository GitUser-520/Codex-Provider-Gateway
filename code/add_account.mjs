/**
 * add_account.mjs —— 复刻 DSH Jet Hub 的「+ 新建账号」登录链路
 *
 * 用法: node add_account.mjs <provider>
 *   provider ∈ buddy | loomy | raccoon | minimax | qoder | qodercn | trae
 *
 * stdout 协议（逐行 JSON，proxy 逐行读）:
 *   {"t":"loginUrl","url":"...","state":"..."}   立刻输出，proxy 拿它 webbrowser.open
 *   {"t":"error","msg":"..."}                    失败
 *   {"t":"done","account":{...}}                 登录完成并已写盘
 *
 * 状态同时落 <DSH_HOME>/jet-hub/login-<provider>.json，proxy 不依赖子进程存活。
 *
 * 设计要点（对齐 DSH 的 jet-hub-rpc.js:3822 account.create）:
 *   - 只走 lib 里的**纯 start*Flow 函数**，不 new 任何 auth 类（那些继承 cordis Service，需要 ctx）
 *   - 先输出 loginUrl 再等结果；进程用 keepAlive 常驻到登录结束
 *   - 凭据写 .credentials.yaml 的 refs 段（YAML **flow mapping**，不是逐行键）
 *   - 账号按身份键（user_id / uid / userid）去重：同一个人重新登录 → 复用旧 id 与 ref
 */
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
// 库路径来自 hub_lib.mjs：优先用本目录 _vendor 自带的快照，不存在才退回 DSH。
import { LIB } from './hub_lib.mjs';

// DSH_HOME 可用环境变量覆盖；默认仍是用户主目录下那份（凭据与 state.json 都在里面）。
const DSH_HOME = (process.env.DSH_HOME
  || path.join(homedir(), '.dsh')).replace(/\\/g, '/');
const STATE_JSON = path.join(DSH_HOME, 'jet-hub', 'state.json');
const CRED_YAML = path.join(DSH_HOME, '.credentials.yaml');
const JET_HUB = path.join(DSH_HOME, 'jet-hub');

const PROVIDER = (process.argv[2] || 'buddy').toLowerCase();

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');

const STATUS_FILE = path.join(JET_HUB, 'login-' + PROVIDER + '.json');
function writeStatus(o) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify(Object.assign({}, o, { ts: Date.now() }), null, 2), 'utf8');
  } catch (e) {
    process.stderr.write('status write failed: ' + (e && e.message) + '\n');
  }
}
// 保活：避免事件循环空转导致 Node 提前退出
const keepAlive = setInterval(() => {}, 1 << 30);

/**
 * kind:
 *   buddy   —— fetchAuthState → loopGetToken → getAccount → buddy.js buildCredential
 *   oauth   —— start*LoginFlow 返回 {loginUrl,result,close}，result.access 是凭据 JSON
 *   loomy   —— flow 返回 {session,userid,phone,nickname?}，凭据自己组
 *   raccoon —— flow 返回裸凭据，再 fetchRaccoonUserInfo 补身份
 *   minimax —— 设备码两段式：startMinimaxDeviceAuthorization → pollMinimaxDeviceToken
 */
const SPEC = {
  buddy:   { kind: 'buddy',   mod: 'buddy-oauth.js',        prod: 'product.js',         key: 'CODEBUDDY', refPrefix: 'BUDDY_ACCOUNT_',   idField: 'uid' },
  loomy:   { kind: 'loomy',   mod: 'loomy-wechat-login.js', prod: 'loomy-product.js',   key: 'LOOMY',     refPrefix: 'LOOMY_ACCOUNT_',   idField: 'userid' },
  raccoon: { kind: 'raccoon', mod: 'raccoon-login-page.js', prod: 'raccoon-product.js', key: 'RACCOON',   refPrefix: 'RACCOON_ACCOUNT_', idField: 'user_id' },
  minimax: { kind: 'minimax', mod: 'minimax-oauth.js',      prod: 'minimax-product.js', key: 'MINIMAX',   refPrefix: 'MINIMAX_ACCOUNT_', idField: 'user_id' },
  qoder:   { kind: 'qoder',   mod: 'qoder-oauth.js',        prod: 'qoder-product.js',   key: 'QODER',     refPrefix: 'QODER_ACCOUNT_',   idField: 'uid' },
  qodercn: { kind: 'qoder',   mod: 'qoder-oauth.js',        prod: 'qoder-product.js',   key: 'QODER_CN',  refPrefix: 'QODERCN_ACCOUNT_', idField: 'uid' },
  trae:    { kind: 'oauth',   mod: 'trae-oauth.js',         prod: 'trae-product.js',    key: 'TRAE',      refPrefix: 'TRAE_ACCOUNT_',    idField: 'uid' },
};

async function main() {
  const spec = SPEC[PROVIDER];
  if (!spec) {
    emit({ t: 'error', msg: `暂不支持 ${PROVIDER}（当前支持: ${Object.keys(SPEC).join(', ')}）` });
    // 这里必须显式退出：文件末尾有 setInterval 保活（等登录回调），
    // 光 return 会让进程挂着不退，父进程（网关 subprocess.run）只能等到超时。
    process.exit(2);
  }
  const mod = await import(LIB + spec.mod);
  const prodMod = await import(LIB + spec.prod);
  const product = prodMod[spec.key];
  if (!product) {
    emit({ t: 'error', msg: `产品常量 ${spec.key} 在 ${spec.prod} 中不存在` });
    process.exit(2);
  }

  writeStatus({ state: 'starting', provider: PROVIDER });

  let res;
  switch (spec.kind) {
    case 'buddy': res = await runBuddy(spec, mod, product); break;
    case 'minimax': res = await runMinimax(spec, mod, product); break;
    case 'loomy': res = await runLoomy(spec, mod, product); break;
    case 'raccoon': res = await runRaccoon(spec, mod, product); break;
    case 'qoder': res = await runQoder(spec, mod, product); break;
    default: res = await runOauth(spec, mod, product); break;
  }

  const { credential, nickname, expires, refreshable } = res;
  const identity = pickIdentity(spec, credential, nickname);

  // 去重：同一身份键 → 复用旧账号的 id 与 ref
  const existing = findExisting(spec, identity);
  const tail = existing ? existing.credentialRef.slice(spec.refPrefix.length)
                        : (identity ? hash8(String(identity)) : rand8());
  const accountId = existing ? existing.id : `${PROVIDER}-${tail.toLowerCase()}`;
  const refName = existing ? existing.credentialRef : spec.refPrefix + tail;

  const finalNickname = String(nickname || (existing && existing.nickname) || accountId);

  writeCredentialRef(refName, JSON.stringify(credential), Boolean(existing));
  upsertAccount({
    id: accountId,
    provider: PROVIDER,
    nickname: finalNickname,
    enabled: existing ? existing.enabled !== false : true,
    credentialRef: refName,
    createdAt: existing ? existing.createdAt || Date.now() : Date.now(),
    refreshable: Boolean(refreshable),
    ...(expires ? { expiresAt: Number(expires) } : {}),
  });

  const done = { id: accountId, provider: PROVIDER, nickname: finalNickname, ref: refName, reused: Boolean(existing) };
  writeStatus({ state: 'done', provider: PROVIDER, account: done });
  emit({ t: 'done', account: done });
  clearInterval(keepAlive);
}

/* ────────────────── buddy ────────────────── */
async function runBuddy(spec, mod, product) {
  const { state, authUrl } = await mod.fetchAuthState(fetch, undefined, product);
  const loginUrl = mod.decorateLoginUrl(authUrl, product);
  writeStatus({ state: 'waiting', provider: PROVIDER, loginUrl, authState: state });
  emit({ t: 'loginUrl', url: loginUrl, state });

  const token = await mod.loopGetToken(state, { product });
  const account = await mod.getAccount(state, token, { product });
  // ⚠️ buildCredential / credentialExpiresAtMs 在 buddy.js，不在 buddy-oauth.js
  const cred = await import(LIB + 'buddy.js');
  const credential = cred.buildCredential(token, account);
  const nickname = account.nickname || credential.nickname || account.uid;
  const expires = cred.credentialExpiresAtMs(credential) ?? 0;
  return { credential, nickname, expires, refreshable: Boolean(credential.refresh_token) };
}

/* ────────────────── qoder ────────────────── */
async function runQoder(spec, mod, product) {
  const flow = await mod.startQoderLoginFlow({ product });
  writeStatus({ state: 'waiting', provider: PROVIDER, loginUrl: flow.loginUrl });
  emit({ t: 'loginUrl', url: flow.loginUrl });
  try {
    const res = await flow.result;
    let credential = parseMaybeJson(res.access) || res;
    let nickname = credential.nickname;
    if (!nickname) {
      try {
        const q = await import(LIB + 'qoder.js');
        const n = await q.fetchQoderUserNickname(credential, product, fetch);
        if (n) { credential = q.withQoderNickname(credential, n); nickname = n; }
      } catch { /* 昵称查不到不阻塞 */ }
    }
    const q = await import(LIB + 'qoder.js');
    return {
      credential,
      nickname,
      expires: res.expires || q.qoderCredentialExpiresAtMs(credential) || 0,
      refreshable: q.isQoderRefreshable(credential),
    };
  } finally {
    try { flow.close && flow.close(); } catch { /* ignore */ }
  }
}

/* ────────────────── loomy ────────────────── */
async function runLoomy(spec, mod, product) {
  const oauth = await import(LIB + 'loomy-oauth.js');
  const loomy = await import(LIB + 'loomy.js');
  const flow = await mod.startLoomyWechatLoginFlow({ product, fetcher: fetch });
  writeStatus({ state: 'waiting', provider: PROVIDER, loginUrl: flow.loginUrl });
  emit({ t: 'loginUrl', url: flow.loginUrl });
  try {
    const login = await flow.result; // {session, userid, phone, nickname?}
    const credential = {
      access_token: login.session,
      userid: login.userid,
      phone: login.phone || '',
      ...(login.nickname ? { nickname: login.nickname } : {}),
      expires_at: String(Date.now() + (oauth.LOOMY_SESSION_TTL_SECONDS || 1_209_600) * 1000),
    };
    const nick = login.nickname || (login.phone && login.phone.length >= 4 ? 'Loomy ' + login.phone.slice(-4) : '');
    return { credential, nickname: nick, expires: loomy.credentialExpiresAtMs(credential) || 0, refreshable: false };
  } finally {
    try { flow.close && flow.close(); } catch { /* ignore */ }
  }
}

/* ────────────────── raccoon ────────────────── */
async function runRaccoon(spec, mod, product) {
  const oauth = await import(LIB + 'raccoon-oauth.js');
  const raccoon = await import(LIB + 'raccoon.js');
  const flow = await mod.startRaccoonLoginFlow({ product, fetcher: fetch });
  writeStatus({ state: 'waiting', provider: PROVIDER, loginUrl: flow.loginUrl });
  emit({ t: 'loginUrl', url: flow.loginUrl });
  try {
    let credential = await flow.result; // 裸凭据 {access_token, refresh_token, expires_at?}
    if (!credential.user_id || !credential.nickname || !credential.phone) {
      try {
        const info = (await oauth.fetchRaccoonUserInfo(product, credential, fetch)) || {};
        if (info.userId) credential.user_id = info.userId;
        if (info.nickname) credential.nickname = info.nickname;
        if (info.officeIdentity) credential.office_identity = info.officeIdentity;
        if (info.phone) credential.phone = info.phone;
      } catch { /* 身份补齐失败不阻塞 */ }
    }
    const nickname = raccoonNickname(credential);
    const expires = raccoon.decodeJwtExpMs(credential.access_token) ?? 0;
    return { credential, nickname, expires, refreshable: raccoon.isRaccoonRefreshable(credential) };
  } finally {
    try { flow.close && flow.close(); } catch { /* ignore */ }
  }
}
/** 昵称退化顺序：昵称+手机尾号 → 昵称+user_id → 昵称 → 空（由调用方回落到账号 id） */
function raccoonNickname(c) {
  const name = c.nickname || c.name || '';
  const phone = c.phone || '';
  const uid = c.user_id || '';
  if (name && phone.length >= 4) {
    const last4 = phone.slice(-4);
    return name.includes(last4) ? name : `${name} (${last4})`;
  }
  if (name && uid) return `${name} (${uid})`;
  if (name) return name;
  if (uid) return `Raccoon ${uid}`;
  return '';
}

/* ────────────────── minimax ────────────────── */
async function runMinimax(spec, mod, product) {
  const idMod = await import(LIB + 'minimax-identity.js');
  const mm = await import(LIB + 'minimax.js');
  const auth = await mod.startMinimaxDeviceAuthorization(fetch, product);
  const loginUrl = auth.verificationUriComplete;
  writeStatus({ state: 'waiting', provider: PROVIDER, loginUrl, userCode: auth.userCode });
  emit({ t: 'loginUrl', url: loginUrl, userCode: auth.userCode });

  let forced;
  try {
    forced = await mod.fetchMinimaxForcedLoginUrl(auth, fetch, product);
  } catch { /* 兜底链接拿不到不影响 */ }
  if (forced) emit({ t: 'loginUrl', url: forced, alt: true });

  const credential = await mod.pollMinimaxDeviceToken(auth, { product, fetcher: fetch });
  let nickname = '';
  try {
    const ident = await idMod.fetchMinimaxUserIdentity(credential, fetch, product, undefined);
    if (ident) {
      if (ident.name) { credential.nickname = ident.name; nickname = ident.name; }
      if (ident.userId) credential.user_id = ident.userId;
    }
  } catch { /* 查不到不阻塞 */ }
  const expires = mm.minimaxCredentialExpiresAtMs(credential) || 0;
  return { credential, nickname, expires, refreshable: mm.isMinimaxRefreshable(credential) };
}

/* ────────────────── 通用 oauth flow（trae） ────────────────── */
async function runOauth(spec, mod, product) {
  const flow = await mod.startTraeLoginFlow({ product });
  writeStatus({ state: 'waiting', provider: PROVIDER, loginUrl: flow.loginUrl });
  emit({ t: 'loginUrl', url: flow.loginUrl });
  try {
    const res = await flow.result;
    const credential = parseMaybeJson(res.access) || res;
    const trae = await import(LIB + 'trae.js');
    const nickname = trae.traeDisplayNickname(credential, '');
    return {
      credential,
      nickname,
      expires: res.expires || trae.traeCredentialExpiresAtMs(credential) || 0,
      refreshable: trae.isTraeRefreshable(credential),
    };
  } finally {
    try { flow.close && flow.close(); } catch { /* ignore */ }
  }
}

/* ────────────────── 工具 ────────────────── */
function parseMaybeJson(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  try { return JSON.parse(v); } catch { return null; }
}

function pickIdentity(spec, credential, nickname) {
  const key = spec.idField;
  const v = credential[key];
  if (v !== undefined && v !== null && String(v).length > 0) return String(v);
  return '';
}

function findExisting(spec, identity) {
  if (!identity) return null;
  let d;
  try { d = JSON.parse(fs.readFileSync(STATE_JSON, 'utf8')); } catch { return null; }
  const accounts = Array.isArray(d.accounts) ? d.accounts : [];
  const refs = readRefs();
  for (const a of accounts) {
    if (a.provider !== PROVIDER) continue;
    const raw = refs[a.credentialRef];
    if (!raw) continue;
    const c = parseMaybeJson(raw);
    if (!c) continue;
    if (pickIdentity(spec, c, '') === identity) return a;
  }
  return null;
}

function hash8(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, '0').slice(-8);
}
function rand8() {
  return Math.random().toString(16).slice(2, 10).toUpperCase().padEnd(8, '0');
}

/**
 * 解析 .credentials.yaml 的 refs 段（YAML flow mapping）
 *   17|refs:
 *   18|  {
 *   19|    KEY: '...'
 *   20|    KEY: '...'   ← 长值折行，续行 6 空格
 *   49|  }
 * 返回 { KEY: 原始 JSON 字符串 }
 */
function readRefs() {
  let raw;
  try { raw = fs.readFileSync(CRED_YAML, 'utf8'); } catch { return {}; }
  const lines = raw.split(/\r?\n/);
  const refsAt = lines.findIndex((l) => /^refs:\s*$/.test(l));
  if (refsAt < 0) return {};
  const out = {};
  let cur = null;
  let buf = '';
  for (let i = refsAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\}\s*$/.test(line)) { if (cur) out[cur] = finishRef(buf); break; }
    const m = /^\s{4}([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (m) {
      if (cur) out[cur] = finishRef(buf);
      cur = m[1];
      buf = m[2];
    } else if (cur) {
      buf += ' ' + line.trim();
    }
  }
  return out;
}
function finishRef(s) {
  let v = String(s).trim();
  if (v.endsWith(',')) v = v.slice(0, -1).trim();
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/**
 * 往 refs 的 flow mapping 里写一项。
 * 实测结构：`refs:` → `  {` → `    KEY: '...'`（长值续行 6 空格）→ `  }`
 * 插入点 = 闭合 `  }` 之前；同时给前一项补逗号（YAML flow mapping 未尾项无逗号）。
 */
function writeCredentialRef(refName, json, overwrite) {
  // 凭据库 / refs 段缺失时自建骨架 —— DSH 没装过的机器上不应该连第一个账号都加不进来。
  let raw = '';
  try { raw = fs.readFileSync(CRED_YAML, 'utf8'); } catch { raw = ''; }
  if (!raw.trim()) {
    raw = 'version: 1\nrecords: {}\nrefs:\n  {\n  }\n';
    fs.mkdirSync(path.dirname(CRED_YAML), { recursive: true });
    fs.writeFileSync(CRED_YAML, raw, 'utf8');
  } else if (!/^refs:\s*$/.test(raw.replace(/\r\n/g, '\n'))) {
    const tail = raw.endsWith('\n') ? '' : (raw.includes('\r\n') ? '\r\n' : '\n');
    raw = raw + tail + 'refs:\n  {\n  }\n';
    fs.writeFileSync(CRED_YAML, raw, 'utf8');
  }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  const refsAt = lines.findIndex((l) => /^refs:\s*$/.test(l));
  if (refsAt < 0) throw new Error('.credentials.yaml 里找不到 refs: 段');

  // 找 flow mapping 的开放行与闭合行
  let openAt = -1;
  for (let i = refsAt + 1; i < lines.length; i++) {
    if (/^\s*\{\s*$/.test(lines[i])) { openAt = i; break; }
    if (/^\S/.test(lines[i]) && lines[i].trim() !== '') break;
  }
  if (openAt < 0) throw new Error('refs: 段不是 flow mapping（找不到 `{`）');
  let closeAt = -1;
  for (let i = openAt + 1; i < lines.length; i++) {
    if (/^\s*\}\s*$/.test(lines[i])) { closeAt = i; break; }
  }
  if (closeAt < 0) throw new Error('refs: 段的 flow mapping 没有闭合 `}`');

  const entryRe = new RegExp(`^\\s{4}${refName}:`);
  const existAt = lines.findIndex((l, i) => i > openAt && i < closeAt && entryRe.test(l));

  // 单行 JSON：JSON.stringify 已把换行转义成 \n，无需再剥
  const oneLine = typeof json === 'string' ? json : JSON.stringify(json);
  const quoted = "'" + oneLine.replace(/'/g, "''") + "'";
  const newLine = `    ${refName}: ${quoted}`;

  if (existAt >= 0) {
    if (!overwrite) throw new Error(`凭据 ${refName} 已存在`);
    // 覆盖：把该条目（含续行）整段替换
    let endAt = existAt + 1;
    while (endAt < closeAt && !/^\s{4}[A-Za-z0-9_]+:/.test(lines[endAt])) endAt++;
    const hadComma = lines[endAt - 1].trimEnd().endsWith(',');
    lines.splice(existAt, endAt - existAt, newLine + (hadComma ? ',' : ''));
  } else {
    // 新增：给当前最后一项补逗号，再插入不带逗号的新项（保持 DSH 的写法）
    let lastAt = closeAt - 1;
    while (lastAt > openAt && lines[lastAt].trim() === '') lastAt--;
    if (lastAt > openAt) {
      const t = lines[lastAt].trimEnd();
      if (!t.endsWith(',')) lines[lastAt] = t + ',';
    }
    lines.splice(closeAt, 0, newLine);
  }

  const backup = CRED_YAML + '.bak-add-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.copyFileSync(CRED_YAML, backup);
  fs.writeFileSync(CRED_YAML, lines.join(eol), 'utf8');
}

/** state.json 里插入或更新一条（同 id 视为同一个人重新登录） */
function upsertAccount(acc) {
  const d = JSON.parse(fs.readFileSync(STATE_JSON, 'utf8'));
  d.accounts = Array.isArray(d.accounts) ? d.accounts : [];
  const i = d.accounts.findIndex((a) => a.id === acc.id);
  if (i >= 0) {
    d.accounts[i] = Object.assign({}, d.accounts[i], acc);
  } else {
    d.accounts.push(acc);
  }
  const backup = STATE_JSON + '.bak-add-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.copyFileSync(STATE_JSON, backup);
  fs.writeFileSync(STATE_JSON, JSON.stringify(d, null, 2), 'utf8');
}

main().catch((e) => {
  const msg = e && e.message ? e.message : String(e);
  writeStatus({ state: 'error', provider: PROVIDER, msg });
  emit({ t: 'error', msg });
  clearInterval(keepAlive);
  process.exit(1);
});
