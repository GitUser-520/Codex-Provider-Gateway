// 复用 dsh-providers-hub 的 provider-credits 能力表，对 Jet Hub 全部账号执行签到/领取。
// 输出 <DSH_HOME>/jet-hub/claim-result.json（DSH_HOME 默认 ~/.dsh）
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadRefs } from './refs_lib.mjs';
import { imp } from './hub_lib.mjs';

const DSH_HOME = (process.env.DSH_HOME || join(homedir(), '.dsh')).replace(/\\/g, '/');
const STATE = DSH_HOME + '/jet-hub/state.json';
const OUT = DSH_HOME + '/jet-hub/claim-result.json';

// TRAE 的设备指纹代次由账号池托管；这里给个只读桩，缺失时内部会自生成。
const accountPool = {
  traeCheckinDeviceGenerationFor: () => undefined,
  updateTraeCheckinDeviceGeneration: () => {},
};

const { createProviderCredits, creditsOf } = await imp('provider-credits.js');
const { claimQoderDailyCheckin } = await imp('qoder-credits.js');
const qoderProduct = await imp('qoder-product.js');

const table = createProviderCredits({ accountPool });

const state = JSON.parse(readFileSync(STATE, 'utf8'));
// 同 credits_fetch.mjs：不再读已丢失的中间文件，直接取 DSH 凭据库。
const refs = loadRefs().refs;

const accounts = state.accounts || [];
const results = [];
const t0 = Date.now();
const TIMEOUT = 25000;

const withTimeout = (p) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 25s')), TIMEOUT))]);

for (const acc of accounts) {
  const provider = acc.provider;
  const base = { id: acc.id, nickname: acc.nickname, provider };
  const raw = refs[acc.credentialRef];
  if (!raw) {
    results.push({ ...base, kind: 'failed', message: '凭据缺失' });
    continue;
  }
  let credential;
  try {
    credential = JSON.parse(raw);
  } catch {
    results.push({ ...base, kind: 'failed', message: '凭据解析失败' });
    continue;
  }

  // Qoder 家族刻意不在能力表里（形态不匹配的特例）。
  if (provider === 'qoder' || provider === 'qodercn') {
    const product = provider === 'qoder' ? qoderProduct.QODER : qoderProduct.QODER_CN;
    try {
      const outcome = await withTimeout(claimQoderDailyCheckin(credential, product, fetch));
      results.push({ ...base, kind: outcome?.kind || 'unknown', message: outcome?.message || '', credit: outcome?.credit ?? 0 });
    } catch (e) {
      results.push({ ...base, kind: 'failed', message: e instanceof Error ? e.message : String(e) });
    }
    continue;
  }

  const entry = creditsOf(table, provider);
  if (!entry) {
    results.push({ ...base, kind: 'unsupported', message: '无签到接口' });
    continue;
  }
  if (typeof entry.claim !== 'function') {
    results.push({ ...base, kind: 'unsupported', message: entry.claimUnavailableReason || '无签到接口' });
    continue;
  }
  try {
    const outcome = await withTimeout(entry.claim(credential, acc, { fetcher: fetch, accountPool }));
    results.push({ ...base, kind: outcome?.kind || 'unknown', message: outcome?.message || '', credit: outcome?.credit ?? 0 });
  } catch (e) {
    results.push({ ...base, kind: 'failed', message: e instanceof Error ? e.message : String(e) });
  }
}

const summary = { claimed: 0, already: 0, unsupported: 0, failed: 0, inactive: 0 };
for (const r of results) {
  if (r.kind === 'claimed') summary.claimed++;
  else if (r.kind === 'already-claimed') summary.already++;
  else if (r.kind === 'unsupported') summary.unsupported++;
  else if (r.kind === 'inactive') summary.inactive++;
  else summary.failed++;
}

const out = { fetchedAt: new Date().toISOString(), elapsedMs: Date.now() - t0, summary, results };
writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');
console.log(JSON.stringify({ ok: true, ...summary, elapsedMs: out.elapsedMs }));
