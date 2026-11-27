// 统一解析 dsh-providers-hub 的 lib 目录。
//
// 为什么要这一层：Codex 侧的三个脚本（credits_fetch / claim_fetch / add_account）
// 原来都把路径写死成 DSH 安装位置，导致「Codex 更新后还得 DSH 在旁边」。
// 现在优先用本目录 _vendor 下自带的一份（24.7 MB，从 DSH 的 asar 里按依赖闭包提取），
// _vendor 不存在才退回 DSH 的 profile 目录。
//
// 注意：_vendor 是快照，DSH 升级后它不会跟着变。这是有意的 —— 目标是 Codex 不依赖 DSH 进程，
// 代价是厂商协议变更时要重新生成 _vendor（脚本见 _vendor2.js / _copy_hub.js）。
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));

const VENDOR = join(HERE, '_vendor', 'node_modules', 'dsh-providers-hub', 'lib');
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const DSH = join(DSH_HOME, 'profiles', 'desktop', 'node_modules',
  'dsh-providers-hub', 'lib').replace(/\\/g, '/');

/** 纯文件系统路径，末尾不带斜杠，供 pathToFileURL 或拼文件名用 */
export const LIB_DIR = existsSync(VENDOR) ? VENDOR : DSH;
/** file:// URL，末尾带斜杠，可直接 `import(LIB + 'xxx.js')` */
export const LIB = pathToFileURL(LIB_DIR).href + '/';
/** 用的是哪一份，便于日志里显示 */
export const LIB_SOURCE = existsSync(VENDOR) ? 'vendor' : 'dsh';

export const imp = (f) => import(pathToFileURL(join(LIB_DIR, f)).href);
