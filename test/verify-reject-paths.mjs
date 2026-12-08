// 拒绝分支全量 schema 核对（2026-12-08，按会审意见补）。
//
// 为什么单独一个文件：`verify-schema-match.mjs` 只覆盖了「额度用满」那一条拒绝路径，
// 而会审反例指出 —— 只要有一条拒绝分支返回了 schema 没声明的字段，或 required 字段给了 null，
// 宿主就会把这次调用判成 invalid output，**那条本该最有用的提示就被吞掉**，调用方只看到
// `missing required property`，还以为上游超时。2026-12-08 的 budget 分支就是这么坏的。
//
// 判据：每条拒绝分支都必须 ① 返回 ok:false ② 顶层键全在 schema 里 ③ 逐字段类型合 schema。
// 用法：node test/verify-reject-paths.mjs   （不需要 Codex，不真的发请求）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-reject-'));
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

let pass = 0;
const bad = [];
const ok = (name, cond, detail = '') => { if (cond) pass++; else bad.push(name + (detail ? ' → ' + detail : '')); };

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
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
    for (const [k, sub] of Object.entries(schema.properties)) {
      if (sub && sub.required && value[k] === undefined) errs.push(`${where}.${k}: required 但缺失`);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => validateShape(v, schema.items, `${where}[${i}]`, errs));
}

/**
 * 逐层核对 additionalProperties:false。
 * 只在该 schema 节点真的声明了 properties 时才判「未声明字段」——
 * 写成 additionalProperties:true 或干脆没写的节点（比如 details 这种自由对象）跳过。
 */
function checkAdditional(value, schema, where, errs) {
  if (!schema || typeof schema !== 'object') return;
  if (value && typeof value === 'object' && !Array.isArray(value) && schema.properties) {
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!(k in schema.properties)) errs.push(`${where}.${k}: additionalProperties:false 但返回了这个字段`);
      }
    }
    for (const [k, sub] of Object.entries(schema.properties)) {
      if (value[k] !== undefined) checkAdditional(value[k], sub, `${where}.${k}`, errs);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => checkAdditional(v, schema.items, `${where}[${i}]`, errs));
}

/** 调一次，断言 ok:false 且整体合 schema。 */
async function rejectCase(label, toolName, args, execName) {
  const tool = tools.get(toolName);
  if (!tool) return ok(label + ' 工具已注册', false);
  const exec = { agent: { session: 's:reject-probe' }, meta: { cwd: root }, name: execName || toolName };
  let v;
  try { v = await tool.execute(args, exec); } catch (e) {
    return ok(label + ' 不抛错', false, String(e && e.message));
  }
  // ❗tandem_delegate 的 ok 是「成功几个任务」的整数（schema: type integer），不是布尔 ——
  // 全部被拒时它是 0。别把「ok 必须是 false」当通用判据，那会把正常返回判成失败。
  const isReject = v && (v.ok === false || v.ok === 0);
  ok(label + ' 是拒绝返回', isReject, JSON.stringify(v).slice(0, 160));
  const props = (tool.output.schema && tool.output.schema.properties) || {};
  // ❗additionalProperties 必须真的断言，不能只断言「键在 properties 里」。
  // 会审反例（2026-12-08）：「未明确断言 additionalProperties，可能漏掉 schema 允许范围外的返回字段」。
  // 两处都要查：顶层 schema 自己写了 additionalProperties:false，嵌套对象（如 rework / budget）
  // 也可能写了 —— 只查顶层等于放过嵌套。
  const extra = Object.keys(v || {}).filter(k => !props[k]);
  ok(label + ' 顶层键全在 schema 里', extra.length === 0, '未声明: ' + extra.join(','));
  const apErrs = [];
  checkAdditional(v, tool.output.schema, toolName, apErrs);
  ok(label + ' 没有 schema 未声明的字段（additionalProperties）', apErrs.length === 0, apErrs.slice(0, 3).join(' | '));
  const errs = [];
  for (const k of Object.keys(v || {})) if (props[k]) validateShape(v[k], props[k], `${toolName}.${k}`, errs);
  ok(label + ' 字段类型合 schema', errs.length === 0, errs.slice(0, 3).join(' | '));
}

// ① consult：非法 mode
await rejectCase('consult 非法 mode', 'tandem_consult', { mode: 'nope', phase: 'design', question: 'x' });
// ② consult：非法 provider
await rejectCase('consult 非法 provider', 'tandem_consult', { mode: 'review', phase: 'design', question: 'x', provider: 'nope' });
// ③ consult：judges 与 provider 冲突
await rejectCase('consult judges+provider 冲突', 'tandem_consult', { mode: 'review', phase: 'design', question: 'x', judges: ['portdan'], provider: 'portdan' });
// ④ consult：judges 与 dual 冲突
await rejectCase('consult judges+dual 冲突', 'tandem_consult', { mode: 'review', phase: 'design', question: 'x', judges: ['portdan'], dual: true });
// ⑤ consult：judges 与 failover 冲突
await rejectCase('consult judges+failover 冲突', 'tandem_consult', { mode: 'review', phase: 'design', question: 'x', judges: ['portdan'], failover: true });
// ⑥ consult：judges 全是空白
await rejectCase('consult judges 全空白', 'tandem_consult', { mode: 'review', phase: 'design', question: 'x', judges: ['  '] });
// ⑦ consult：非法 phase（bad-phase 分支，rework.phase 曾是 null 的那个坑）
await rejectCase('consult 非法 phase', 'tandem_consult', { mode: 'review', phase: 'nope', question: 'x' });
// ⑧ consult：同一轮重复同一阶段（phase-used / same-as-last）
await rejectCase('consult 重复 design', 'tandem_consult', { mode: 'review', phase: 'design', question: '第二条，应当被同一轮额度拦下。' });
// ⑨ delegate：缺 acceptance
await rejectCase('delegate 缺 acceptance', 'tandem_delegate', { tasks: [{ id: 'x', dir: root, prompt: 'p', timeoutMs: 10000 }] });
// ⑩ delegate：目录不在允许根
await rejectCase('delegate 目录越界', 'tandem_delegate', { tasks: [{ id: 'x', dir: path.join(root, '..'), prompt: 'p', timeoutMs: 10000, acceptance: 'a' }] });
// ⑪ check：既无 taskId 也无 dir
await rejectCase('check 缺 taskId/dir', 'tandem_check', { checks: [{ cmd: 'echo hi' }] });
// ⑫ check：taskId 不存在
await rejectCase('check taskId 不存在', 'tandem_check', { taskId: 'nope', checks: [{ cmd: 'echo hi' }] });
// ⑬ reject：taskId 不存在
await rejectCase('reject taskId 不存在', 'tandem_reject', { taskId: 'nope' });
// ⑭ reject：缺 taskId
await rejectCase('reject 缺 taskId', 'tandem_reject', {});

console.log(`拒绝分支核对：通过 ${pass} / 失败 ${bad.length}`);
for (const b of bad) console.log('  ✘ ' + b);
fs.rmSync(root, { recursive: true, force: true });
process.exit(bad.length ? 1 : 0);
