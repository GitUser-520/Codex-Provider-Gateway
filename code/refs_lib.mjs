// 凭据库读取器：直接从 DSH 的 .credentials.yaml 里抠 refs 段。
//
// 历史：credits_fetch.mjs / claim_fetch.mjs 原本读 Codex工程/_refs.json，
// 那个文件是当初一次性脚本导出的，后来丢了 → 两个脚本一开跑就 ENOENT 崩掉，
// credits.json 从 2026-11-13 04:11 起再没更新过（面板上 minimax 两个账号余额一直是「无」）。
// 现在改成每次现读 DSH 的凭据库，不再依赖任何中间文件。
//
// .credentials.yaml 的结构：
//   version: 1
//   records: ...
//   refs:
//     {
//       MINIMAX_ACCOUNT_86412C3B: '{"access_token":"...","refresh_token":"..."}',
//       QODER_ACCOUNT_C1978B31: '{"...":"...",
//       Kong"}',                                    ← 值里带换行
//       ...
//     }
// refs 段是 YAML **flow mapping**，而且部分条目的单引号字符串里含真实换行
// （qoder 的 nickname「Q\n      Kong」、buddy 的超长凭据）——所以不能按行抠，
// 必须按「KEY: ' ... '」做字符级扫描，跨行也能收。
import { readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DSH_HOME = (process.env.DSH_HOME || join(homedir(), '.dsh')).replace(/\\/g, '/');

const CANDIDATES = [
  join(DSH_HOME, '.credentials.yaml'),
  join(DSH_HOME, 'dsh-config-manager', 'vault', '.credentials.yaml'),
];

// 从 flow mapping 里扫出 KEY: 'value' 对。
// 规则：定位到 `refs:` 之后的第一个 `{`，逐字符走；
//   遇到 `ALNUM_:` 形式的键，后面必须紧跟空白 + 单引号，才认作一条；
//   值里 `''` 是转义的 `'`，单个 `'` 结束该值。

// ★ YAML flow scalar 的「行折叠」——2026-11-14 踩到的真坑。
//
// 单引号标量在 YAML 里是**可以跨行**的，而且跨行时**换行不是字面换行**：
// 一个换行折叠成一个空格，续行开头的缩进被剥掉；连续 N 个空行折叠成 N-1 个换行。
//
// 现场证据（DSH 把长凭据按 ~80 列硬折过）：
//   QODER_ACCOUNT_C1978B31: '{"...","nickname":"Q
//         Kong"}'
// 扫出来若保留 `\n      `，`JSON.parse` 就报
//   Bad control character in string literal in JSON at position 326
// 于是 qoder 一个账号查询失败，而 buddy 那三个 3,300 字符的凭据同样被折行，
// 三个一起「查询返回空」。当时误判成「上游返回空」，真因就在这一行折叠。
//
// 折叠后 qoder 的 nickname 变成 "Q Kong"、buddy 的 base64 接成完整串，两者都能解析。
function foldBreaks(s) {
  // 只在「换行 + 后续缩进」处折叠；值内不会出现合法的裸换行（JSON 里必须是 \n 转义）。
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s[i] !== '\n' && s[i] !== '\r') { out += s[i]; i++; continue; }
    // 数这一段的换行数（\r\n 算一个）
    let breaks = 0;
    while (i < n && (s[i] === '\n' || s[i] === '\r')) {
      if (s[i] === '\r' && s[i + 1] === '\n') i++;
      breaks++; i++;
    }
    // 剥掉续行开头的空白（含制表符）
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
    // 末尾的换行已在调用侧被单引号截断，不会走到这里
    out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1);
  }
  return out;
}

function parseRefs(text) {
  const at = text.indexOf('refs:');
  if (at < 0) return {};
  const open = text.indexOf('{', at);
  if (open < 0) return {};
  const out = {};
  let i = open + 1;
  const n = text.length;
  while (i < n) {
    // 跳空白与逗号
    while (i < n && /[\s,]/.test(text[i])) i++;
    if (i >= n || text[i] === '}') break;
    // 读键
    let k = '';
    while (i < n && /[A-Za-z0-9_]/.test(text[i])) { k += text[i]; i++; }
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
    if (text[i] !== ':') {
      // 不是键值对，跳到下一个逗号
      while (i < n && text[i] !== ',' && text[i] !== '}') i++;
      continue;
    }
    i++;
    while (i < n && /\s/.test(text[i])) i++;
    if (text[i] !== "'") {
      while (i < n && text[i] !== ',' && text[i] !== '}') i++;
      continue;
    }
    i++; // 开头的 '
    let v = '';
    while (i < n) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") { v += "'"; i += 2; continue; }
        i++; // 收尾的 '
        break;
      }
      v += text[i];
      i++;
    }
    if (k) out[k] = foldBreaks(v);
  }
  return out;
}

export function loadRefs() {
  const refs = {};
  const used = [];
  for (const p of CANDIDATES) {
    if (!existsSync(p)) continue;
    let text;
    try { text = readFileSync(p, 'utf8'); } catch { continue; }
    const got = parseRefs(text);
    const n = Object.keys(got).length;
    if (!n) continue;
    for (const k of Object.keys(got)) if (!(k in refs)) refs[k] = got[k];
    used.push(`${p} (${n})`);
  }
  if (!used.length) throw new Error('没有找到可用的 .credentials.yaml');
  return { refs, used };
}

// 把某条 ref 改写回去（token 刷新后要落库，否则下次又用旧 token）。
// 用同样的扫描器定位该键的值区间，只替换那一段字节，其余原样保留。
export function saveRef(key, value) {
  const p = CANDIDATES[0];
  if (!existsSync(p)) return false;
  const text = readFileSync(p, 'utf8');
  const at = text.indexOf('refs:');
  if (at < 0) return false;
  const open = text.indexOf('{', at);
  if (open < 0) return false;
  let i = open + 1;
  const n = text.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(text[i])) i++;
    if (i >= n || text[i] === '}') break;
    let k = '';
    while (i < n && /[A-Za-z0-9_]/.test(text[i])) { k += text[i]; i++; }
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
    if (text[i] !== ':') {
      while (i < n && text[i] !== ',' && text[i] !== '}') i++;
      continue;
    }
    i++;
    while (i < n && /\s/.test(text[i])) i++;
    if (text[i] !== "'") {
      while (i < n && text[i] !== ',' && text[i] !== '}') i++;
      continue;
    }
    const vStart = i + 1;
    i++;
    let vEnd = -1;
    while (i < n) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") { i += 2; continue; }
        vEnd = i;
        i++;
        break;
      }
      i++;
    }
    if (k === key && vEnd > vStart) {
      const body = String(value).replaceAll("'", "''");
      const next = text.slice(0, vStart) + body + text.slice(vEnd);
      const tmp = p + '.tmp';
      writeFileSync(tmp, next, 'utf8');
      renameSync(tmp, p);
      return true;
    }
  }
  return false;
}
