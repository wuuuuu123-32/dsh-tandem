// 跨进程互斥锁：读改写同一个 JSON 必须串行。
//
// 为什么单独抽一个文件（2026-12-08）：
//   `lib/rework.js` 早在 2026-11-17 就有锁了（portdan 反例：claim 与 record 各自无锁读改写，
//   并发会串账），但 `lib/budget.js` 一直没有 —— 它只做了「写临时文件再 rename」，
//   那只保证「读到的文件是完整的」，**不保证「读-改-写」是原子的**。
//   `stateDir` 固定是 `~/.dsh/tandem-state`，桌面端与 headless 会话是两个进程共享同一账本，
//   所以这是真实存在的窗口，不是理论问题。
//
//   会审（portdan，2026-12-08）第四条反例原文：
//     「while 检查的是本次读取到的 rounds；若两个独立进程同时读取同一账本并在写回前
//       都选中同一时间戳，二者仍可能生成相同 at。仅凭本 diff 无法确认是否有跨进程锁，
//       因此不能认定时间戳唯一性已覆盖这种并发。」
//
// 实现：O_CREAT|O_EXCL 建锁文件，进程内同步自旋；超过 staleMs 视为崩溃残留清掉。
// ❗拿不到锁 **fail-closed**（返回 null）：争锁超时还继续无锁写，等于没加锁。

import { mkdirSync, openSync, closeSync, writeFileSync, unlinkSync, statSync } from 'node:fs';

/** 等锁上限。读改写都是几十毫秒的活，1.5 秒拿不到说明真有人在长事务里。 */
export const LOCK_WAIT_MS = 1500;

/** 锁文件多久算崩溃残留。 */
export const LOCK_STALE_MS = 10000;

function sleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 忙等兜底 */ }
  }
}

/**
 * 拿锁。返回 `{ file, fd }`，拿不到返回 `null`。
 * @param {string} lockFile 锁文件绝对路径（通常 `<账本>.lock`）
 */
export function lockFile(lockFile, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const file = String(lockFile);
  const deadline = Date.now() + waitMs;
  try {
    mkdirSync(file.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
  } catch { /* ignore */ }
  for (;;) {
    try {
      const fd = openSync(file, 'wx');
      try { writeFileSync(fd, String(process.pid)); } catch { /* ignore */ }
      return { file, fd };
    } catch (e) {
      if (e && e.code !== 'EEXIST') return null;
      try {
        const st = statSync(file);
        if (Date.now() - st.mtimeMs > staleMs) { unlinkSync(file); continue; }
      } catch { /* 刚被删掉，立刻重试 */ }
      if (Date.now() > deadline) return null;
      sleep(10);
    }
  }
}

/** 放锁。传 null 是安全的（拿不到锁时调用方会原样传 null）。 */
export function unlockFile(lock) {
  if (!lock) return;
  try { closeSync(lock.fd); } catch { /* ignore */ }
  try { unlinkSync(lock.file); } catch { /* ignore */ }
}
