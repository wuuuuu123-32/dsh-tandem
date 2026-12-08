#!/usr/bin/env node
/**
 * 会审链的状态与预算回归（不联网、不起 Codex）。
 *
 * 钉住 2026-11-07 四轮复查出来的交错：
 *   a  预算不足时「认领了当天的资格却一个进程都没起」→ 资格必须还回去；
 *   a2 当天资格的认领必须是**一次原子创建**，不存在「谁都以为自己拿到了」的窗口；
 *   b  两个会审并发写状态，一个写日期、一个写冷却 → 不能互相覆盖、不能复活旧冷却；
 *   d  三阶段链里主端不能把预算吃光 —— 备用必须真的有机会被启动。
 */
import fs, { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runConsult, planStages, readProviderState, writeProviderState, claimPortdanDay, releasePortdanDay,
  markPortdanStarted, portdanDayPath, portdanDayUsed, portdanUsedPath, tfExhaustedPath, localDay,
} from '../lib/consult.js';

const cases = [];
const t = (name, actual, want) => cases.push({ name, actual, want });
const dirs = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'tandem-chain-')); dirs.push(d); return d; };
const cfg = d => ({ stateDir: d, workRoots: [d], codexCommand: 'no-such-codex.exe', model: 'x' });
const byProvider = (res, tag) => (res.attemptsLog || []).filter(a => a.provider === tag).length;

// ── b：拆文件后两个字段各写各的，不互相覆盖 ───────────────────────────────
{
  const d = mk();
  writeProviderState(d, { lastPortdanDay: localDay(), lastPortdanAt: 111 });
  writeProviderState(d, { tfExhaustedAt: 222, tfExhaustedReason: '没余额' });
  const s = readProviderState(d);
  t('b 先写当天记录再写冷却，当天记录还在', s.lastPortdanDay, localDay());
  t('b 冷却记录也在', s.tfExhaustedAt, 222);
  t('b 冷却原因落盘', s.tfExhaustedReason, '没余额');
  t('b 两个字段各在自己的文件里', existsSync(portdanUsedPath(d)) && existsSync(tfExhaustedPath(d)), true);
}
{
  const d = mk();
  writeProviderState(d, { tfExhaustedAt: 333 });
  writeProviderState(d, { lastPortdanDay: '2026-01-01' });
  const s = readProviderState(d);
  t('b 反序写也不丢冷却', s.tfExhaustedAt, 333);
  t('b 反序写也留下当天记录', s.lastPortdanDay, '2026-01-01');
}
{
  const d = mk();
  writeProviderState(d, { tfExhaustedAt: 444 });
  writeProviderState(d, { tfExhaustedAt: undefined });
  t('b 传 undefined 能清掉冷却', readProviderState(d).tfExhaustedAt, undefined);
}
{
  const d = mk();
  writeFileSync(join(d, 'provider-state.json'), JSON.stringify({ lastPortdanDay: '2026-02-02', tfExhaustedAt: 555 }));
  const s = readProviderState(d);
  t('b 旧单文件仍能读出当天记录', s.lastPortdanDay, '2026-02-02');
  t('b 旧单文件仍能读出冷却', s.tfExhaustedAt, 555);
}
{
  // b4：同文件的「读旧值 → 暂停 → 别人清掉 → 写回」不能复活冷却。
  const d = mk();
  writeProviderState(d, { tfExhaustedAt: 666, tfExhaustedReason: 'x' });
  writeProviderState(d, { tfExhaustedReason: '只改原因' });
  t('b4 只给原因时 at 归 null（不抄旧值）', readProviderState(d).tfExhaustedAt, undefined);
}

// ── a：planStages 不再认领「今天的资格」（2026-12-08 起默认只走 portdan，没有每天一次这回事）──
{
  const d = mk();
  const stages = planStages(d, {});
  t('a 默认链第一家是 portdan', stages[0].tag, 'portdan');
  t('a 默认链只有一家', stages.length, 1);
  t('a 不再认领 → 磁盘上没有当天文件', existsSync(portdanDayPath(d, localDay())), false);
  t('a 不再认领 → portdanDayUsed 为假', portdanDayUsed(d), false);
  t('a 不再认领 → 没有 dailyPick 标记', stages.some(x => x.dailyPick), false);
}
{
  // ❗单阶段链下 reserve=0，60s 预算（下限）足以启动 —— 这本身就是新语义：
  // 「预算不足一个都不起」在默认链上不会再发生，因为它不再为后面的后端预留。
  const d = mk();
  const res = await runConsult({ mode: 'review', question: 'x', config: cfg(d), deadlineMs: 60000 });
  t('a 单阶段链 60s 预算下会真的启动 portdan', byProvider(res, 'portdan'), 1);
  t('a 启动失败不是预算截停', res.stoppedBy === 'budget', false);
}
{
  // 显式要兜底时，预留逻辑才重新生效：2 阶段 + 60s → 主端要留 90s，主端被跳过、aisz 启动。
  const d = mk();
  const res = await runConsult({ mode: 'review', question: 'x', config: cfg(d), deadlineMs: 60000, failover: true });
  t('a failover:true 且预算不足时主端不启动', byProvider(res, 'portdan'), 0);
  t('a 预算留给了备用 aisz', byProvider(res, 'aisz'), 1);
  t('a 只启动了一家', (res.attemptsLog || []).length, 1);
}
{
  // 预算是唯一能让默认链「一个都不起」的入口：把 deadline 压到下限之下不可能，
  // 所以这里改为验证「失败会被记录、不会假装成功」。
  const d = mk();
  const res = await runConsult({ mode: 'review', question: 'x', config: cfg(d), deadlineMs: 60000 });
  t('a 起不来时 ok 为假而不是静默通过', res.ok, false);
  t('a 失败有 reason', typeof res.reason, 'string');
}

// ── d：预留按剩余阶段数放大（只有 failover:true 才有多阶段）──────────────────
{
  const d = mk();
  // 180s 预算 + 2 阶段：主端 reserve=90s，177-90=87s ≥15s → 主端会启动并吃满。
  // 这条钉住的是「预留只在真的还有下一家时才算」，不是「默认就该预留」。
  const res = await runConsult({ mode: 'review', question: 'x', config: cfg(d), deadlineMs: 180000, failover: true });
  t('d 2 阶段 180s 预算下主端会启动', byProvider(res, 'portdan'), 1);
}
// ── e：预算跳过不会死循环（能返回就是证明） ────────────────────────────────
{
  const d = mk();
  const res = await runConsult({ mode: 'review', question: 'x', config: cfg(d), deadlineMs: 60000, failover: false });
  t('e failover:false 且预算不足时也能正常返回', typeof res.ok, 'boolean');
}

// ── a2：认领是一次原子创建，没有「读到旧状态再动手」的窗口 ───────────────
{
  const d = mk();
  mkdirSync(d, { recursive: true });
  const file = portdanDayPath(d, localDay());
  writeFileSync(file, JSON.stringify({ pid: 999999, at: Date.now() }));
  t('a2 当天已被别人认领 → 不再认领', claimPortdanDay(d, localDay()), false);
  t('a2 未标 started 的认领可以归还', releasePortdanDay(d, localDay()), true);
  t('a2 归还后文件消失', existsSync(file), false);
}
{
  const d = mk();
  t('a2 自己的认领成功', claimPortdanDay(d, localDay()), true);
  t('a2 归还成功', releasePortdanDay(d, localDay()), true);
  t('a2 归还后文件消失', existsSync(portdanDayPath(d, localDay())), false);
}
{
  const d = mk();
  claimPortdanDay(d, localDay());
  markPortdanStarted(d, localDay());
  t('a2 标记 started 后文件里 started 为真', JSON.parse(fs.readFileSync(portdanDayPath(d, localDay()), 'utf8')).started, true);
  t('a2 已经真跑过就不许归还', releasePortdanDay(d, localDay()), false);
  t('a2 文件还在', existsSync(portdanDayPath(d, localDay())), true);
}
{
  const d = mk();
  const a = claimPortdanDay(d, localDay());
  const b = claimPortdanDay(d, localDay());
  t('a2 同时认领只有一个成功', [a, b], [true, false]);
}

// ── a4：跨午夜时，释放「昨天」的认领不能删掉「今天」那份 ─────────────────
{
  const d = mk();
  const yesterday = '2026-01-01';
  claimPortdanDay(d, yesterday);
  claimPortdanDay(d, localDay());
  t('a4 释放昨天的认领', releasePortdanDay(d, yesterday), true);
  t('a4 今天那份不受影响', existsSync(portdanDayPath(d, localDay())), true);
  t('a4 昨天的文件已删', existsSync(portdanDayPath(d, yesterday)), false);
}
{
  const d = mk();
  const yesterday = '2026-01-02';
  claimPortdanDay(d, yesterday);
  markPortdanStarted(d, yesterday);
  t('a4 标记也按传入的日期走（不动今天）', existsSync(portdanDayPath(d, localDay())), false);
}

// ── b2：显式清除冷却后，旧单文件不能把它复活 ───────────────────────────────
{
  const d = mk();
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'provider-state.json'), JSON.stringify({ tfExhaustedAt: 777 }));
  writeProviderState(d, { tfExhaustedAt: undefined });
  t('b2 新文件存在时旧文件的冷却不再复活', readProviderState(d).tfExhaustedAt, undefined);
}

// ── a3：当天记录不再改变链路形状（「每天一次 portdan」的规则已取消）──────────
// ❗这条原来是「当天已用过 → 换成 tokenfuture 打头」。2026-12-08 起默认链固定 portdan，
// 日期不再参与决策 —— 断言反过来钉住这一点：残留的 lastPortdanDay 不能让链路变样。
{
  const d = mk();
  writeProviderState(d, { lastPortdanDay: localDay() });
  const stages = planStages(d, {});
  t('a3 当天已用过 → 仍然 portdan 打头', stages[0].tag, 'portdan');
  t('a3 当天已用过 → 链形状不变', stages.map(x => x.tag), ['portdan']);
  t('a3 当天已用过 → 不产生认领文件', existsSync(portdanDayPath(d, localDay())), false);
}

let fails = 0;
for (const c of cases) {
  const ok = JSON.stringify(c.actual) === JSON.stringify(c.want);
  if (!ok) fails++;
  console.log((ok ? 'PASS ' : 'FAIL ') + c.name + (ok ? '' : '  期望=' + JSON.stringify(c.want) + ' 实际=' + JSON.stringify(c.actual)));
}
console.log((cases.length - fails) + '/' + cases.length);
for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
process.exit(fails ? 1 : 0);