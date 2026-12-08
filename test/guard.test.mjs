/**
 * 会审闸的自测：不依赖 DSH 运行时，用假 ctx 把三个 hook 拉起来逐个触发。
 * 跑法：node test/guard.test.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync, utimesSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { apply } from '../index.js';
import { createLedger, isTrackedPath, extractToolPaths } from '../lib/ledger.js';

let pass = 0, fail = 0;
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra ? '  <<' + extra + '>>' : '')); }
};

const root = mkdtempSync(join(tmpdir(), 'guard-'));
const stateDir = join(root, 'state');
mkdirSync(stateDir, { recursive: true });
mkdirSync(join(root, 'src'), { recursive: true });
const A = join(root, 'src', 'a.js');
const B = join(root, 'src', 'b.js');
const C = join(root, 'src', 'c.md');
writeFileSync(A, 'a1'); writeFileSync(B, 'b1'); writeFileSync(C, 'c1');
writeFileSync(join(stateDir, 'reviews.jsonl'), '');
const later = (ms) => new Date(Date.now() + ms).toISOString();
const review = (id, at, paths, dir = stateDir) => {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'reviews.jsonl'), JSON.stringify({ reviewId: id, at, paths, fingerprint: 'x' }) + '\n');
};

console.log('— 纯函数 —');
ok(isTrackedPath(A) === true, '源码文件进账本');
ok(isTrackedPath(join(root, 'x')) === false, '无扩展名不进账本');
ok(isTrackedPath('src/a.js') === false, '相对路径不记账（避免猜错工作目录）');
ok(isTrackedPath(join(root, 'node_modules', 'x', 'a.js')) === false, 'node_modules 不记账');
ok(isTrackedPath(join(root, '_inbox.md')) === false, '_inbox.md 是笔记，不记账');
ok(extractToolPaths('write', { file_path: A }).length === 1, 'write 抽到 file_path');
ok(extractToolPaths('ops_batch', { operations: [{ path: A }, { from: B, to: C }] }).length === 3, 'ops_batch 抽到 operations');
ok(extractToolPaths('read', { file_path: A }).length === 0, '非写工具不抽路径');

console.log('— 账本判定 —');
{
  const led = createLedger({ stateDir, firstAt: 2, every: 4, persist: false });
  led.note(A, 's1'); led.note(B, 's1'); led.note(C, 's1');
  ok(led.summary().unreviewed === 3, '3 个未审');
  const r1 = led.reminder('s1');
  ok(typeof r1 === 'string' && r1.includes(A), '达到阈值注入提醒，且带文件路径');
  ok(led.reminder('s1') === null, '同一水位不重复提醒');
  const g1 = led.gate('s1');
  ok(typeof g1 === 'string' && g1.includes('present'), 'present 闸给出拦截文案');
  ok(led.gate('s1') === null, '同一批未审改动只拦一次');
  review('rv-1', later(60000), [A]);
  ok(led.summary().unreviewed === 2, 'A 被「晚于改动」的会审覆盖后清账');
  ok(led.gate('s2') !== null, '另一个会话独立记账/独立拦');
  ok(led.reminder('s1') === null, '2 个未审仍未到下一次水位');
}
console.log('— 会审时间必须晚于改动 —');
{
  const led = createLedger({ stateDir, firstAt: 1, every: 1, persist: false });
  led.note(B, 's1');
  ok(led.summary().unreviewed >= 1, '旧会审不能清掉本次改动（B 的会审记录在改动之前）');
}
console.log('— 改动后再审才算数 —');
{
  // 会审记录的时间戳必须单调递增（真实写入永远是），这里按 now+120s 排在前一条之后。
  const led = createLedger({ stateDir, firstAt: 99, every: 99, persist: false });
  const B2 = join(root, 'src', 'b2.js');
  writeFileSync(B2, 'b2-1');
  led.note(B2, 's1');
  review('rv-2', later(120000), [B2]);
  ok(led.summary().unreviewed === 0, '先改后审：改动时间早于会审时间 → 已覆盖');
  const t = new Date(Date.now() + 180000);
  utimesSync(B2, t, t);   // 会审之后文件又被写过（mtime 越过会审时间）
  ok(led.summary().unreviewed === 1, '会审之后文件再被写入 → 重新变未审');
}
console.log('— 删除的文件不再要求会审 —');
{
  const led = createLedger({ stateDir, firstAt: 99, every: 99, persist: false });
  const D = join(root, 'src', 'd.js');
  writeFileSync(D, 'd1');
  led.note(D, 's1');
  ok(led.summary().unreviewed === 1, 'D 未审');
  rmSync(D);
  const realNow = Date.now;
  Date.now = () => realNow() + 20000;   // 模拟 20 秒后
  ok(led.summary().unreviewed === 0, '文件被删掉后从账本摘除');
  Date.now = realNow;
}

console.log('— 插件挂钩（假 ctx 触发三个 hook）—');
{
  // 独立 stateDir：账本会落盘，共用目录会让这一块捡到前面块留下的未审改动。
  const stateDir2 = join(root, 'state2');
  mkdirSync(stateDir2, { recursive: true });
  const registered = [];
  // 一个事件名可以挂多个钩子（会审闸 + 求援都挂 tools/post-execute）—— 用数组存，
  // 否则后注册者会把先注册的覆盖掉，测出来的是假象。
  const handlers = new Map();
  const ctx = {
    tools: { register: (tool) => { registered.push(tool); return () => {}; } },
    on: (name, fn, opts) => {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push({ fn, opts });
      return () => {};
    },
  };
  const hookAt = (name, i = 0) => (handlers.get(name) || [])[i]?.fn;
  const hookOpts = (name, i = 0) => (handlers.get(name) || [])[i]?.opts;
  // 多个同名钩子串成 waterfall：先注册的在外层，最后看到下游结果（与 DSH 的叠加顺序一致）。
  const chain = (name, exec, result = { kind: 'ok' }) => {
    const list = handlers.get(name) || [];
    let next = () => Promise.resolve(result);
    for (let i = list.length - 1; i >= 0; i--) {
      const fn = list[i].fn;
      const inner = next;
      next = () => fn(exec, {}, inner);
    }
    return next();
  };
  // ❗这里显式传 reviewGuardNotice:'always'：默认已改成 delivery-only（2026-12-08），
  // 下面这组用例验的是「老行为」本身（任意工具返回后插一条提醒），所以必须把模式写死。
  const dispose = apply(ctx, { stateDir: stateDir2, configFile: join(root, 'no-such.json'), reviewGuard: true, reviewGuardFirst: 2, reviewGuardEvery: 4, reviewGuardNotice: 'always' });
  ok(typeof dispose === 'function', 'apply 返回 dispose');
  ok(registered.length === 5, '注册了 5 个工具', String(registered.length));
  ok(handlers.has('fs/write-intent') && hookOpts('fs/write-intent')?.prepend === true, 'fs/write-intent 以 prepend 注册');
  ok(handlers.has('fs/edit-intent'), 'fs/edit-intent 已注册');
  ok(handlers.has('tools/post-execute') && handlers.has('tools/pre-execute'), '工具前后钩子已注册');

  const session = { agent: { session: 'sess-1' } };
  const E1 = join(root, 'src', 'e1.js');
  const E2 = join(root, 'src', 'e2.js');
  writeFileSync(E1, 'x'); writeFileSync(E2, 'y');
  const intent = hookAt('fs/write-intent');
  let nextCalled = 0;
  const nextFn = () => { nextCalled++; return Promise.resolve({ kind: 'createIfAbsent' }); };
  const intentResult = await intent({ targetKey: 'k', displayPath: E1 }, session, nextFn);
  ok(nextCalled === 1 && intentResult.kind === 'createIfAbsent', 'fs 意图放行并原样返回下游决策');
  await intent({ targetKey: 'k', displayPath: E2 }, session, nextFn);

  const post = (exec, result) => chain('tools/post-execute', exec, result);
  const downstream = await post({ name: 'write', arguments: {}, agent: { session: 'sess-1' } });
  const injected = downstream.additionalContexts?.[0];
  ok(!!injected && injected.role === 'user', '提醒以 user 消息注入');
  ok(injected?.source?.kind === 'dsh-tandem' && injected.source.form === 'notice', 'source.kind/form 正确（不会被当成真人消息）');
  ok(typeof injected?.id === 'string' && injected.id.length > 0, '消息带 id');
  ok(injected?.content?.[0]?.text?.includes('E1'.replace('E1', 'e1.js')) || injected?.content?.[0]?.text?.includes('e1.js'), '提醒里点了名');

  const pre = hookAt('tools/pre-execute');
  const deny = await pre({ name: 'present', arguments: {}, agent: { session: 'sess-1' } }, () => Promise.resolve({ kind: 'allow' }));
  ok(deny.kind === 'deny' && typeof deny.reason === 'string' && deny.reason.includes('present'), 'present 首次被拦');
  ok(deny.info?.code === 'REVIEW_REQUIRED', '拦截带机器可读 code');
  const again = await pre({ name: 'present', arguments: {}, agent: { session: 'sess-1' } }, () => Promise.resolve({ kind: 'allow' }));
  ok(again.kind === 'allow', '同批第二次放行（不死循环）');
  const other = await pre({ name: 'read', arguments: { file_path: A }, agent: { session: 'sess-1' } }, () => Promise.resolve({ kind: 'allow' }));
  ok(other.kind === 'allow', '其它工具完全不受影响');

  // 放行不能是沉默的：第二次 present 之后必须往对话里说明「这次交付含未审改动」
  const presentPost = await post({ name: 'present', arguments: {}, agent: { session: 'sess-1' } });
  const presentNote = presentPost.additionalContexts?.[0]?.content?.[0]?.text || '';
  ok(presentNote.includes('未经会审'), 'present 放行时明示「含未审改动」', presentNote.slice(0, 60));
  ok(presentNote.includes('e1.js') || presentNote.includes('E1'), '明示里带了具体路径');

  // 会审覆盖 E1/E2 之后，闸自动解除
  review('rv-3', later(300000), [join(root, 'src')], stateDir2);
  const post2 = await post({ name: 'write', arguments: {}, agent: { session: 'sess-1' } });
  ok(!post2.additionalContexts, '覆盖之后不再提醒');

  // ❗2026-12-08 新增：默认模式（delivery-only）下，非交付工具一律不插话。
  // 这条提醒以 role:'user' 注入，长得和真人发言一样 —— 2026-12-08 真的骗过了 agent 一次
  // （收到提醒后转头去重跑别的项目，把用户当时的问题丢在一边）。默认必须闭嘴，只在交付时说话。
  {
    const stateDir6 = join(root, 'state6');
    const reg2 = [];
    // ❗必须用数组 + waterfall：一个事件名挂两个钩子（会审闸 + 求援），Map 单值会被后者覆盖，
    // 于是 postFn 拿到的是求援钩子 —— 2026-12-08 这里就假绿过一次（「不插话」根本没测到会审闸）。
    const handlers2 = new Map();
    const ctx2 = {
      tools: { register: t => { reg2.push(t); return () => {}; } },
      on: (name, fn, opts) => {
        if (!handlers2.has(name)) handlers2.set(name, []);
        handlers2.get(name).push({ fn, opts });
        return () => {};
      },
    };
    const chain2 = (name, exec, result = { kind: 'ok' }) => {
      const list = handlers2.get(name) || [];
      let next = () => Promise.resolve(result);
      for (let i = list.length - 1; i >= 0; i--) {
        const fn = list[i].fn;
        const inner = next;
        next = () => fn(exec, {}, inner);
      }
      return next();
    };
    apply(ctx2, { stateDir: stateDir6, configFile: join(root, 'no-such.json'), reviewGuard: true, reviewGuardFirst: 1, reviewGuardEvery: 1 });
    const f1 = join(root, 'other', 'g1.js');
    mkdirSync(join(root, 'other'), { recursive: true });
    writeFileSync(f1, 'g');
    await chain2('fs/write-intent', { targetKey: 'k', displayPath: f1 }, { kind: 'createIfAbsent' });
    const r = await chain2('tools/post-execute', { name: 'write', arguments: {}, agent: { session: 'sess-6' } });
    ok(!r.additionalContexts || r.additionalContexts.length === 0, '默认模式下普通工具返回不插话（不再冒充用户发言）');
    // 默认（off）连交付也不注入 —— 会审第二次否决了「加前缀自证」：role 固定 'user'，标注不解决问题。
    // 交付这件事改由「拦一次 + 落账」承担，不靠往对话里塞话。
    const d = await chain2('tools/pre-execute', { name: 'present', arguments: {}, agent: { session: 'sess-6' } }, { kind: 'allow' });
    ok(d.kind === 'deny', '默认模式下 present 照样被拦一次（闸的价值在 deny）');
    ok((d.reason || '').includes('会审') && (d.reason || '').includes('改动'), 'deny 的 reason 里写明未审改动', (d.reason || '').slice(0, 40));
    const p2 = await chain2('tools/post-execute', { name: 'present', arguments: {}, agent: { session: 'sess-6' } });
    ok(!p2.additionalContexts || p2.additionalContexts.length === 0, '默认模式下交付也不注入任何消息');
    // 但留痕必须还在：不注入 ≠ 不记账
    const delivFile = join(stateDir6, 'deliveries.jsonl');
    const delivText = existsSync(delivFile) ? readFileSync(delivFile, 'utf8').trim() : '';
    ok(delivText.length > 0, '交付留痕仍写进 deliveries.jsonl（不注入也要落账）', delivText.slice(0, 60));
    // 同一批再 present 一次不许重复记账（进程内去重）
    const p3 = await chain2('tools/post-execute', { name: 'present', arguments: {}, agent: { session: 'sess-6' } });
    const delivText2 = readFileSync(delivFile, 'utf8').trim();
    ok(delivText2 === delivText, '同批第二次 present 不重复记账', String(delivText2.split('\n').length) + ' 行');

    // 显式开 delivery-only 时才注入，且首行必须自证（这条文案留给愿意开的人）
    const stateDir7 = join(root, 'state7');
    const handlers3 = new Map();
    const ctx3 = {
      tools: { register: t => { registered.push(t); return () => {}; } },
      on: (name, fn, opts) => {
        if (!handlers3.has(name)) handlers3.set(name, []);
        handlers3.get(name).push({ fn, opts });
        return () => {};
      },
    };
    const chain3 = (name, exec, result = { kind: 'ok' }) => {
      const list = handlers3.get(name) || [];
      let next = () => Promise.resolve(result);
      for (let i = list.length - 1; i >= 0; i--) {
        const fn = list[i].fn;
        const inner = next;
        next = () => fn(exec, {}, inner);
      }
      return next();
    };
    apply(ctx3, { stateDir: stateDir7, configFile: join(root, 'no-such.json'), reviewGuard: true, reviewGuardFirst: 1, reviewGuardEvery: 1, reviewGuardNotice: 'delivery-only' });
    const f2 = join(root, 'other', 'g2.js');
    writeFileSync(f2, 'g');
    await chain3('fs/write-intent', { targetKey: 'k', displayPath: f2 }, { kind: 'createIfAbsent' });
    await chain3('tools/pre-execute', { name: 'present', arguments: {}, agent: { session: 'sess-7' } }, { kind: 'allow' });
    const p4 = await chain3('tools/post-execute', { name: 'present', arguments: {}, agent: { session: 'sess-7' } });
    const note2 = p4.additionalContexts?.[0]?.content?.[0]?.text || '';
    ok(note2.includes('未经会审'), 'delivery-only 模式下交付明示未审改动', note2.slice(0, 50));
    ok(note2.startsWith('⚠️ 系统自动提示'), 'delivery-only 模式下首行自证「不是用户发言」', note2.slice(0, 40));
  }

  const statusTool = registered.find(t => t.name === 'tandem_status');
  const status = await statusTool.execute({});
  ok(status.reviewGuard && status.reviewGuard.enabled === true, 'tandem_status 暴露 reviewGuard');
  ok(status.reviewGuard.unreviewed === 0, '状态下未审为 0', JSON.stringify(status.reviewGuard));
  dispose();
}

console.log('— 会审反例①：不调用 present 直接结束，未审改动去哪了 —');
{
  // 反例原话：「Agent 未调用 present 而直接结束最终回复时，有未审改动可能完全没有提醒。」
  // 这是真的 —— present 本来就不是唯一交付路径（README 早就写了这条边界）。
  // 但「没提醒」不等于「没记录」：未审改动留在账本里，tandem_status 随时可查，
  // 下一轮任何一次 present 仍会拦。这里断言的是这个兜底，而不是假装覆盖了不经过 present 的交付。
  const stateDir8 = join(root, 'state8');
  const handlers8 = new Map();
  const reg8 = [];
  const ctx8 = {
    tools: { register: t => { reg8.push(t); return () => {}; } },
    on: (name, fn, opts) => {
      if (!handlers8.has(name)) handlers8.set(name, []);
      handlers8.get(name).push({ fn, opts });
      return () => {};
    },
  };
  const chain8 = (name, exec, result = { kind: 'ok' }) => {
    const list = handlers8.get(name) || [];
    let next = () => Promise.resolve(result);
    for (let i = list.length - 1; i >= 0; i--) {
      const fn = list[i].fn;
      const inner = next;
      next = () => fn(exec, {}, inner);
    }
    return next();
  };
  apply(ctx8, { stateDir: stateDir8, configFile: join(root, 'no-such.json'), reviewGuard: true, reviewGuardFirst: 1, reviewGuardEvery: 1 });
  const f8 = join(root, 'quiet', 'q1.js');
  mkdirSync(join(root, 'quiet'), { recursive: true });
  writeFileSync(f8, 'q');
  await chain8('fs/write-intent', { targetKey: 'k', displayPath: f8 }, { kind: 'createIfAbsent' });
  // 一次普通工具返回：默认什么都不注入（这就是「静默」的窗口）
  const r8 = await chain8('tools/post-execute', { name: 'write', arguments: {}, agent: { session: 'sess-8' } });
  ok(!r8.additionalContexts || r8.additionalContexts.length === 0, '普通工具返回确实静默（已知窗口，不是 bug）');
  // 但账本没丢：tandem_status 仍然数得到
  const st8 = reg8.find(t => t.name === 'tandem_status');
  const s8 = await st8.execute({});
  ok(s8.reviewGuard.unreviewed >= 1, '静默但账本仍在：status 能看到未审改动', String(s8.reviewGuard.unreviewed));
  // 下一轮交付仍然拦得住 —— 这是「静默窗口」的唯一兜底
  const d8 = await chain8('tools/pre-execute', { name: 'present', arguments: {}, agent: { session: 'sess-8' } }, { kind: 'allow' });
  ok(d8.kind === 'deny', '静默窗口之后，present 仍被拦一次', JSON.stringify(d8).slice(0, 60));
}
console.log('— state 目录：只排除自己的账本目录 —');
{
  // 会审反例：一刀切排除所有 state 目录 = 改动落在这种目录下就不记账，直接绕过。
  const stateDir5 = join(root, 'state5');
  const inState = join(root, 'proj', 'state', 'config.js');
  const ownLedger = join(stateDir5, 'probe.js');
  mkdirSync(join(root, 'proj', 'state'), { recursive: true });
  writeFileSync(inState, 'x');
  ok(isTrackedPath(inState) === true, '别的 state 目录里的源码仍算可跟踪');
  const led = createLedger({ stateDir: stateDir5, firstAt: 1, every: 1 });
  ok(led.note(inState, 's1') === true, '别的 state 目录里的改动照常记账');
  ok(led.note(ownLedger, 's1') === false, '账本自己所在的目录不记账（不会自己记自己）');

  // 会审反例：stateDir 末尾带分隔符（极端情况是盘根 D:\）时，拼出的前缀会带两个分隔符而永远匹配不上
  const led2 = createLedger({ stateDir: stateDir5 + sep, firstAt: 1, every: 1 });
  ok(led2.note(ownLedger, 's1') === false, 'stateDir 带尾部分隔符时仍正确排除自己的目录');
}

console.log('— 账本落盘：DSH 重启不洗白 —');
{
  const stateDir3 = join(root, 'state3');
  const F1 = join(root, 'src', 'f1.js');
  writeFileSync(F1, 'f1');
  const led1 = createLedger({ stateDir: stateDir3, firstAt: 1, every: 1 });
  led1.note(F1, 's1');
  ok(led1.summary().unreviewed === 1, '记账后未审 1');
  const led2 = createLedger({ stateDir: stateDir3, firstAt: 1, every: 1 });   // 模拟 DSH 重启
  ok(led2.summary().tracked === 1, '重启后账本恢复（不再清零）', JSON.stringify(led2.summary()));
  ok(led2.summary().unreviewed === 1, '重启前未审的改动，重启后仍然未审');
  ok(led2.gate('s9') !== null, '重启后 present 闸照样拦得住');
  review('rv-4', later(60000), [F1], stateDir3);
  ok(led2.summary().unreviewed === 0, '会审覆盖后清账');
  const led3 = createLedger({ stateDir: stateDir3, firstAt: 1, every: 1 });
  ok(led3.summary().unreviewed === 0, '重启后仍认那次会审');
}

console.log('— 交付留痕：放行不沉默 —');
{
  const stateDir4 = join(root, 'state4');
  const G1 = join(root, 'src', 'g1.js');
  writeFileSync(G1, 'g1');
  const led = createLedger({ stateDir: stateDir4, firstAt: 1, every: 1 });
  led.note(G1, 's1');
  ok(led.gate('s1') !== null, 'present 首次被拦');
  ok(led.gate('s1') === null, '同批第二次放行');
  const warn = led.deliveryWarning('s1', 'present');
  ok(typeof warn === 'string' && warn.includes('未经会审'), '放行时给出留痕文案');
  const rec = led.lastDelivery();
  ok(rec && rec.count === 1, '交付账本记了一条');
  ok(rec && rec.files[0] === G1, '账本里落了具体路径');
  ok(led.summary().lastDelivery && led.summary().lastDelivery.count === 1, 'tandem_status 能读到交付账');
  const led2 = createLedger({ stateDir: stateDir4, firstAt: 1, every: 1 });
  ok(led2.lastDelivery() && led2.lastDelivery().count === 1, '重启后交付账仍可查');
  // ❗会审反例③：deliveredOnce 是进程内 Set，重启就清空 —— 同一批改动重启后再 present 会不会多记一条？
  // 现在 restoreDeliveries 会从 deliveries.jsonl 恢复签名，所以不该多记。这一条就是它的验收。
  const beforeLines = readFileSync(join(stateDir4, 'deliveries.jsonl'), 'utf8').trim().split('\n').length;
  const warn2 = led2.deliveryWarning('s1', 'present');
  const afterLines = readFileSync(join(stateDir4, 'deliveries.jsonl'), 'utf8').trim().split('\n').length;
  ok(afterLines === beforeLines, '重启后同会话同批再 present 不重复记账', beforeLines + ' -> ' + afterLines);
  ok(typeof warn2 === 'string' && warn2.includes('未经会审'), '重启后仍给出留痕文案（只是不重复落账）');
  // 不同会话必须各自落账 —— 去重键里带 session，不能把别人的交付吞掉
  const warn3 = led2.deliveryWarning('s2', 'present');
  const afterLines2 = readFileSync(join(stateDir4, 'deliveries.jsonl'), 'utf8').trim().split('\n').length;
  ok(afterLines2 === afterLines + 1, '不同会话各自落账（去重键含 session）', String(warn3 && warn3.slice(0, 30)));
  review('rv-5', later(60000), [G1], stateDir4);
  ok(led.deliveryWarning('s1', 'present') === null, '没有未审改动时不落账');
}

console.log('— 交付账恢复：规范化签名 / 坏行 / 超过 20 条 —');
{
  // 会审第三轮否决②③的验收：签名必须与路径顺序无关、坏行不能中断恢复、
  // 未审改动超过 20 个时重启后仍能去重（这条正是「签名用全量、账本只存 20 条」的漏洞）。
  const stateDir9 = join(root, 'state9');
  const dir9 = join(root, 'many');
  mkdirSync(dir9, { recursive: true });
  const many = [];
  for (let i = 0; i < 25; i++) {
    const f = join(dir9, 'm' + i + '.js');
    writeFileSync(f, 'x');
    many.push(f);
  }
  const led = createLedger({ stateDir: stateDir9, firstAt: 99, every: 99 });
  for (const f of many) led.note(f, 's9');
  ok(led.summary().unreviewed === 25, '25 个未审（超过账本存的 20 条）');
  led.deliveryWarning('s9', 'present');
  const file9 = join(stateDir9, 'deliveries.jsonl');
  const row9 = JSON.parse(readFileSync(file9, 'utf8').trim().split('\n').pop());
  ok(Array.isArray(row9.files) && row9.files.length === 20, '账本只落前 20 条路径', String(row9.files && row9.files.length));
  ok(row9.count === 25, 'count 记的是全量 25');
  ok(row9.sigVersion === 2, '签名带版本号（改算法必须进位）');

  // 重启：用同样 25 个未审路径算签名，必须命中 —— 这是「签名覆盖写进去的那 20 条 + count」的验收
  const led2 = createLedger({ stateDir: stateDir9, firstAt: 99, every: 99 });
  const before = readFileSync(file9, 'utf8').trim().split('\n').length;
  led2.deliveryWarning('s9', 'present');
  const after = readFileSync(file9, 'utf8').trim().split('\n').length;
  ok(after === before, '超过 20 条时重启后仍不重复记账（修复前这条会 FAIL）', before + ' -> ' + after);

  // 坏行（撕裂的末行）不能中断恢复：写一行半截 JSON 再重启
  appendFileSync(file9, '{"at":1,"session":"s9","files":["x');
  const led3 = createLedger({ stateDir: stateDir9, firstAt: 99, every: 99 });
  const before3 = readFileSync(file9, 'utf8').trim().split('\n').length;
  led3.deliveryWarning('s9', 'present');
  const after3 = readFileSync(file9, 'utf8').trim().split('\n').length;
  ok(after3 === before3, '文件末尾有半行坏 JSON 时，恢复不中断、去重仍生效', before3 + ' -> ' + after3);

  // 路径顺序无关：把同一批路径倒序记一次，签名应命中（不新增行）
  const led4 = createLedger({ stateDir: join(root, 'state9b'), firstAt: 99, every: 99 });
  for (const f of [...many].reverse()) led4.note(f, 's9');
  led4.deliveryWarning('s9', 'present');
  const rowB = JSON.parse(readFileSync(join(root, 'state9b', 'deliveries.jsonl'), 'utf8').trim().split('\n').pop());
  ok(rowB.files.slice().sort().join(',') === row9.files.slice().sort().join(','), '倒序记账得到同一批路径集合');
  ok(rowB.sig === row9.sig, '路径顺序不影响签名（排序后再算）', rowB.sig.slice(0, 8) + ' vs ' + row9.sig.slice(0, 8));
}

rmSync(root, { recursive: true, force: true });
console.log('');
console.log(fail === 0 ? 'ALL PASS (' + pass + ')' : pass + ' pass / ' + fail + ' FAIL');
process.exit(fail === 0 ? 0 : 1);