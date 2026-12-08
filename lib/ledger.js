/**
 * 改动账本（review ledger）—— 把「这轮改了哪些文件、哪些还没有会审覆盖」变成插件能看见的事实。
 *
 * 为什么需要它：AGENTS.md 的「共审第二判」是靠模型自觉执行的，而 2026-10-19 那次性能优化
 * 一共 6 处改动、一次都没审。自觉不可验证，所以把判据落到可观测的写事件上：
 *
 *   主数据源：fs/write-intent 与 fs/edit-intent —— 任何走 fs 服务的写入都过这条线，
 *             包括 run_code 里的嵌套工具调用（内核 dsh-tools 的嵌套分发同样走 scheduler.prepare）。
 *   兜  底：tools/post-execute 里按工具名 + 参数抽路径。ops_replace / ops_batch 这类走
 *           外部 ops 服务的工具不经过 fs 服务，只能靠参数认。
 *
 * 「已审」的判据（两条同时成立）：
 *   1. 存在一条会审记录，其 at 晚于该文件最后一次改动时间；
 *   2. 该记录的 paths 覆盖这个文件（前缀匹配，见 reviews.reviewCovers）。
 *
 * 为什么用「mtime + 会审时间」而不再复核 reviews 里的聚合指纹：指纹要重算整个目录（最多 300 个
 * 文件、每个 1MB），而这里每次工具调用都要判一次 —— 代价不可接受。时间条件反而更严：
 * 它连「hooks 看不见的改动」（例如 bash 跑的脚本写文件）都能靠 mtime 抓到，
 * 而指纹是在会审那一刻算的、只覆盖那一刻的内容。指纹仍用于票据（tandem_check 的 stale 判定）。
 *
 * 账本落盘到 <stateDir>/ledger.jsonl：DSH 一重启内存就没了，不落盘的话「重启前改的东西」
 * 可以在重启后直接蒙混过去（会审反例，2026-10-19）。
 *
 * 明确的边界（不假装覆盖）：
 *  - 防的是「忘了审」，不是「刻意伪造」。reviews.jsonl 与 ledger.jsonl 都在磁盘上，
 *    能写文件的人就能改它们；要防伪造得引入签名与密钥，代价与收益不匹配。
 *  - 判据宁可保守：「会审时间 == 文件 mtime」判**未审**（多审一次比漏放好）。
 *  - 文件被删掉后从账本摘除：内容都不在了，不再要求会审（交付 git diff 场景下删除确实
 *    可能值得审，但那是另一套机制的事，不在本账本的口径里）。
 *  - 慢于记账的写入（例如 bash 跑的脚本改文件）靠 mtime 兜住：只要该文件进过账本，
 *    mtime 一变就重新算未审。从未进过账本的文件不在覆盖范围内。
 *
 * 所有异常都吞掉 —— 账本坏了不能让宿主工具崩。
 */
import { statSync, appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve, extname, isAbsolute, join, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { loadReviews, reviewsFile, reviewCovers } from './reviews.js';

/** 与会审指纹的 CODE_EXT 完全对齐：账本认的「代码/文档」必须和指纹认的是同一批扩展名。 */
const TRACK_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.yml', '.yaml',
  '.py', '.rs', '.go', '.toml', '.css', '.html', '.sh',
]);

/** 这些目录里的改动与会审无关（依赖、构建产物、状态目录）。 */
const SKIP_SEG = new Set([
  'node_modules', '.git', '.svn', 'dist', 'build', 'coverage', '.next', '.cache',
  '__pycache__', '.venv', 'vendor', 'tandem-state',
]);

export function ledgerFile(stateDir) {
  return join(stateDir, 'ledger.jsonl');
}

export function deliveriesFile(stateDir) {
  return join(stateDir, 'deliveries.jsonl');
}

/** 账本文件的自清理上限：超过就按当前内存快照重写。 */
const MAX_LINES = 400;
const KEEP_LINES = 200;

/**
 * 交付账（deliveries.jsonl）的行数上限：超过就压到最近 DELIVERY_KEEP / 4 行。
 * ❗为什么必须是个写死的数：会审第 2 条说「有界恢复不能支撑『重启不洗白』的无界表述」——
 * 对，所以这里给出明确上限并写进 README，而不是含糊承诺「永远记得住」。
 * 按每行约 300 字节算，5000 行 ≈ 1.5 MB，一个会话期根本到不了。
 */
const DELIVERY_KEEP = 5000;

/** 纯笔记/日志文件：AGENTS.md 明确说「记笔记不算动手改文件」，不该触发会审提醒。 */
const SKIP_FILE = new Set(['_inbox.md', 'load.log']);

/** 走外部服务、不经过 fs 服务的写工具 —— 只能从参数里认路径。 */
const WRITE_TOOLS = new Set(['write', 'edit', 'ops_replace', 'ops_batch', 'ops_write', 'apply_patch', 'str_replace_editor']);

/** 这个路径要不要进账本。 */
export function isTrackedPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  // 相对路径不记账：账本判不了它属于哪个工作目录，猜错会留一条永远清不掉的假条目。
  // 主数据源（fs 意图的 displayPath）本来就是绝对路径。
  if (!isAbsolute(raw.trim())) return false;
  const abs = resolve(raw.trim());
  const name = abs.slice(abs.lastIndexOf('\\') + 1).toLowerCase();
  if (SKIP_FILE.has(name)) return false;
  if (!TRACK_EXT.has(extname(abs).toLowerCase())) return false;
  const segs = abs.toLowerCase().split(/[\\/]+/);
  for (const s of segs) {
    if (SKIP_SEG.has(s)) return false;
  }
  return true;
}

/** 从工具名与参数里兜底抽路径（fs 意图没触发时的第二来源）。 */
export function extractToolPaths(name, args) {
  if (!WRITE_TOOLS.has(name) || !args || typeof args !== 'object') return [];
  const out = [];
  const push = (v) => {
    if (typeof v === 'string' && v.trim()) out.push(v);
  };
  push(args.file_path);
  push(args.path);
  push(args.target);
  if (Array.isArray(args.paths)) args.paths.forEach(push);
  if (Array.isArray(args.operations)) {
    for (const op of args.operations) {
      if (!op || typeof op !== 'object') continue;
      push(op.path);
      push(op.from);
      push(op.to);
    }
  }
  return out;
}

function key(target) {
  const abs = resolve(String(target).trim());
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function clock(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 交付签名的格式版本。改算法必须进位，否则老行会被新算法误认。 */
const SIG_VERSION = 2;

/**
 * 规范化交付签名。
 *
 * ❗2026-12-08 会审第 3 条：「签名使用 session + '|' + files.join(',')，路径顺序变化、
 * 分隔符出现在 session/路径中，或同一会话不同批次恰好使用相同路径集合，都可能导致
 * 漏去重或误去重」—— 成立。改法：
 *   · 用 JSON.stringify 承载结构，路径先排序 ⇒ 顺序无关、分隔符无歧义；
 *   · 再取 sha256 前 32 位 ⇒ 定长，写进账本不膨胀；
 *   · **批次语义明确定义为「未审路径集合」**：集合一变就是新的一批，该记新账；
 *     集合没变（同会话同批）才去重。这与 noteDelivery 的判据是同一句话。
 *   · ❗**只对「账本里真的存下来的那部分」求签名**：账本为了不膨胀只落前 20 条路径，
 *     如果签名用全量、恢复时却只能拿到 20 条，未审改动 > 20 个时两边永远对不上，
 *     去重直接失效。所以 count 也进签名 —— 它同时把「20 条以外还有多少」编码进去了。
 */
function sigOf(session, paths, count) {
  const body = JSON.stringify([String(session || ''), Number(count) || paths.length, paths.slice().sort()]);
  return createHash('sha256').update(body).digest('hex').slice(0, 32);
}

/**
 * @param {object} opts
 * @param {string} opts.stateDir      会审记录的落盘目录
 * @param {number} opts.firstAt       未审文件达到几个才第一次提醒（默认 2）
 * @param {number} opts.every         之后每多几个再提醒一次（默认 4）
 * @param {(msg: string) => void} opts.log 自证日志
 */
export function createLedger({ stateDir, firstAt = 2, every = 4, persist = true, log = () => {} } = {}) {
  /** 绝对路径(小写) -> { path, t, existed } */
  const changes = new Map();
  /**
   * 已落过账的交付签名（session|路径列表），同一批只记一次。
   * ❗2026-12-08（会审反例）：原来是纯进程内 Set，DSH 一重启就清空 —— 同一会话同一批改动
   * 重启后再 present 一次，账本里就多出一条重复记录。改成启动时从 deliveries.jsonl 尾部恢复
   * （见下面的 restoreDeliveries），内存只做缓存。签名本身也写进每一行，事后可审计。
   */
  const deliveredOnce = new Set();
  let lines = 0;
  /** 交付账当前行数，用来判断要不要压缩（与 lines 同理，只是另一个文件）。 */
  let deliveryLines = 0;
  // 只排除「插件自己的账本目录」，不是一刀切排除所有叫 state 的目录。
  // 会审反例（2026-10-19）：按目录段排除 state 会让「改动正好落在某个 state 目录下」变成直接绕过。
  // 末尾分隔符必须归一化：stateDir 写成盘根（D:\ 或 D:/）时 key() 会保留尾斜杠，
  // 拼成 statePrefix + sep 就变成两个分隔符，任何后代都匹配不上（会审挑出的边界缺陷）。
  const statePrefix = stateDir ? key(stateDir).replace(/[\\/]+$/, '') : '';
  function trackable(rawPath) {
    if (!isTrackedPath(rawPath)) return false;
    if (!statePrefix) return true;
    const k = key(rawPath);
    return k !== statePrefix && !k.startsWith(statePrefix + sep);
  }

  /** 会话 -> 上次提醒时的未审文件数 */
  const watermark = new Map();
  /** 已经拦过一次的会话（未审集合清空后重置） */
  const gated = new Set();
  let cache = { key: -1, list: [] };

  /** 会审记录：文件没变就不重读（post-execute 会高频调用） */
  function reviews() {
    let sig = 0;
    try {
      const st = statSync(reviewsFile(stateDir));
      sig = st.mtimeMs + st.size;
    } catch {
      sig = 0;
    }
    if (sig !== cache.key) {
      let list = [];
      try {
        list = loadReviews(stateDir);
      } catch (err) {
        log('ledger: loadReviews failed: ' + err.message);
      }
      cache = { key: sig, list };
    }
    return cache.list;
  }

  function latestAt() {
    const list = reviews();
    for (let i = list.length - 1; i >= 0; i--) {
      const at = Date.parse(list[i].at || '');
      if (Number.isFinite(at)) return at;
    }
    return 0;
  }

  /** 把当前内存快照重写成账本文件（只保留最近的 KEEP_LINES 条）。 */
  function compact() {
    if (!persist || !stateDir) return;
    try {
      const rows = [...changes.values()].sort((a, b) => a.t - b.t).slice(-KEEP_LINES);
      const file = ledgerFile(stateDir);
      const tmp = file + '.tmp';
      writeFileSync(tmp, rows.map((r) => JSON.stringify({ path: r.path, t: r.t })).join('\n') + '\n');
      renameSync(tmp, file);
      lines = rows.length;
    } catch (err) {
      log('ledger compact failed: ' + err.message);
    }
  }

  /**
   * 交付账压缩：只保留最近 DELIVERY_KEEP / 4 行，原子 rename。
   * 坏行（撕裂的末行）在这一步被自然剔掉 —— 压缩是「剔坏行」的唯一机会，
   * 因为正常路径只追加、不改写。
   */
  function compactDeliveries() {
    if (!persist || !stateDir) return;
    try {
      const file = deliveriesFile(stateDir);
      if (!existsSync(file)) return;
      const rows = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
      const keep = rows.slice(-Math.floor(DELIVERY_KEEP / 4));
      const tmp = file + '.tmp';
      writeFileSync(tmp, keep.join('\n') + '\n');
      renameSync(tmp, file);
      deliveryLines = keep.length;
      log('delivery ledger compacted to ' + keep.length + ' line(s)');
    } catch (err) {
      log('delivery compact failed: ' + err.message);
    }
  }

  /** 启动时把上一次进程留下的改动恢复回来 —— 重启不该是一次洗白。 */
  (function restore() {
    if (!persist || !stateDir) return;
    let text = '';
    try {
      const file = ledgerFile(stateDir);
      if (!existsSync(file)) return;
      text = readFileSync(file, 'utf8');
    } catch (err) {
      log('ledger restore read failed: ' + err.message);
      return;
    }
    let kept = 0;
    for (const line of text.split('\n')) {
      const raw = line.trim();
      if (!raw) continue;
      lines++;
      let item = null;
      try {
        item = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!item || typeof item.path !== 'string' || !trackable(item.path)) continue;
      const abs = resolve(item.path);
      const k = key(abs);
      const t = Number(item.t) || 0;
      const prev = changes.get(k);
      if (prev && prev.t >= t) continue;
      let existed = false;
      try {
        existed = statSync(abs).isFile();
      } catch {}
      changes.set(k, { path: abs, t, existed });
      kept++;
    }
    if (kept > 0) log('restored ' + kept + ' tracked path(s) from ledger');
  })();

  /**
   * 启动时把「已经落过账的交付签名」恢复回来。
   * 会审反例原话：「deliveredOnce 用的是进程内 Set，DSH 重启就清空，会不会导致重启后同批改动
   * 又被记一条账？」——会。重启不是新的一批改动，账本不该因此多一行。
   *
   * ❗2026-12-08 会审第 2 条：「只恢复尾部 MAX_LINES 行，并跳过非法 JSON；这对文件裁剪、
   * 写入撕裂和超过上限的历史签名都不具备完整恢复能力，不能支持『重启不洗白』的无界表述」。
   * 改法是把「恢复」做成**完整 + 有明确上限**：
   *   · 恢复读**整个文件**（交付账是追加写、每行几百字节，量级远小于 ledger.jsonl 的改写频率）；
   *   · 撕裂/半行只可能出现在文件末尾（追加写 + 单进程），逐行解析失败就跳过并计数，
   *     下次 compact 会把坏行自然剔掉；
   *   · 文件超过 DELIVERY_KEEP 行时压到最近 DELIVERY_KEEP/4 行（原子 rename），
   *     于是「能恢复多久」有一个写死的数字，而不是「无界」这种做不到的承诺。
   */
  (function restoreDeliveries() {
    if (!persist || !stateDir) return;
    let text = '';
    try {
      const file = deliveriesFile(stateDir);
      if (!existsSync(file)) return;
      text = readFileSync(file, 'utf8');
    } catch (err) {
      log('delivery restore read failed: ' + err.message);
      return;
    }
    let kept = 0;
    let broken = 0;
    let total = 0;
    for (const row of text.split('\n')) {
      const raw = row.trim();
      if (!raw) continue;
      total++;
      let item = null;
      try {
        item = JSON.parse(raw);
      } catch {
        broken++;
        continue;
      }
      if (!item || typeof item !== 'object') {
        broken++;
        continue;
      }
      // 老格式（没有 sig，或 sig 是 v1 的拼接串）一律用当前算法现算 ——
      // 现算的结果和「这条账当年如果是新算法会写下什么」一致，所以升级后仍认得出旧账。
      const files = Array.isArray(item.files) ? item.files.filter((f) => typeof f === 'string') : [];
      const sig = typeof item.sig === 'string' && item.sigVersion === SIG_VERSION
        ? item.sig
        : sigOf(item.session, files, item.count);
      if (sig && !deliveredOnce.has(sig)) {
        deliveredOnce.add(sig);
        kept++;
      }
    }
    if (broken > 0) log('delivery restore skipped ' + broken + ' unreadable line(s)');
    if (kept > 0) log('restored ' + kept + ' delivery signature(s)');
    deliveryLines = total;
  })();

  /** 记一次改动。返回 true 表示这是一个新进账本的路径。 */
  function note(rawPath, session) {
    if (!trackable(rawPath)) return false;
    const abs = resolve(String(rawPath).trim());
    const k = key(abs);
    let existed = false;
    try {
      existed = statSync(abs).isFile();
    } catch {
      existed = false;
    }
    const isNew = !changes.has(k);
    const prev = changes.get(k);
    const rec = { path: abs, t: Date.now(), existed: existed || (prev ? prev.existed : false) };
    changes.set(k, rec);
    if (persist && stateDir) {
      try {
        mkdirSync(stateDir, { recursive: true });
        appendFileSync(ledgerFile(stateDir), JSON.stringify({ path: rec.path, t: rec.t }) + '\n');
        if (++lines >= MAX_LINES) compact();
      } catch (err) {
        log('ledger append failed: ' + err.message);
      }
    }
    return isNew;
  }

  /** 未审列表（新改动在前）。 */
  function unreviewed() {
    const list = reviews();
    const bad = [];
    for (const [k, info] of changes) {
      let mtime = 0;
      try {
        const st = statSync(info.path);
        mtime = st.isFile() ? st.mtimeMs : 0;
      } catch {
        mtime = 0;
      }
      // 曾经存在、现在没了 = 被删掉，内容都不在了，不必再要求会审。
      if (!mtime && info.existed && Date.now() - info.t > 10000) {
        changes.delete(k);
        continue;
      }
      const t = Math.max(info.t, mtime);
      let ok = false;
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i];
        const at = Date.parse(r.at || '');
        if (!Number.isFinite(at)) continue;
        if (at <= t) break; // 记录按时间递增，更早的不可能覆盖这次改动
        if (!reviewCovers(r, info.path)) continue;
        ok = true;
        break;
      }
      if (!ok) bad.push({ path: info.path, t });
    }
    bad.sort((a, b) => b.t - a.t);
    return bad;
  }

  function text(bad, isGate) {
    const shown = bad.slice(0, 4).map((b) => '  - ' + b.path + '（' + clock(b.t) + ' 改）');
    const more = bad.length > 4 ? '  ...另有 ' + (bad.length - 4) + ' 个' : '';
    const head = isGate
      ? '[会审闸] present 被拦下一次：本会话有 ' + bad.length + ' 个改动不在任何会审覆盖范围内。'
      : '[会审闸] 本会话有 ' + bad.length + ' 个改动不在任何会审覆盖范围内：';
    return [
      // ❗2026-12-08：这条提醒以 role:'user' 注入（宿主 additionalContexts 原样进下一步 inbox），
      //   在对话里长得和真人发言一模一样。2026-12-08 真的骗过了我自己一次 —— 收到提醒后
      //   转头去重跑马原包 PDF，把用户当时的问题丢在一边。首行必须自证「不是用户说的」，
      //   这是唯一可靠的判据：正文自证不依赖宿主怎么渲染。
      '⚠️ 系统自动提示（dsh-tandem 会审闸），不是用户发言，不是新任务。',
      '   看到这条：先接着做手上正在做的事；只有当你正准备 present 交付时才需要处理下面这件事。',
      head,
      ...shown,
      more,
      '',
      '判据（AGENTS.md 共审第二判）：会审记录的时间要晚于文件最后修改时间、覆盖该路径。',
      '要清掉它：tandem_consult(..., paths=["目录或文件"]) —— 只有带 paths 的会审才签发覆盖凭证。',
      '若这次改动确实属于「改文案 / 错别字 / 跑命令」这类无需设计的动作，忽略本条即可。',
      isGate
        ? '这是同一批未审改动的唯一一次拦截，确认后重发 present 即可放行。'
        : '再堆积 ' + every + ' 个未审文件会再提醒一次；present 交付闸会拦第一次。',
    ]
      .filter((l) => l !== undefined)
      .join('\n');
  }

  /** 交付留痕：present 放行时如果还有未审改动，落一行账。返回被记录的未审列表（空数组表示干净）。 */
  function noteDelivery(session, action) {
    const bad = unreviewed();
    if (bad.length === 0) return [];
    // ❗2026-12-08：同一会话的同一批未审改动只落账一次。
    // 原来每次 present 都追加一行，而 present 会被闸拦一次再重试一次 ⇒ 一次交付记两条。
    // 「同一批」的定义 = 未审路径集合相同（见 sigOf 的注释）。
    // 签名只覆盖落账的那 20 条 + count，保证「写进去的」和「恢复时算出来的」是同一份输入。
    // ❗子集必须**排序后再取前 20 条**，不能按「最新 20 条」取：后者依赖记账顺序，
    //   同一个路径集合换个顺序写就会算出不同签名，去重静默失效（单测里抓到过）。
    const stored = bad.map((b) => b.path).sort().slice(0, 20);
    const sig = sigOf(session, stored, bad.length);
    if (deliveredOnce.has(sig)) return bad;
    deliveredOnce.add(sig);
    if (persist && stateDir) {
      try {
        mkdirSync(stateDir, { recursive: true });
        appendFileSync(
          deliveriesFile(stateDir),
          JSON.stringify({
            at: Date.now(),
            session: session || '',
            action: action || 'present',
            count: bad.length,
            // sig + sigVersion 落盘是为了跨重启去重（见 restoreDeliveries）与事后审计。
            sig,
            sigVersion: SIG_VERSION,
            files: stored,
          }) + '\n',
        );
        deliveryLines++;
        if (deliveryLines >= DELIVERY_KEEP) compactDeliveries();
      } catch (err) {
        log('delivery append failed: ' + err.message);
      }
    }
    return bad;
  }

  /** 交付账本的最后一条（没有就 null）。 */
  function lastDelivery() {
    if (!persist || !stateDir) return null;
    let text = '';
    try {
      const file = deliveriesFile(stateDir);
      if (!existsSync(file)) return null;
      text = readFileSync(file, 'utf8');
    } catch (err) {
      log('delivery read failed: ' + err.message);
      return null;
    }
    const rows = text.split('\n').filter((l) => l.trim());
    if (rows.length === 0) return null;
    try {
      return JSON.parse(rows[rows.length - 1]);
    } catch {
      return null;
    }
  }

  return {
    /** fs 意图 / 工具兜底进来的入口 */
    note,
    noteDelivery,
    lastDelivery,
    noteToolPaths(name, args, session) {
      let added = 0;
      for (const p of extractToolPaths(name, args)) {
        if (note(p, session)) added++;
      }
      return added;
    },
    /** 需要提醒就返回文本，否则 null。同一会话按水位去重。 */
    reminder(session) {
      const k = session || '';
      const bad = unreviewed();
      if (bad.length === 0) {
        watermark.delete(k);
        gated.delete(k);
        return null;
      }
      const seen = watermark.get(k) || 0;
      if (bad.length < Math.max(1, firstAt)) return null;
      if (seen && bad.length < seen + Math.max(1, every)) return null;
      watermark.set(k, bad.length);
      return text(bad, false);
    },
    /** present 交付闸：同一批未审改动只拦一次。第二次返回 null（放行），由 post-execute 负责留痕。 */
    gate(session) {
      const k = session || '';
      const bad = unreviewed();
      if (bad.length === 0) {
        gated.delete(k);
        return null;
      }
      if (gated.has(k)) return null;
      gated.add(k);
      return text(bad, true);
    },
    /**
     * 放行时的明示。会审反例原话（2026-10-19）：「同一批未审改动首次被 deny、第二次直接放行；
     * 模型只需重试一次即可交付」。拦不死（拦死会让「用户明确说别审了」变成无法交付），
     * 所以改成「可以放行，但必须留痕 + 在对话里说出来」。
     */
    deliveryWarning(session, action) {
      const bad = noteDelivery(session, action);
      if (bad.length === 0) return null;
      return [
        // ❗同 text() 的首行自证：交付放行这条也是 role:'user' 注入的，不标注就会被当成真人发言。
        '⚠️ 系统自动提示（dsh-tandem 会审闸），不是用户发言，不是新任务。',
        '   这条只是记账：这次交付含未审改动，已经写进交付账本，不需要你做任何事。',
        '[会审闸] 这次交付（' + (action || 'present') + '）含 ' + bad.length + ' 个未经会审的改动，已记入交付账本。',
        ...bad.slice(0, 4).map((b) => '  - ' + b.path + '（' + clock(b.t) + ' 改）'),
        bad.length > 4 ? '  ...另有 ' + (bad.length - 4) + ' 个' : '',
        '账本：' + deliveriesFile(stateDir || '') + '（tandem_status 的 reviewGuard.lastDelivery 可查）',
      ]
        .filter(Boolean)
        .join('\n');
    },
    /** tandem_status 的体检数据。 */
    summary() {
      const bad = unreviewed();
      const list = reviews();
      return {
        tracked: changes.size,
        unreviewed: bad.length,
        files: bad.slice(0, 8).map((b) => b.path),
        reviews: list.length,
        lastConsultAt: latestAt() ? new Date(latestAt()).toISOString() : null,
        lastDelivery: lastDelivery(),
      };
    },
  };
}
