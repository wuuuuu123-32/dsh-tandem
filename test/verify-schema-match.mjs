// 冷进程核对：每个工具实际返回的顶层键，是否都在它自己的 output.schema.properties 里。
// 为什么要有这个脚本：2026-11-17 给 tandem_status 加了 rework 段却忘了在 schema 里声明，
// 于是工具每次调用都被宿主判违规（"value.rework is not a declared property"）——
// 而源码看起来完全正常。这类错只能靠「真调一次 + 拿返回值对 schema」抓到。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-schema-'));
fs.writeFileSync(path.join(root, 'tandem.json'), '{}', 'utf8');

const tools = new Map();
apply(
  { tools: { register: t => { tools.set(t.name, t); return () => {}; } }, on: () => () => {} },
  {
    configFile: path.join(root, 'tandem.json'),
    stateDir: root,
    codexCommand: 'C:\\Windows\\System32\\where.exe',
    workRoots: [root],
    reviewGuard: false,
    autoRescue: false,
    consultMaxRounds: 5,
  },
);

let ok = 0;
const bad = [];
function check(name, cond, detail = '') {
  (cond ? ok++ : bad.push(name + (detail ? ' → ' + detail : '')));
}

const exec = { agent: { session: 's:schema-probe' }, meta: { cwd: root }, name: 'tandem_status' };

// 按 schema 校验一个值（只覆盖本项目实际用到的子集：type / properties / items）。
// ❗为什么需要它：只比对「顶层键有没有声明」是不够的。2026-11-17 真正的报错是
//   "value.rework.phase must be a string" —— 键声明了，但拒绝分支传的是 null，
//   于是拒绝路径自己变成故障，连「阶段名写错了」那句提示都返回不出去。
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v; // string / number / boolean / object
}
function validateShape(value, schema, where, errs) {
  if (!schema || typeof schema !== 'object') return;
  const t = schema.type;
  if (t) {
    const actual = typeOf(value);
    const okType = t === 'number' ? (actual === 'number' || actual === 'integer') : actual === t;
    if (!okType) { errs.push(`${where}: 声明 ${t}，实际 ${actual}（值 ${JSON.stringify(value)}）`); return; }
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && schema.properties) {
    for (const [k, sub] of Object.entries(schema.properties)) {
      if (value[k] !== undefined) validateShape(value[k], sub, `${where}.${k}`, errs);
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => validateShape(v, schema.items, `${where}[${i}]`, errs));
  }
}
async function keysAgainstSchema(toolName, callFn) {
  const tool = tools.get(toolName);
  if (!tool) { check(toolName + ' 已注册', false); return; }
  const props = tool.output.schema.properties || {};
  const declared = Object.keys(props);
  let value;
  try { value = await callFn(tool); } catch (e) { check(toolName + ' 调用不抛错', false, String(e && e.message)); return; }
  const actual = Object.keys(value || {});
  const extra = actual.filter(k => !declared.includes(k));
  check(toolName + ' 返回键全在 schema 里', extra.length === 0, extra.length ? '未声明: ' + extra.join(', ') : `${actual.length} 个键`);
  // 逐字段比类型（含嵌套）—— 「键声明了但传了 null」就是这一层抓的
  const errs = [];
  for (const k of actual) if (props[k]) validateShape(value[k], props[k], `${toolName}.${k}`, errs);
  check(toolName + ' 返回值的类型合 schema', errs.length === 0, errs.slice(0, 3).join(' | '));
}

// ① status
await keysAgainstSchema('tandem_status', t => t.execute({}, exec));

// ② consult（design：用 where.exe 冒充执行器，会以退出码 2 失败，但返回值结构才是重点）
await keysAgainstSchema('tandem_consult', t =>
  t.execute({ mode: 'review', phase: 'design', question: '结构探针：只验证返回键是否都在 schema 里。' }, exec));

// ③ consult 第二次：被 phase-used 拒，这条分支的返回值也要合 schema
await keysAgainstSchema('tandem_consult', t =>
  t.execute({ mode: 'review', phase: 'design', question: '结构探针：第二次应当被拒。' }, exec));

// ④ consult 非法 phase：bad-phase 分支
await keysAgainstSchema('tandem_consult', t =>
  t.execute({ mode: 'review', phase: 'nope', question: '结构探针：非法阶段。' }, exec));

// ⑤ delegate 缺 acceptance：拒绝分支
await keysAgainstSchema('tandem_delegate', t =>
  t.execute({ tasks: [{ id: 'x', dir: root, prompt: 'p', timeoutMs: 10000 }] }, exec));

// ⑥ check / reject 的拒绝分支（不存在的 taskId）
await keysAgainstSchema('tandem_check', t => t.execute({ taskId: 'nope', checks: [{ cmd: 'echo hi' }] }, exec));
await keysAgainstSchema('tandem_reject', t => t.execute({ taskId: 'nope' }, exec));

// ⑧ 额度用满的拒绝分支（2026-12-08 补）：这条分支以前返回的 budget 少了 round / remaining、
//    多了没声明的 historyText，宿主直接判 invalid output —— 「用满了」这句唯一的提示被吞掉，
//    调用方只看到 missing required property，还以为上游超时。必须单独覆盖。
{
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-schema-budget-'));
  fs.writeFileSync(path.join(root2, 'tandem.json'), '{}', 'utf8');
  const tools2 = new Map();
  apply(
    { tools: { register: t => { tools2.set(t.name, t); return () => {}; } }, on: () => () => {} },
    {
      configFile: path.join(root2, 'tandem.json'),
      stateDir: root2,
      codexCommand: 'C:\\Windows\\System32\\where.exe',
      workRoots: [root2],
      reviewGuard: false,
      autoRescue: false,
      consultMaxRounds: 1,
    },
  );
  const saved = new Map(tools);
  for (const [k, v] of tools2) tools.set(k, v);
  const exec2 = { agent: { session: 's:schema-budget' }, meta: { cwd: root2 }, name: 'tandem_consult' };
  const args = { mode: 'review', phase: 'design', question: '结构探针：这一条只用来把任务级额度用满，不关心回答内容，验证拒绝分支的返回结构是否合 schema。', paths: [root2] };
  // 第一轮：真的发出去（会失败，但把额度用掉）
  await keysAgainstSchema('tandem_consult', t => t.execute(args, exec2));
  // 第二轮：必然被「用满」拒绝 —— 这一条的返回值才是本用例的目标
  const tool = tools.get('tandem_consult');
  let rejected = null;
  try { rejected = await tool.execute({ ...args, phase: 'delivery', question: '结构探针：这一条应当被额度拦下，只验证拒绝分支的返回结构是否合 schema。' }, exec2); } catch (e) { check('额度拒绝分支不抛错', false, String(e && e.message)); }
  if (rejected) {
    check('额度拒绝分支返回 ok:false', rejected.ok === false);
    check('额度拒绝分支带 budget', !!rejected.budget);
    check('额度拒绝分支 budget 有 round/remaining', Number.isInteger(rejected.budget.round) && Number.isInteger(rejected.budget.remaining),
      JSON.stringify(rejected.budget));
    const props = tool.output.schema.properties.budget.properties;
    const extra = Object.keys(rejected.budget || {}).filter(k => !props[k]);
    check('额度拒绝分支 budget 键全在 schema 里', extra.length === 0, '未声明: ' + extra.join(','));
    const miss = Object.entries(props).filter(([k, s]) => s.required && rejected.budget[k] === undefined).map(([k]) => k);
    check('额度拒绝分支 budget 必需字段齐全', miss.length === 0, '缺: ' + miss.join(','));
  }
  // 恢复
  tools.clear();
  for (const [k, v] of saved) tools.set(k, v);
  fs.rmSync(root2, { recursive: true, force: true });
}

// ⑦ 静态核对：所有工具的 schema 里都不能出现「execute 会返回但 schema 没写」的已知项
const statusSchema = Object.keys(tools.get('tandem_status').output.schema.properties);
check('tandem_status schema 含 rework', statusSchema.includes('rework'), statusSchema.join(','));
const consultSchema = Object.keys(tools.get('tandem_consult').output.schema.properties);
check('tandem_consult schema 含 phase', consultSchema.includes('phase'));
check('tandem_consult schema 含 rework', consultSchema.includes('rework'));

console.log('通过 ' + ok + ' / 失败 ' + bad.length);
for (const b of bad) console.log('  ✘ ' + b);
fs.rmSync(root, { recursive: true, force: true });
process.exit(bad.length ? 1 : 0);
