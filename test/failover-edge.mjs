// failover 边界自测：切换标记、钉死、failover:false、显式 provider 强制切换
// 用 cmd.exe 当「假 codex」：它见到 exec 这种参数只会报错退出 1，几百毫秒就结束 ——
// 失败快，才能在几秒内把「主端两败 + 备用也败」这类组合全跑完（真上游一次要 20 到 50 秒）。
import { runConsult } from '../lib/consult.js';
import fs from 'node:fs';

const stateDir = 'C:/Users/123/.dsh/tandem-state/_failover-edge';
// ❗每轮都从干净状态开始：v0.7.0 起会审链路读 stateDir 里的认领锁，
// 残留的 portdan-day-*.lock 会让「当天第二次」的链（tf 打头）混进断言。
fs.rmSync(stateDir, { recursive: true, force: true });
const cfg = {
  codexCommand: 'C:/Windows/System32/cmd.exe',
  model: 'gpt-6.1-sol',
  stateDir,
  workRoots: ['D:/dsh/work'],
  maxParallel: 3,
  taskTimeoutMs: 900000,
};
const Q = '这是自动化测试用的自包含问题：判断这句话是否有边界缺陷——「所有请求都应在 30 秒内返回，否则算失败」。只做判断，不写文件。';
const brief = (tag, r, expect) => {
  const log = (r.attemptsLog || []).map(a => ({ p: a.provider, ok: a.ok, r: a.reason }));
  const got = { ok: r.ok, reason: r.reason, failoverFrom: r.failoverFrom, attempts: r.attempts, stoppedBy: r.stoppedBy, log };
  const bad = [];
  // e4：attempts 必须等于「真的启动过进程」的条数 —— notStarted 的不算，且不许两者对不上。
  const started = (r.attemptsLog || []).filter(a => a.started !== false).length;
  if (!(r.attemptsLog || []).some(a => a.started === false) && got.attempts !== started) {
    bad.push('attempts(' + got.attempts + ') 与真正启动的条数(' + started + ') 不一致');
  }
  if (expect.attempts !== undefined && got.attempts !== expect.attempts) bad.push('attempts 应为 ' + expect.attempts);
  if (expect.failoverFrom !== undefined && (got.failoverFrom || null) !== expect.failoverFrom) bad.push('failoverFrom 应为 ' + String(expect.failoverFrom));
  if (expect.ok !== undefined && got.ok !== expect.ok) bad.push('ok 应为 ' + expect.ok);
  console.log((bad.length ? 'FAIL ' : 'ok   ') + tag + ' ' + JSON.stringify(got) + (bad.length ? '  << ' + bad.join('; ') : ''));
  return bad.length === 0;
};

const out = [];
try {
  // E1：默认（不指定 provider、不传 failover）→ 只问 portdan 两次，不换后端
  // ❗2026-12-08 用户改口径：「以后默认 gpt 会审走 portdan 渠道，不再用别的」。
  // 原来是 portdan×2 + tokenfuture×2 + aisz×1 = 5 次，现在固定 2 次且 failoverFrom 为 null。
  out.push(brief('E1_default_chain', await runConsult({ mode: 'review', question: Q, config: cfg }), { attempts: 2, failoverFrom: null, ok: false }));
  // E2：failover:false → 与默认完全一致（三态塌成两态）
  out.push(brief('E2_failover_off', await runConsult({ mode: 'review', question: Q, config: cfg, failover: false }), { attempts: 2, failoverFrom: null, ok: false }));
  // E2b：failover:true → 默认链补一次 aisz
  out.push(brief('E2b_failover_on', await runConsult({ mode: 'review', question: Q, config: cfg, failover: true }), { attempts: 3, failoverFrom: 'portdan', ok: false }));
  // E3：显式 provider 视为钉死
  out.push(brief('E3_pinned', await runConsult({ mode: 'review', question: Q, config: cfg, provider: 'portdan' }), { attempts: 2, failoverFrom: null, ok: false }));
  // E4：显式 provider + failover:true → 说明里承诺的「强制打开」必须真的打开
  out.push(brief('E4_pinned_forced', await runConsult({ mode: 'review', question: Q, config: cfg, provider: 'portdan', failover: true }), { attempts: 3, failoverFrom: 'portdan', ok: false }));
  // E5：显式 aisz + failover:true → 让位者应当记 aisz，而不是写死 portdan
  out.push(brief('E5_pinned_aisz_forced', await runConsult({ mode: 'review', question: Q, config: cfg, provider: 'aisz', failover: true }), { attempts: 3, failoverFrom: 'aisz', ok: false }));
} catch (e) {
  console.log('FAIL 抛出异常 ' + e.message);
  out.push(false);
}
console.log(out.every(Boolean) ? 'EDGE ALL PASS' : 'EDGE HAS FAILURES');
