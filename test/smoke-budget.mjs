// 会审轮次预算的验收（2026-11-13 用户要求：轮次上限必须是机制，不能靠对话记忆）。
//
// 背景：同一天我在「dsh-tandem 0.8.0 取凭证」这一件事上连问 9 轮会审，
// 每轮对方换一个新缺陷，用户等了 50 多分钟。当时「最多两轮」只写在我自己的回复里，
// 一压缩就没了。所以这里测的不是「代码能不能跑」，而是**第 3 轮会不会被拦住**。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  claimRound,
  recordRound,
  releaseRound,
  taskKeyFor,
  readBudget,
  resetBudget,
  budgetPath,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_WINDOW_MS,
  NOT_STARTED_REASONS,
} from '../lib/budget.js';
import { NOT_STARTED_REASONS as CONSULT_NOT_STARTED } from '../lib/consult.js';

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'tandem-budget-'));
  return dir;
}

const PATHS_A = ['D:/proj/lib/consult.js', 'D:/proj/index.js'];
const PATHS_B = ['D:/proj/lib/other.js'];

test('同一个任务：第 1、2 轮放行，第 3 轮拒绝', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });

  const r1 = claimRound(dir, key, { maxRounds: 2 });
  assert.equal(r1.allowed, true, '第 1 轮应当放行');
  assert.equal(r1.round, 1);
  assert.equal(r1.remaining, 1);
  recordRound(dir, key, { ok: true, verdicts: [{ verdict: 'fail' }], ms: 50000 });

  const r2 = claimRound(dir, key, { maxRounds: 2 });
  assert.equal(r2.allowed, true, '第 2 轮应当放行');
  assert.equal(r2.round, 2);
  assert.equal(r2.remaining, 0);
  recordRound(dir, key, { ok: true, verdicts: [{ verdict: 'fail' }], ms: 60000 });

  const r3 = claimRound(dir, key, { maxRounds: 2 });
  assert.equal(r3.allowed, false, '第 3 轮必须被拦住');
  assert.match(r3.historyText, /第1轮/);
  assert.match(r3.historyText, /第2轮/);
  assert.match(r3.historyText, /fail/);
  // 被拒的那一轮不能写进计数，否则会无限膨胀
  assert.equal(readBudget(dir).keys[key].rounds.length, 2);
});

test('forceRound 能越过上限，且照样记进历史', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 1 });
  recordRound(dir, key, { ok: true, verdicts: ['pass'] });

  const blocked = claimRound(dir, key, { maxRounds: 1 });
  assert.equal(blocked.allowed, false);

  const forced = claimRound(dir, key, { maxRounds: 1, force: true });
  assert.equal(forced.allowed, true, 'force=true 时应当放行');
  assert.equal(forced.forced, true, '要标出来这一轮是越过的');
  recordRound(dir, key, { ok: false, verdicts: ['fail'] });
  assert.equal(readBudget(dir).keys[key].rounds.length, 2, '越过的轮次同样入账');
});

test('换一批 paths 是另一个任务，不共享计数', () => {
  const dir = sandbox();
  const a = taskKeyFor({ paths: PATHS_A });
  const b = taskKeyFor({ paths: PATHS_B });
  assert.notEqual(a, b);

  claimRound(dir, a, { maxRounds: 2 });
  claimRound(dir, a, { maxRounds: 2 });
  assert.equal(claimRound(dir, a, { maxRounds: 2 }).allowed, false);

  const other = claimRound(dir, b, { maxRounds: 2 });
  assert.equal(other.allowed, true, '另一个任务不该被牵连');
  assert.equal(other.round, 1);
});

test('paths 顺序不同算同一个任务（按集合而不是按数组）', () => {
  const a = taskKeyFor({ paths: ['D:/x/a.js', 'D:/x/b.js'] });
  const b = taskKeyFor({ paths: ['D:/x/b.js', 'D:/x/a.js'] });
  assert.equal(a, b);
});

test('没有 paths 时按 question 认任务', () => {
  const dir = sandbox();
  const q = '这段签发判据有没有 bug？';
  const key = taskKeyFor({ question: q });
  claimRound(dir, key, { maxRounds: 1 });
  assert.equal(claimRound(dir, key, { maxRounds: 1 }).allowed, false);
  // 同一句问法（多空格差异）仍算同一任务
  assert.equal(taskKeyFor({ question: '这段签发判据有没有  bug？' }), key);
  // 另一句是新任务
  assert.equal(claimRound(dir, taskKeyFor({ question: '换个问题' }), { maxRounds: 1 }).allowed, true);
});

test('24 小时窗口：过期后自动清零', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const t0 = Date.parse('2026-11-13T12:00:00Z');
  claimRound(dir, key, { maxRounds: 1, now: t0 });
  // ❗这里必须给一条判定：2026-12-08 起「零判定 + ok:false」会被退款（那不算问过一轮），
  // 用空 verdicts 记一条失败会让这个用例测的不再是「时间窗口」而是「退款」。
  recordRound(dir, key, { ok: false, verdicts: ['fail'], now: t0 });

  const later = claimRound(dir, key, { maxRounds: 1, now: t0 + 60 * 60 * 1000 });
  assert.equal(later.allowed, false, '一小时后仍在窗口内');

  const nextDay = claimRound(dir, key, { maxRounds: 1, now: t0 + DEFAULT_WINDOW_MS + 1000 });
  assert.equal(nextDay.allowed, true, '过了窗口应当重新可用');
  assert.equal(nextDay.round, 1);
});

test('默认值：2 轮', () => {
  assert.equal(DEFAULT_MAX_ROUNDS, 2);
});

test('recordRound 覆盖 pending 占位，不会一轮记成两条', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 3 });
  const item = recordRound(dir, key, { ok: true, verdicts: ['pass'], ms: 1234, reviewId: 'rv-abc' });
  assert.equal(item.reviewId, 'rv-abc');
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].pending, false);
  assert.deepEqual(rounds[0].verdicts, ['pass']);
  assert.equal(rounds[0].ms, 1234);
});

test('预算文件损坏时不挡会审（fail-open），并且不会把坏数据当成历史', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  writeFileSync(budgetPath(dir), '{ this is not json', 'utf8');
  const r = claimRound(dir, key, { maxRounds: 1 });
  assert.equal(r.allowed, true, '坏文件不能成为拒绝会审的理由');
  // 写回之后是可解析的
  const raw = JSON.parse(readFileSync(budgetPath(dir), 'utf8'));
  assert.equal(Array.isArray(raw.keys[key].rounds), true);
});

test('resetBudget 清空之后重新计数', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 1 });
  assert.equal(claimRound(dir, key, { maxRounds: 1 }).allowed, false);
  resetBudget(dir, key);
  assert.equal(claimRound(dir, key, { maxRounds: 1 }).allowed, true);
});

// ───────────────────────────────────────────────────────────────────────────
// 2026-12-08 加：没拿到判定的失败不占额度。
// 事故原样：两次会审都因为 `Missing environment variable: TOKENFUTURE_API_KEY`
// 在 600 毫秒内失败，却各占一格，第二次之后这个任务 24 小时内再也问不了。
// ───────────────────────────────────────────────────────────────────────────

test('上游没跑起来（零判定 + ok:false）：额度要还回来，且不留一条假历史', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });

  const r1 = claimRound(dir, key, { maxRounds: 2 });
  assert.equal(r1.allowed, true);
  const item = recordRound(dir, key, { ok: false, verdicts: [], ms: 673 });
  assert.equal(item.refunded, true, '零判定失败必须标 refunded');
  assert.equal(readBudget(dir).keys[key], undefined, '退光之后这个任务键不该留空壳');
  assert.equal(claimRound(dir, key, { maxRounds: 2 }).allowed, true, '还回来之后还能再问');
  assert.equal(claimRound(dir, key, { maxRounds: 2 }).round, 2, '第二轮的轮次号是 2 不是 3');
});

test('退款不会把「真问过」的轮次还回去（fail 判定照扣）', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 1 });
  const item = recordRound(dir, key, { ok: false, verdicts: ['fail'], ms: 8000 });
  assert.equal(item.refunded, undefined, '拿到 fail 判定就是真审过，不退');
  assert.equal(claimRound(dir, key, { maxRounds: 1 }).allowed, false, 'fail 之后仍要拦住');
});

test('ok 为 null（不知道结果）时照旧扣着，不退', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 1 });
  const item = recordRound(dir, key, { ok: null, verdicts: [], ms: 100 });
  assert.equal(item.refunded, undefined, 'ok:null 不是「失败」，是「不知道」—— 不能借这个口子免费重试');
  assert.equal(claimRound(dir, key, { maxRounds: 1 }).allowed, false);
});

test('没认领过就记一条失败：补的账不能凭空消失', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const item = recordRound(dir, key, { ok: false, verdicts: [], ms: 50 });
  assert.equal(item.refunded, undefined, '没有 pending 占位可撤，只能如实记一条');
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].ok, false);
});

test('只退最后一条 pending，不误删前一轮已结算的记录', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 3 });
  recordRound(dir, key, { ok: true, verdicts: ['pass'], ms: 9000 });
  claimRound(dir, key, { maxRounds: 3 });          // 第 2 轮认领后失败
  recordRound(dir, key, { ok: false, verdicts: [], ms: 300 });
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 1, '只剩第一轮那条');
  assert.deepEqual(rounds[0].verdicts, ['pass']);
});

// ───────────────────────────────────────────────────────────────────────────
// 2026-12-08 加（并发）：认领凭证 `at`。
// 只按「最后一个 pending」定位在并发下会认错人 —— 实测：
// A 认领 → B 认领 → A 失败退款，删掉的是 B 的 pending、留下 A 的，归属整个错位。
// ───────────────────────────────────────────────────────────────────────────

test('并发：A 退款只撤 A 那一格，B 的 pending 原样保留', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const a = claimRound(dir, key, { maxRounds: 3 });
  const b = claimRound(dir, key, { maxRounds: 3 });
  assert.ok(a.at && b.at, 'claimRound 必须回传认领凭证 at');
  assert.notEqual(a.at, b.at);

  const item = recordRound(dir, key, { ok: false, verdicts: [], ms: 673, at: a.at });
  assert.equal(item.refunded, true);
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 1, '只撤掉 A 那一条');
  assert.equal(rounds[0].at, b.at, '留下来的必须是 B 的认领，不是 A 的');
  assert.equal(rounds[0].pending, true, 'B 还没结算，仍是 pending');
});

test('传了 at 但账本里找不到：不退、不误删别人的 pending、也不凭空追加一条', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const a = claimRound(dir, key, { maxRounds: 3 });
  const b = claimRound(dir, key, { maxRounds: 3 });
  const item = recordRound(dir, key, { ok: false, verdicts: [], ms: 100, at: '1999-01-01T00:00:00.000Z' });
  assert.equal(item.refunded, undefined, '不是我留的就不退');
  // ❗2026-12-08 会审（portdan）第一条反例：凭证失效时若 push 一条新账，
  //   「过期/被清理/手工改过的凭证」每调一次就多算一格 —— 额度被自己的失效凭证吃掉。
  assert.equal(item.orphaned, true, '要如实标成「没落账」');
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 2, '不追加新账，原来两条 pending 原样不动');
  assert.ok(rounds.some(r => r.at === a.at) && rounds.some(r => r.at === b.at));
});

test('不传 at 的旧调用方仍按「最后一个 pending」工作', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 2 });
  const item = recordRound(dir, key, { ok: false, verdicts: [], ms: 50 });
  assert.equal(item.refunded, true);
  assert.equal(readBudget(dir).keys[key], undefined);
});

// ───────────────────────────────────────────────────────────────────────────
// 2026-12-08 独立复核（第二个 reviewer）指出的两处，都采纳：
//   ① releaseRound 还是旧判据（只 pop 最后一个 pending），并发下会退掉别人的格子；
//   ② 「失败」不等于「没问出去」—— invalid_answer / timeout 都是上游真的被调了、
//      钱和时间都花了，只是回答不能用。按 ok:false 一刀切退款 = 开免费重试的口子。
// ───────────────────────────────────────────────────────────────────────────

test('releaseRound 也按 at 精确匹配，不会退掉别人的 pending', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const a = claimRound(dir, key, { maxRounds: 3 });
  const b = claimRound(dir, key, { maxRounds: 3 });
  assert.equal(releaseRound(dir, key, { at: a.at }), true);
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 1, '只退 A');
  assert.equal(rounds[0].at, b.at, '留下的必须是 B');
});

test('releaseRound 传陌生 at：一个都不退', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 3 });
  claimRound(dir, key, { maxRounds: 3 });
  assert.equal(releaseRound(dir, key, { at: '1999-01-01T00:00:00.000Z' }), false);
  assert.equal(readBudget(dir).keys[key].rounds.length, 2, '别人的 pending 一条都不能动');
});

test('上游真的被调过但回答不能用（invalid_answer / timeout）：照扣，不退', () => {
  for (const reason of ['invalid_answer', 'timeout', 'empty_response', 'rate_limited', 'no_balance']) {
    const dir = sandbox();
    const key = taskKeyFor({ paths: PATHS_A });
    claimRound(dir, key, { maxRounds: 2 });
    const item = recordRound(dir, key, { ok: false, verdicts: [], reason });
    assert.equal(item.refunded, undefined, reason + ' 是「问过了但答案不能用」，必须扣');
    assert.equal(readBudget(dir).keys[key].rounds.length, 1, reason + ' 要留在账上');
  }
});

test('进程根本没启动（missing_env / spawn_failed / budget_exhausted）：退', () => {
  for (const reason of ['missing_env', 'spawn_failed', 'budget_exhausted']) {
    const dir = sandbox();
    const key = taskKeyFor({ paths: PATHS_A });
    claimRound(dir, key, { maxRounds: 2 });
    const item = recordRound(dir, key, { ok: false, verdicts: [], reason });
    assert.equal(item.refunded, true, reason + ' 上游一次都没被调用，额度该还');
    assert.equal(readBudget(dir).keys[key], undefined, reason + ' 退光后不留空壳');
  }
});

test('两处 NOT_STARTED_REASONS 必须一致（budget 与 consult 各有一份）', () => {
  assert.deepEqual([...NOT_STARTED_REASONS].sort(), [...CONSULT_NOT_STARTED].sort());
});

// ───────────────────────────────────────────────────────────────────────────
// 2026-12-08 会审（portdan，51171 ms，结论 fail）的五条反例，逐条锁成用例。
// 它否掉的不是「退款这个主意」，是「实现里还有让额度白白流走的通道」。
// ───────────────────────────────────────────────────────────────────────────

test('凭证失效（陌生 at）不追加新账：否则每调一次就多算一格', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  claimRound(dir, key, { maxRounds: 3 });
  claimRound(dir, key, { maxRounds: 3 });
  const item = recordRound(dir, key, { ok: false, verdicts: [], at: '1999-01-01T00:00:00.000Z', reason: 'timeout' });
  assert.equal(item.orphaned, true, '要如实标成「没落账」');
  assert.equal(readBudget(dir).keys[key].rounds.length, 2, '一条新账都不许追加');
});

test('崩溃遗留的 pending 超过 PENDING_STALE_MS 不再占额度', () => {
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const t0 = Date.parse('2026-12-08T00:00:00.000Z');
  claimRound(dir, key, { maxRounds: 1, now: t0 });
  assert.equal(claimRound(dir, key, { maxRounds: 1, now: t0 + 60 * 1000 }).allowed, false, '1 分钟内还在跑，占着');
  assert.equal(claimRound(dir, key, { maxRounds: 1, now: t0 + 11 * 60 * 1000 }).allowed, true, '11 分钟还没写回 = 进程死了，放行');
});

test('跨进程并发认领：8 个独立进程拿到的 at 互不相同，账本一条不丢', async () => {
  const { spawn } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const dir = sandbox();
  const key = taskKeyFor({ paths: PATHS_A });
  const libUrl = pathToFileURL(join(process.cwd(), 'lib', 'budget.js')).href;
  const worker = [
    'import { claimRound } from ' + JSON.stringify(libUrl) + ';',
    'const d = process.argv[2], k = process.argv[3];',
    'const r = claimRound(d, k, { maxRounds: 99 });',
    'console.log(JSON.stringify({ at: r.at, allowed: r.allowed }));',
  ].join('\n');
  const wf = join(dir, 'w.mjs');
  writeFileSync(wf, worker, 'utf8');
  const run = () => new Promise(res => {
    const p = spawn(process.execPath, [wf, dir, key], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', c => { out += c; });
    p.on('close', () => res(out.trim().split('\n').pop()));
  });
  const results = await Promise.all(Array.from({ length: 8 }, run));
  const ats = results.map(r => { try { return JSON.parse(r).at; } catch { return null; } }).filter(Boolean);
  assert.equal(ats.length, 8, '8 个进程都要认领成功');
  assert.equal(new Set(ats).size, 8, 'at 必须两两不同（否则 recordRound 会认错人）');
  const rounds = readBudget(dir).keys[key].rounds;
  assert.equal(rounds.length, 8, '账本一条都不能丢（丢更新就是没锁）');
  assert.equal(new Set(rounds.map(r => r.at)).size, 8);
});
