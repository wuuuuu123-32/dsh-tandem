// 会审后端链路的规则测试：不联网、不起 codex，只验「这次该问谁」。
// ❗2026-12-08 用户改口径：默认只走 portdan，tokenfuture 从默认链摘除。
// 这组断言就是那句话的可执行版本 —— 谁再把 tf 塞回默认链，这里立刻红。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planStages, localDay, readProviderState, writeProviderState, tfCoolingDown, CONSULT_PROVIDERS, TF_EXHAUST_TTL } from '../lib/consult.js';

let pass = 0, fail = 0;
const t = (name, actual, expect) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expect);
  if (a === e) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + '  期望=' + e + ' 实际=' + a); }
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-chain-'));

// 1) 默认：只有 portdan，问两次，不带 dailyPick（认领机制已从决策路径移除）
{
  const dir = tmp();
  const s = planStages(dir);
  t('默认 → 只有 portdan', s.map(x => x.tag), ['portdan']);
  t('默认 → 问两次', s[0].maxAttempts, 2);
  t('默认 → 不再有 dailyPick', s.some(x => x.dailyPick), false);
  t('默认 → 不产生认领文件', fs.readdirSync(dir).filter(f => f.startsWith('portdan-used-')).length, 0);
}
// 2) 同一天反复调用：形状完全不变（不再有「第二次换人打头」这回事）
{
  const dir = tmp();
  planStages(dir);
  const s = planStages(dir);
  t('当天第二次 → 仍是 portdan', s.map(x => x.tag), ['portdan']);
  t('当天第二次 → 没有 dailyPick', s.some(x => x.dailyPick), false);
}
// 3) tf 的冷却状态不再影响默认链（它已不在链上，冷却只影响显式 provider:tokenfuture）
{
  const dir = tmp();
  writeProviderState(dir, { tfExhaustedAt: Date.now() - 1000, tfExhaustedReason: 'insufficient balance' });
  t('tf 冷却中 → 默认链仍是 portdan', planStages(dir).map(x => x.tag), ['portdan']);
  t('tf 冷却中 → 冷却判定本身仍为 true', tfCoolingDown(readProviderState(dir)), true);
}
// 4) 退避到期：冷却判定翻转，但默认链不受影响
{
  const dir = tmp();
  writeProviderState(dir, { tfExhaustedAt: Date.now() - TF_EXHAUST_TTL - 1000 });
  t('tf 退避过期 → 冷却判定为 false', tfCoolingDown(readProviderState(dir)), false);
  t('tf 退避过期 → 默认链仍是 portdan', planStages(dir).map(x => x.tag), ['portdan']);
}
// 5) 跨天：昨天的记录不影响今天的形状（形状本来就与日期无关）
{
  const dir = tmp();
  writeProviderState(dir, { lastPortdanDay: '2000-01-01' });
  t('跨天 → 默认链仍是 portdan', planStages(dir).map(x => x.tag), ['portdan']);
  const dir2 = tmp();
  writeProviderState(dir2, { lastPortdanDay: localDay() });
  t('今天已用过 → 默认链仍是 portdan（不再降级）', planStages(dir2).map(x => x.tag), ['portdan']);
}
// 6) 显式 pin 与 failover 的语义（三态塌成两态，且显式不能比默认更弱）
{
  const dir = tmp();
  const pin = planStages(dir, { profile: { ...CONSULT_PROVIDERS.aisz, name: 'aisz' } });
  t('显式 pin aisz → 只有一家', pin.map(x => x.tag), ['aisz']);
  t('显式 pin → 问两次', pin[0].maxAttempts, 2);
  const pinF = planStages(dir, { profile: { ...CONSULT_PROVIDERS.portdan, name: 'portdan' }, failover: true });
  t('pin portdan + failover:true → 补 aisz', pinF.map(x => x.tag), ['portdan', 'aisz']);
  const off = planStages(dir, { failover: false });
  t('failover:false → 只问 portdan', off.map(x => x.tag), ['portdan']);
  const on = planStages(dir, { failover: true });
  t('failover:true → portdan 后补 aisz', on.map(x => x.tag), ['portdan', 'aisz']);
  t('failover:true 的备用只问一次', on[1].maxAttempts, 1);
  // ❗这条是复核反例 2 锁住的：显式钉 portdan + 要兜底，必须与不钉 + 要兜底**完全相同**，
  // 否则「说得越明确、拿到的越弱」。
  t('pin portdan + failover:true 与不 pin + failover:true 同形',
    JSON.stringify(pinF.map(x => [x.tag, x.maxAttempts])),
    JSON.stringify(on.map(x => [x.tag, x.maxAttempts])));
  const pinAiszF = planStages(dir, { profile: { ...CONSULT_PROVIDERS.aisz, name: 'aisz' }, failover: true });
  t('pin aisz + failover:true → 补 portdan（让位者不是写死 portdan）', pinAiszF.map(x => x.tag), ['aisz', 'portdan']);
}
// 7) 状态文件损坏 / 缺失不该让链路崩
{
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'provider-state.json'), '{坏 JSON');
  t('状态文件损坏 → 读到空对象', readProviderState(dir), {});
  t('状态文件损坏 → 链路仍可用', planStages(dir).length > 0, true);
  const dir2 = tmp();
  t('状态文件缺失 → 读到空对象', readProviderState(dir2), {});
}
// 8) localDay 是本地时区的 YYYY-MM-DD
{
  const d = localDay(new Date(2026, 0, 5, 23, 30).getTime());
  t('localDay 不按 UTC 切天', d, '2026-01-05');
  t('localDay 格式', /^\d{4}-\d{2}-\d{2}$/.test(localDay()), true);
}
// 9) 每家都带 baseURL（否则 codex 会回落到 config.toml 里的旧网关）
{
  t('每家都有 baseURL', Object.values(CONSULT_PROVIDERS).every(p => /^https:\/\//.test(p.baseURL || '')), true);
  t('tf 与 portdan 同模型', CONSULT_PROVIDERS.tokenfuture.model, CONSULT_PROVIDERS.portdan.model);
}
// 10) 默认链上出现的每一家都必须有凭据环境变量（否则必然 missing_env）
// ❗这条是 2026-12-08 改动的直接动机：本机没有 TOKENFUTURE_API_KEY，而默认链走它必挂。
{
  const defaultTags = planStages(tmp()).map(x => x.tag);
  t('默认链不含 tokenfuture', defaultTags.includes('tokenfuture'), false);
  t('默认链不含 aisz（备用要显式要）', defaultTags.includes('aisz'), false);
  t('默认链每家都有 envKey 声明', defaultTags.every(n => !!CONSULT_PROVIDERS[n].envKey), true);
}
console.log((fail ? 'FAILED ' : 'ALL PASS ') + pass + '/' + (pass + fail));
process.exit(fail ? 1 : 0);
