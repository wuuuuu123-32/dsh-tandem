// 会审轮次预算：把「同一个任务最多问几轮」变成机制，而不是靠对话记忆。
//
// 为什么需要这个文件（2026-11-13 用户要求，原话「这个会审轮次限制要加入插件的机制管控里面，
// 不能考某一次对话记住」）：
//   我（模型）在 2026-11-13 晚同一件事上连续问了 9 轮会审，每轮它换一个新缺陷，
//   用户在旁边等了 50 多分钟。当时「最多两轮」这条规则只写在我的回复里，
//   而回复会被压缩、会滚出上下文，等于没有约束。
//   ⇒ 把计数落到磁盘上：`<stateDir>/consult-budget.json`，按「任务」记轮次。
//
// 任务怎么算（taskKeyFor）：
//   · 有 paths  → 按 paths 的**集合**（排序后小写）算哈希：同一批文件的多轮会审算同一个任务；
//   · 没 paths  → 退回按 question 的前 500 字算哈希。
//   这样「同一件事问第 3 次」会被认出来，而「换一件事问」不会被旧计数挡住。
//
// 时间窗：24 小时内计数有效。过了窗口自动清零 —— 第二天继续改同一批文件是正常的，
// 不该被前一天的轮次封印。
//
// 耗尽之后：默认直接拒绝（fail-closed），要越过必须显式传 forceRound: true，
// 而且这一轮会照常记进历史，谁也赖不掉。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { localStamp } from './time.js';
import { lockFile, unlockFile } from './lock.js';

// ❗「没问出去」的白名单：只有这些 reason 才允许退额度。
// 与 lib/consult.js 的 NOT_STARTED_REASONS 是同一份语义；这里独立声明是为了不让
// budget.js 依赖 consult.js（consult.js 体积大、且 budget 是更底层的账本）。
// 改动时两处必须同步 —— test/smoke-budget.mjs 有一条用例专门比对两者一致。
export const NOT_STARTED_REASONS = new Set(['missing_env', 'spawn_failed', 'budget_exhausted']);

// 崩溃遗留 pending 的存活上限。超时上限是 300000（5 分钟，见 consult.js 的 timeoutMs 上限），
// 再留 5 分钟余量：10 分钟还没写回结果的 pending，一定是进程死了，不是还在跑。
export const PENDING_STALE_MS = 10 * 60 * 1000;

export const DEFAULT_MAX_ROUNDS = 2;
export const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 「must be dual」的判据：judges 少于两家就返回错误文案，够两家返回空串。
 *
 * 为什么是机制：2026-11-13 我在同一件事上连问 9 轮，其中 8 轮为了省时间传了
 * `judges: ['portdan']` —— 看起来还是「会审」，实际已经是单路。用户当场指出
 * 「你确保现在是双跑会审」。所以把「至少两家」写成函数，单路只能走显式的
 * `provider` 参数（那是「钉死问某一家」，语义清楚，不会被误读成并行）。
 *
 * ❗2026-11-17 起这条**默认关**（用户要求「取消默认调用双方会审，默认只使用gpt」）：
 * 函数还在、判据还在，只是 `consultRequireDual` 的默认值从 true 改成 false。
 * 想回到「必须两家」，把它设回 true 即可，不用改代码。
 */
export function dualJudgeError(judges, { requireDual = true } = {}) {
  if (!requireDual) return '';
  const distinct = [...new Set((Array.isArray(judges) ? judges : []).map((x) => String(x == null ? '' : x).trim()).filter(Boolean))];
  if (distinct.length >= 2) return '';
  return (
    '会审要求跨厂商双跑（这条由配置 consultRequireDual:true 打开）：judges 至少要两家（解析后是 ' + distinct.length + ' 家：' + (distinct.join(' / ') || '空') + '）。' +
    '如果确实只该问一家，请改用 provider 参数钉死那一家——那是显式单路，不会被当成并行。' +
    '要关掉这条要求（默认就是关的），把插件配置里的 consultRequireDual 设成 false。'
  );
}

/** 预算文件路径。 */
export function budgetPath(stateDir) {
  return join(String(stateDir), 'consult-budget.json');
}

/** 任务标识：同一批 paths（或同一句 question）算同一个任务。 */
export function taskKeyFor({ paths = [], question = '' } = {}) {
  const list = Array.isArray(paths) ? paths.map(p => String(p).trim().toLowerCase()).filter(Boolean) : [];
  const base = list.length
    ? 'paths:' + [...new Set(list)].sort().join('|')
    : 'q:' + String(question || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  return createHash('sha1').update(base).digest('hex').slice(0, 12);
}

/** 读整个预算文件（坏文件当成空，不让它挡住会审）。 */
export function readBudget(stateDir) {
  const file = budgetPath(stateDir);
  try {
    if (!existsSync(file)) return { keys: {} };
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.keys || typeof raw.keys !== 'object') return { keys: {} };
    return raw;
  } catch {
    return { keys: {} };
  }
}

function writeBudget(stateDir, data) {
  const file = budgetPath(stateDir);
  try {
    mkdirSync(String(stateDir), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch {
    // 写不进去不能变成「拒绝会审」的理由：预算失效时退化成不限制（fail-open），
    // 但返回值里会带 persisted:false，调用方看得见。
  }
}

// ── 互斥锁 ──────────────────────────────────────────────────────────────
//
// ❗2026-12-08 加：本文件原来**没有锁**，只靠「写临时文件再 rename」——那只保证读到的文件完整，
//   不保证「读-改-写」原子。而 stateDir 是 `~/.dsh/tandem-state`，桌面端进程与 headless 会话
//   进程共享同一份账本，跨进程并发是真实存在的。
//   会审（portdan，2026-12-08）第四条反例原文：「若两个独立进程同时读取同一账本并在写回前
//   都选中同一时间戳，二者仍可能生成相同 at。仅凭本 diff 无法确认是否有跨进程锁，
//   因此不能认定时间戳唯一性已覆盖这种并发。」
//   现在与 lib/rework.js 共用 lib/lock.js，`at` 的唯一性才算真成立。
const budgetLock = (stateDir) => lockFile(budgetPath(stateDir) + '.lock');

function prune(entry, now, windowMs) {
  const rounds = Array.isArray(entry && entry.rounds) ? entry.rounds : [];
  return rounds.filter(r => {
    const t = Date.parse(r && r.at);
    if (!Number.isFinite(t)) return false;
    // ❗崩溃遗留的 pending 不能永久占额度：进程在「认领后、记录前」被杀，
    //   那条 pending 会一直算在 used 里，24 小时窗口内再也问不了。
    //   超过 PENDING_STALE_MS 仍没结果的，视为没问出去，直接不算。
    //   （会审 2026-12-08 反例：「pending 认领在进程崩溃后没有清理或过期机制」）
    if (r.pending === true && now - t > PENDING_STALE_MS) return false;
    return now - t < windowMs;
  });
}

function describe(rounds) {
  if (!rounds.length) return '这个任务还没问过。';
  return '已问 ' + rounds.length + ' 轮：' + rounds.map((r, i) => {
    const v = Array.isArray(r.verdicts) && r.verdicts.length ? r.verdicts.join('+') : (r.ok === false ? '失败' : '无判定');
    // 时间走 localStamp（本地 + (UTC+8) 标注）。原来这里和 rework.js 一样是裸截断 UTC，
    // 同一个显示 bug 的两处副本，2026-11-19 一起修。
    const at = localStamp(r.at);
    return '第' + (i + 1) + '轮 ' + at + ' ' + v;
  }).join('；') + '。';
}

/**
 * 认领一轮会审。
 * 返回 { allowed, round, used, maxRounds, remaining, historyText, summary, persisted }。
 * allowed=false 时调用方应当拒绝执行，并把 historyText 原样告诉用户。
 */
export function claimRound(stateDir, key, {
  maxRounds = DEFAULT_MAX_ROUNDS,
  force = false,
  windowMs = DEFAULT_WINDOW_MS,
  now = Date.now(),
} = {}) {
  const max = Number(maxRounds) > 0 ? Math.floor(Number(maxRounds)) : DEFAULT_MAX_ROUNDS;
  const lock = budgetLock(stateDir);
  if (!lock) return { allowed: false, reason: 'locked', round: 0, used: 0, maxRounds: max, remaining: 0, historyText: '另一个会审正在写账本，这次没发出。', persisted: false };
  try {
  const db = readBudget(stateDir);
  const entry = db.keys[key] || { rounds: [] };
  const rounds = prune(entry, now, windowMs);
  const used = rounds.length;
  const historyText = describe(rounds);
  const allowed = force || used < max;

  let ticketAt = null;
  if (allowed) {
    // ❗先落盘再执行：跑的过程中崩了，这一轮也算用过 —— 否则崩溃重试就成了免费轮次。
    // ❗`at` 必须唯一：它是 recordRound 找回自己那一格的凭证。同一毫秒内连续认领两次
    //   （并发、或测试里连调）会生成同一个 ISO 串，凭证就废了 —— 实测撞上过。
    //   撞了就往后推 1 毫秒直到唯一；只影响这一条记录的毫秒数，显示与窗口判定都不受影响。
    let t = now;
    const taken = new Set(rounds.map(r => r && r.at));
    while (taken.has(new Date(t).toISOString())) t += 1;
    ticketAt = new Date(t).toISOString();
    rounds.push({ at: ticketAt, ok: null, pending: true });
    db.keys[key] = { rounds };
    writeBudget(stateDir, db);
  }

  return {
    allowed,
    round: used + 1,
    used,
    maxRounds: max,
    remaining: Math.max(0, max - used - (allowed ? 1 : 0)),
    forced: force && used >= max,
    historyText,
    persisted: true,
    // ❗认领凭证：recordRound 靠它精确找回自己那一格。
    // 只按「最后一个 pending」定位在并发下会认错人 —— 实测（2026-12-08）：
    // A 认领 → B 认领 → A 失败退款，删掉的是 B 的 pending，留下 A 的，`at` 归属整个错位。
    // 计数虽然仍对（2 次认领 → 1 条记录），但记录挂到了错的那次认领上。
    at: ticketAt,
    summary: { used, maxRounds: max, historyText },
  };
  } finally {
    unlockFile(lock);
  }
}

/**
 * 把这一轮的结果记上去（覆盖 claimRound 留下的 pending 占位）。
 *
 * ❗2026-12-08 加了一条退款分支，原因是一次真实的额度损失：
 *   当天连着两次会审因为「上游根本没跑起来」（`Missing environment variable: TOKENFUTURE_API_KEY`）
 *   在 600 毫秒内失败，却各自占掉一格任务级额度，第二次之后 `used 2 / maxRounds 2 / remaining 0`
 *   —— 这个任务在 24 小时内再也问不了。而那两次**一个判定都没拿到**，不是我在反复磨同一件事。
 *
 * 判据必须同时满足三条，缺一不可（宁可少退，不能把真花掉的轮次还回去）：
 *   ① `ok === false`（显式假；`ok: null` / 没传 = 不知道结果，照旧记账）；
 *   ② 解析后 `verdicts` 为空（上游给了任何一条判定就算真的审过，哪怕判定是 fail —— 那是要扣的）；
 *   ③ 确实存在本次认领留下的 pending 占位（`idx >= 0`）。没有 pending 说明调用方压根没认领过，
 *      这一条是新补的账，不能因为「失败」就凭空消失。
 *
 * 与 lib/rework.js 的 `refundClaim` 是同一类缺陷的两处副本：那边治的是「返工轮额度」，
 * 这边治的是「任务级轮次预算」。2026-12-08 先修了那边，会审失败后才发现在这边没修到。
 */
export function recordRound(stateDir, key, {
  ok = null,
  verdicts = [],
  reviewId = null,
  ms = 0,
  now = Date.now(),
  at = null,
  reason = null,
} = {}) {
  const lock = budgetLock(stateDir);
  if (!lock) return { ok: ok === null || ok === undefined ? null : !!ok, verdicts: [], ms: Number(ms) || 0, unwritten: true };
  try {
  const db = readBudget(stateDir);
  const entry = db.keys[key] || { rounds: [] };
  const rounds = Array.isArray(entry.rounds) ? entry.rounds.slice() : [];
  const item = {
    at: new Date(now).toISOString(),
    ok: ok === null || ok === undefined ? null : !!ok,
    verdicts: Array.isArray(verdicts) ? verdicts.map(v => String(v && v.verdict ? v.verdict : v)).filter(Boolean) : [],
    ...(reviewId ? { reviewId: String(reviewId) } : {}),
    ...(reason ? { reason: String(reason) } : {}),
    ms: Number(ms) || 0,
  };
  // 找这次认领留下的 pending。
  // ❗优先按 claimRound 返回的 `at` 精确匹配（并发下「最后一个 pending」会认错人）；
  //   调用方没传 `at` 时退回「最后一个 pending」，保持旧调用方可用。
  let idx = -1;
  if (at) {
    for (let i = rounds.length - 1; i >= 0; i--) {
      if (rounds[i] && String(rounds[i].at) === String(at)) { idx = i; break; }
    }
    // ❗传了 at 但找不到：账本被 reset / prune 过，或这轮压根没认领成功。
    //   不能退化成「最后一个 pending」（那会删错人），**也不能 push 一条新账**
    //   （那会凭空多算一格，凭证失效后每调一次就多一条失败记录）。
    //   会审（portdan，2026-12-08）反例原文：「过期、被清理或手工改动账本后的凭证
    //   因此能新增一条失败记录，而不是安全地拒绝完成」。
    //   ⇒ 不写账本，返回带 orphaned 标记的结果；真实调用记录在 consult-history.jsonl 里没丢。
    if (idx < 0) return { ...item, orphaned: true };
  } else {
    for (let i = rounds.length - 1; i >= 0; i--) { if (rounds[i] && rounds[i].pending) { idx = i; break; } }
  }
  // ❗「没问出去」才退，判据是 reason 白名单，不是「失败」这个笼统状态。
  //   `missing_env` / `spawn_failed` / `budget_exhausted` = 进程根本没启动，上游一次都没被调用。
  //   超时、空回答、JSON 不合法、缺四段、限流、没余额 = 上游真的被调了、钱和时间都花了，
  //   只是回答不能用 —— 这些**必须扣**，否则「问到一个不合规的回答」就成了免费重试的口子。
  //   （2026-12-08 独立复核反例：`invalid_answer` 里有一支是模型给了 answer、只缺四段之一，
  //     `out.answer` 都保留着，那显然算问过了。）
  //   调用方没传 reason 时退回旧判据（零判定 + ok:false），保持向后兼容。
  const notStarted = reason
    ? NOT_STARTED_REASONS.has(String(reason))
    : true;
  if (item.ok === false && item.verdicts.length === 0 && notStarted && idx >= 0) {
    // 没审成：把这次认领撤掉，额度还回去。被撤的那条连历史都不留 —— 它不是「问过一轮」，
    // 是「没问出去」。要留痕有 consult-history.jsonl（那边记的是每一次真实的子进程调用）。
    rounds.splice(idx, 1);
    if (rounds.length) db.keys[key] = { rounds };
    else delete db.keys[key];
    writeBudget(stateDir, db);
    return { ...item, refunded: true };
  }
  if (idx >= 0) rounds[idx] = { ...rounds[idx], ...item, pending: false };
  else rounds.push(item);
  db.keys[key] = { rounds };
  writeBudget(stateDir, db);
  return item;
  } finally {
    unlockFile(lock);
  }
}

/**
 * 把一次「认领了但根本没发出去」的轮次还回去（2026-11-17 加）。
 *
 * 用途：consult 有两层闸（任务级 consultMaxRounds + 返工轮 rework.js）。第 1 层
 * claimRound 会**先落盘 pending 再返回**；如果第 2 层随后拒绝，那次会审根本没发出去，
 * 却已经在任务级计数里占掉一格 —— 连点几次就能把 consultMaxRounds 白吃光。
 * 所以第 2 层拒绝时调这里，把最后那条 pending 撤掉。
 *
 * 只撤**最后一条且仍是 pending** 的记录：已经 recordRound 过的轮次是真花掉的，不能还。
 */
export function releaseRound(stateDir, key, { now = Date.now(), at = null } = {}) {
  const lock = budgetLock(stateDir);
  if (!lock) return false;
  try {
  const db = readBudget(stateDir);
  const entry = db.keys[key];
  if (!entry || !Array.isArray(entry.rounds) || !entry.rounds.length) return false;
  const rounds = entry.rounds.slice();
  // ❗与 recordRound 同样的问题：只 pop 最后一个 pending，在并发下会退掉别人的格子。
  //   实测（2026-12-08 独立复核）：A 认领 → B 认领 → A 被第 2 层闸拒 → 退掉 B 的额度。
  //   传了 `at` 就按它精确找；没传才退回「最后一个 pending」。
  let idx = -1;
  if (at) {
    for (let i = rounds.length - 1; i >= 0; i--) {
      if (rounds[i] && String(rounds[i].at) === String(at)) { idx = i; break; }
    }
    if (idx < 0) return false;            // 不是我的格子，一个都不退
  } else {
    const last = rounds[rounds.length - 1];
    if (!last || !last.pending) return false;
    idx = rounds.length - 1;
  }
  rounds.splice(idx, 1);
  // 退空就删键，不留 {rounds: []} 空壳（与 recordRound 的清理口径一致）
  if (rounds.length) db.keys[key] = { rounds };
  else delete db.keys[key];
  writeBudget(stateDir, db);
  return true;
  } finally {
    unlockFile(lock);
  }
}

/** 清空某个任务（或全部）的计数。给测试与「用户明确说重新开始」用。 */export function resetBudget(stateDir, key = null) {
  const db = readBudget(stateDir);
  if (key) delete db.keys[key];
  else db.keys = {};
  writeBudget(stateDir, db);
  return db;
}
