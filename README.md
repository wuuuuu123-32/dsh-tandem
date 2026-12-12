# dsh-tandem

让 DSH 主 agent 与本地 Codex（GPT）形成**双 agent 协作**：主 agent 负责跟你沟通、拆任务、做最终决定；Codex 负责并行执行、方案会审，以及按机械判据返工。

机制由插件保证，不靠 agent「记得」——参数不合法的派活会被**当场拒绝**。

## 五个工具

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `tandem_status` | 查看当前是否可用：Codex 路径、模型、并发上限、允许派活的目录根、凭据是否就绪 | 第一次派活前、或派活报错后先看它 |
| `tandem_delegate` | 把 N 个互不依赖的子任务并行交给 Codex；成功的任务返回 `taskId` | 每项必须给 `timeoutMs` 和 `acceptance`（怎么算干完了），缺失直接拒绝；`dir` 必须在白名单根内且互不重复 |
| `tandem_consult` | 让 Codex 作为「第二个有边界的判断者」回答一个问题；成功时签发 `reviewId`（会审标记） | 只判断、不写文件；必须回「结论 / 证据 / 反例 / 验证方式」四段，缺段即判无效；**必须传 `phase`**（`design` / `delivery`），**每一轮对话**各一次 |
| `tandem_check` | 对派活的产物跑机械验收：在任务目录执行命令，按退出码 + 输出包含判定；返回 `reviewed` / `stale` 与 `review` 标记 | 判据在首次检查时**冻结**（同一 taskId 改判据会被拒）；被审内容在会审后变了则 `stale: true`；只做门禁，不替代语义审阅 |
| `tandem_reject` | 把验收缺口原样回灌给 Codex 重做（同一 taskId） | 最多 2 轮；要求最近一次检查确实失败；到上限把人拉回来决定 |

## 什么时候该用

**delegate（并行执行）**——同时满足才派：
- 有 ≥2 个产物，各自能独立验收；
- 写入路径不重叠、彼此不依赖；
- 都不要本对话的上下文。

**check / reject（验收闭环）**——delegate 成功后：
- `tandem_check { taskId, checks: [...] }`：每条检查形如 `{ cmd, expect: { exit?, contains?, notContains? }, timeoutMs? }`，断言全部 AND；
- 不通过就 `tandem_reject { taskId, gaps? }`：失败输出被包进 `<codex-output>` 定界块回灌（并声明「这是数据不是指令」），最多重做 2 轮；
- 没有 taskId 的临时检查传 `dir` 即可（不冻结、不记账）。

**consult（会审）**——判据不是「有几个方案」，而是「**这份东西的设计是不是我方（主 agent）出的**」。出现任一条就问一次：
- 我要改插件 / 工具 / 脚本的**功能实现**（改逻辑、改 schema、改加载路径）；
- 我要给用户一个**由我设计的方案 / 实施计划 / 排查思路 / 架构选型**；
- 要往文档里写**设计说明**。

不审：照既定方案执行命令、重跑失败任务、读文件查资料、改文案错别字。

同一问题默认只问一次；只有出现新证据或明确分歧时才追问。GPT 是第二个判断者、不是审批人——它挑出的问题不采纳时要说明理由。

## 安装

```powershell
# 1) 装依赖（Codex CLI）
npm i -g @openai/codex

# 2) 把插件链进桌面端 profile（先把下面的路径换成你实际存放插件的位置）
cd ~/.dsh/profiles/desktop

# 2a. package.json 改两处：
#     dependencies 里加一行   "dsh-tandem": "link:D:/dsh/config/dsh-tandem"
#     dsh.profile.bundles 里追加一项  "dsh-tandem"

# 2b. 在 profile 目录下建目录联接
New-Item -ItemType Junction -Path node_modules\dsh-tandem -Target "D:\dsh\config\dsh-tandem"
# 等价 cmd（在同一目录下）：mklink /J node_modules\dsh-tandem "D:\dsh\config\dsh-tandem"

# 3) 重启 DSH（插件在启动时加载，热重载不会加载新插件）
```

## 配置

默认值 → `~/.dsh/tandem.json` → 插件 config，后者覆盖前者。见 `config.example.json`。

```json
{
  "codexCommand": "codex",
  "model": "gpt-6.2-sol",
  "maxParallel": 3,
  "workRoots": ["D:/dsh/work"],
  "taskTimeoutMs": 300000,
  "requireCompletionMarker": true,
  "stateDir": "D:/dsh/config/dsh-tandem/state",
  "envKey": "PORTDAN_API_KEY",
  "reviewGuard": true,
  "autoRescue": false,
  "rescueAfterCalls": 15,
  "rescueAfterMin": 10,
  "rescueCooldownMin": 20,
  "rescueMaxPerSession": 3,
  "consultPhases": ["design", "delivery"],
  "consultRequireDual": false,
  "consultMaxRounds": 2
}
```

- `consultPhases`：固定环节闸，**每一轮对话**里两格各一次（v0.9.0 起；v0.9.4 起按「轮」而非「会话」计）。见 [会审闸](#会审闸两个固定环节每轮各一次v090-起v094-修正一轮的口径)。
- `consultRequireDual`：`false`（v0.9.0）。设 `true` 退回 v0.8 的「默认必须两家厂商」。
- `consultMaxRounds`：任务级那道闸还在（默认 2），现在只是第二道保险 —— 真正管事的是固定环节闸。

- `codexCommand`：留 `codex` 即可，插件会自动探测 npm 全局安装位置，并优先用 `.exe`（Windows 下 spawn `.cmd` 需要额外包一层 cmd.exe）。
- `workRoots`：允许派活的**目录白名单**——插件会拒绝工作根之外的 `dir`、互相包含或重复的 `dir`。注意它限制的是「任务从哪儿起步」，不是文件写入范围：Codex 以 `danger-full-access` 运行（Windows 沙箱实测会把 `workspace-write` 静默降级成只读，改不了文件），所以白名单挡得住手滑与误配，挡不住任务提示词里明目张胆的越界写入。要真正限制写入，得在 `checks` 里自己核验产物路径。
- `maxParallel`：**上限 3**，实测超过 3 会被上游挂住。
- `requireCompletionMarker`：默认 `true`。Codex 退出码 0 之后，还会检查日志里有没有它固定打印的 `tokens used` 完成标记，没有就判「空跑」并按失败重派。实测过同一份 prompt 一次 37 秒空跑（退出码 0、一个文件没改）、一次 117 秒正常改完，光看退出码分不出来。这是人类可读输出、不是稳定接口，换版本后若失效就设成 `false`。
  - 0.163 的结尾格式变了（2026-10-18 实测）：`tokens used` 之后还有一段**重复的最后消息**，所以匹配允许标记后跟最多 4000 字符收尾文本，仍锚定日志末尾。

## 验收闭环（v0.2.0）

`tandem_delegate` 成功的任务会返回一个 `taskId`，后续验收就是围绕它走：

```
delegate 成功 → taskId 写进票据（<stateDir>/tickets.json）
tandem_check { taskId, checks }   ← 首次调用冻结判据（checks 的哈希）
   ├─ 全部通过 → 结束
   └─ 有失败   → tandem_reject { taskId, gaps? }（最多 2 轮）
                    └─ 重做成功后 lastCheck 清空，再 check
```

**判据冻结**：同一 taskId 只有第一次 `tandem_check` 能定义 `checks`，之后传不同判据会被拒绝。这是为了防止「跑完发现没过、回头把验收条件改松」——会审明确指出这是最容易被钻的空子。

**明确的能力边界**（也是会审要求写清的）：
- 插件只提供**执行器**，不提供独立 oracle；`checks` 由主 agent 写，语义验收仍由主 agent 负责；
- 不防「Codex 改测试文件/测试脚本」——那只能靠对 diff 的代码审阅；
- 轮次上限按 taskId 计数，防的是同一任务无限循环，**不是安全边界**（新开任务会重置）。

## 会审标记 reviewId（v0.3.0）

`tandem_consult` 成功（Codex 真回了有效四段答案）时，插件在**本进程内**随机签发一个 `reviewId`（`rv-` + 16 位十六进制），并记下这次会审覆盖的路径。

它标的是**内容**，不是使用配额：

- 同一个 `reviewId` 可以在它覆盖的路径上反复派活、反复检查——没有「一次只能开一个新任务」这种限制；
- 下次改动不带标记，验收结果就是 `reviewed: false`，明摆着「这段没经过独立复核」；
- 模型自己编的 id 查不到（`tandem_delegate` 当场拒绝），因为它不在 `reviews.jsonl` 里。

```text
tandem_consult { mode: "review", question: "...", paths: ["D:/dsh/config/dsh-tandem"] }
→ { ok: true, reviewId: "rv-1a2b3c4d5e6f7a8b", reviewedPaths: [...] }

tandem_delegate { tasks: [...], reviewId: "rv-1a2b3c4d5e6f7a8b" }
→ 票据带上标记；tandem_check 返回 reviewed: true 和 review 摘要
```

**标记会过期。** 签发时同时记下被审路径的内容指纹（源码文件内容 sha1，最多 300 个 / 单文件 1MB 以上退回大小+时间）。之后这些文件被改动，`tandem_check` 就把 `reviewed` 翻成 `false`、给出 `stale: true` 和一句说明——标的是内容，内容变了标记就该失效（盲审指出的假信号：只绑路径的话，换了内容它照样说「审过」）。验收本身照跑，只是不再声称「这段审过」。

指纹只算 `CODE_EXT` 里的扩展名（`.js .mjs .cjs .ts .tsx .jsx .json .md .yml .yaml .py .rs .go .toml .css .html .sh`）。一个目录里没有这类文件时指纹恒定——那种情况下它什么也判断不了，别指望它。

落盘：`<stateDir>/reviews.jsonl`（一行一条，只追加）。轮转保留最近 200 条，且**被票据引用的凭证不会被清掉**——否则证据链会在某次清理后突然断掉。覆盖路径与任务目录不符只提示、不阻断。

边界：这仍然只是**标记**。它证明「有人独立审过」，不证明「审得对」；`reviews.jsonl` 能被手工改写（本机信任模型）。

## 会审闸：让「改了没审」自己冒出来（v0.4.x）

前面的 `reviewId` 是**自愿**机制——agent 自己要带上标记。实测的失效方式很朴素：主 agent 一口气改完代码、直接回复用户，全程没想起会审，而任何人（包括用户）当场都看不出来。

会审闸把这件事改成插件负责：**每个会话维护一份改动账本，未经会审的改动会在提醒、拦截、留痕三个位置自己暴露。**

| 位置 | 干什么 |
|---|---|
| `fs/write-intent` / `fs/edit-intent` | **记账**。任何走 DSH fs 服务的写入 / 编辑都记下绝对路径，PTC 嵌套调用里的写操作同样经过这条线。这是主数据源——不从工具参数里猜路径 |
| `tools/post-execute` | **记账 + 交付留痕**。默认**一句都不注入**（见下面 `reviewGuardNotice`）；`present` 之后把这次交付写进 `deliveries.jsonl` |
| `tools/pre-execute` | **拦截**。`present` 在还有未审改动时被拒一次，带机器可读的 `code: "REVIEW_REQUIRED"` |

配置（`config.example.json` 里都有）：

```json
{
  "reviewGuard": true,
  "reviewGuardFirst": 2,
  "reviewGuardEvery": 4,
  "reviewGuardGate": "deny",
  "reviewGuardNotice": "off"
}
```

`reviewGuardFirst` 是第一次提醒的未审文件数（**不是等到第 3 个**——第一次出现未审改动就该说话），之后按 `reviewGuardEvery` 递增再提醒。`reviewGuardGate` 设成 `"off"` 则保留记账与交付留痕、但不拦 `present`。

`reviewGuardNotice` 决定**什么时候往对话里插话**：

- `"off"`（默认）：**一句都不注入**。闸的价值全部落在 `pre-execute` 的 `deny` 上——那是**工具结果**，结构上不可能被误读成用户发言。留痕改走 `deliveries.jsonl` 与 `tandem_status`。
- `"delivery-only"`：只有 `present` 之后才注入一条交付明示，其它工具只记账。
- `"always"`：老行为——任意工具返回后，未审数到阈值就注入一条提醒。

写错值（`"none"`、`null`、数字等）一律落回 `"off"`：这条配置的失效方向必须是「少说话」，不能是「多说」。

**为什么默认一句话都不说。** 提醒是以 `role: "user"` 注入的（宿主 `createUserMessage` 的角色固定为 user，插件改不了），所以它在对话里**和用户本人说的话长得一模一样**。2026-12-08 真的骗过一次：agent 收到提醒后把它当成「用户让我去重跑那个项目」，转头去干别的，把用户当时真正问的问题丢在一边。

第一版修法是「默认只在交付时插话 + 文案首行自证不是用户发言」。当天第二次会审（portdan）**否决了这条路**，原话是「改动降低了误触发，但仍可能被 user-role 提醒误导」，并要求「证明 present 必经或重启后去重语义成立」。它说得对：只要还走 `additionalContexts`，标注就只能降低概率，改不了这条通道的信任边界。所以最终改法是**把会审闸的注入通道整个关掉**，不是把文案写得更好——闸本来就只需要拦，不需要喊。

**这条路径不止一处。** 第三轮会审（2026-12-08）指出：「默认 `reviewGuardNotice` 已关闭，但 `autoRescue` 的默认状态未被证明，它仍可通过 `role:user` 的 `additionalContexts` 注入假提醒，`reviewGuardNotice='off'` 并不能关闭这条路径」——成立。`autoRescue` 已同步改为**默认关闭**（要用的在配置里写 `"autoRescue": true`）；打开后它的每条注入首行都强制以「这次不是用户说话」开头。所以准确的说法是：**默认配置下插件不往对话里注入任何 `role:user` 消息**，而不是「注入通道在代码里不存在」。

代价写在「能力边界」里：不经过 `present` 的交付（结论直接写在回复里）现在**完全没有即时提醒**。这是有意接受的——那条路上注入本来就换不来动作，只会换来误判。兜底是账本：未审改动留在 `ledger.jsonl` 里，`tandem_status` 随时数得到，下一次任何 `present` 照样拦。

**闸只拦一次，但放行不沉默。** 第二次 `present` 放行——否则 agent 重试一下就永远交付不出去，闸会变成死锁而不是约束。代价是「拦一次」本身拦不住决心要交付的人，所以放行时补两件事：

- 往 `<stateDir>/deliveries.jsonl` 落一条 `{at, session, action, count, sig, sigVersion, files}`，事后可查（`tandem_status` 的 `reviewGuard.lastDelivery`）；
- 显式开了 `reviewGuardNotice` 非 `off` 时，再往对话里注入一条明示。

**重启不洗白，但有明确上限。** 账本落盘在 `<stateDir>/ledger.jsonl`（一行 `{path, t}`，超过 400 行压到最近 200 条），插件启动时读回。DSH 重启一次就把未审状态清零，是这套机制最容易被打穿的地方——重启后一样拦得住、一样认那次已经发生过的会审。

交付账（`deliveries.jsonl`）的去重语义写死成三条，免得又变成含糊承诺：

1. **签名是规范化的**：`sha256(JSON.stringify([session, count, 排序后的路径数组]))` 取前 32 位。路径顺序无关、分隔符无歧义、定长。`count` 必须进签名——账本每行只落前 20 条路径，未审超过 20 个时，不把「总共多少个」编进去，重启后重算的签名就永远对不上，去重会静默失效。
2. **「同一批」的定义是「未审路径集合相同」**：集合变了就是新的一批，该记新账；集合没变才去重。
3. **恢复读整个文件**，不是尾部 400 行；解析失败的行只可能出现在文件末尾（追加写 + 单进程），跳过并计数。文件涨到 5000 行时压到最近 1250 行（原子 rename），坏行在压缩时被剔掉。⇒ 「能记多久」是一个写死的数字（最近 1250 次交付），不是「永远」。

### 判定规则

每个改动文件取 `t = max(记账时刻, 当前 mtime)`；从最新的会审记录往前扫，找到一条 `at > t` 且覆盖该路径的会审就算已审，扫到 `at <= t` 就停。

两个后果值得写清：**旧会审清不掉新改动**（时间条件天然挡住「拿一个月前的会审复用」）；**用 `utimesSync` 之类绕过 fs 钩子改 mtime 也会被重新判成未审**（mtime 越过会审时间即重新变脏）。

### 能力边界

- 只跟踪代码类扩展名（与 `reviewId` 的指纹用同一份 `CODE_EXT`：`.js .mjs .cjs .ts .tsx .jsx .json .md .yml .yaml .py .rs .go .toml .css .html .sh`），并跳过 `node_modules`、`.git`、`dist`、`build` 等目录段。只排除**插件自己的 stateDir**，别的同名目录照常记账（一刀切排除 `state` 目录段会让「改动正好落在这种目录下」变成直接绕过，会审挑出过这条）。
- 相对路径直接跳过：判不出它属于哪个工作目录，猜错会留下永远清不掉的假条目。fs 意图给的本来就是绝对路径。
- 路径是**词法**比较（`resolve` + win32 小写），不解析符号链接 / junction / subst 盘符 / UNC 别名。同一目录换个写法会被当成不同路径，方向是「多记账」而不是「漏记账」（`.jsonl` 本来就不在跟踪扩展名里，实际影响为零）。
- 它只知道「有没有一次成功会审覆盖了这个文件」，判断不了「审得够不够」。
- `present` 不是唯一的交付路径——结论直接写在回复里就不经过它。闸只能覆盖走 `present` 的交付。
- 默认 `reviewGuardNotice: "off"` 之后，**不走 `present` 的交付没有任何即时提醒**。这是为关掉「假用户发言」这条通道付的价：账本仍记着（`tandem_status` 数得到），下一次 `present` 照样拦，但那一刻对话里是安静的。
- 账本文件能被手工改写（本机信任模型，与会审标记同一条边界）。
- 文件被删掉后从账本摘除（记账 10 秒后生效，窗口内可能短暂误报，取的是保守方向）。

## 自动求援：转久了主动问一次 Codex（v0.5.0，v0.9.12 起默认关闭）

不是「卡住检测」—— 是「到点问一句」。判据故意宽，判断交给外部模型。

**默认关闭**（`"autoRescue": false`）。原因不是功能不好用，是它的结论必须走 `role: "user"` 注入才能到达 agent——那和用户本人发言在对话里长得一模一样。2026-12-08 的会审明确把这条列为「不可接受、必须改」：会审闸的注入关掉了，但这条路径还开着，等于后门。要用就在配置里写 `"autoRescue": true`，代价自负：注入首行虽已强制自证「这次不是用户说话」，但**标注只能降低误判概率，改不了这条通道的信任边界**。

**为什么这么做**：真实样本（一个 145 次工具调用、57 分钟没解决的 APK 逆向会话）里，显式失败只有 5 次且全是孤立的（连续失败段长度恒为 1），同一命令重复最多 6 次。任何「按重复次数 / 报错次数」写的判据在那个样本上都不会响。真正卡住的形态是：**一直在换动作、每一步都有局部结果、整体没推进、用户沉默**。

**什么时候响**（全部同时满足才问）：

- 当前 turn 还在跑（在等用户时不打扰）
- 自最后一条**真实用户消息**以来 ≥ 15 次工具调用
- 且距那条消息 ≥ 10 分钟
- 且距上次求援 ≥ 20 分钟
- 且本会话求援次数 < 3

「连续 ≥3 次异常输出」只用来写触发原因，**不单独触发**（60 个历史会话里连续异常段 ≥3 只出现 4 次，而 ≥30 次调用无用户消息的占 15/60 —— 两个信号单独用都脏）。

**怎么给**：插件把最近 30 步（工具名 + 命令首行 + 结果首行 + 异常标记）加用户最后一条消息，发给 Codex 复核。触发当下先注入一句「已发出求援」，结论回来后在下一次工具调用时注入；正文第一句明写「这次不是用户说话」，并允许忽略。Codex 认为在正常推进时只回 `NO_STUCK`，那条注入会缩成一句背景提示。

**拿不到结论也说话**：高峰时段 Codex 会空转或超时（实测 `empty_response` 和 40 秒流断开都出现过），这时注入「没有拿到结论」加失败原因，不会静默。

**不注入的情况**：结论超过 30 分钟（挂死场景要等工具超时回来，别给太短）、或用户在求援期间开口（可能已经换了任务）—— 旧建议不许塞进新任务。

**重启就清零**（已知边界）：触发计数、正在跑的求援、待交付的结论都只在内存里，DSH 重启即丢。迟到的结论本来也不该跨重启塞进新会话，所以不为此加持久化；代价是重启后同一会话可能再问一次（同一会话每进程仍最多 3 次）。

**关掉 / 打开**：`"autoRescue": false`（默认）/ `true`。只调阈值就改上面几个字段，重启 DSH 生效。

排查：`~/.dsh/tandem-state/load.log` 里有 `auto rescue installed (...)`，之后每次 `rescue fire / announce / deliver / drop` 都有一行。

## 跨厂商并行会审 + 材料注入（v0.8.0）

v0.7 及以前，一次 `tandem_consult` 就是「问一条链路里的一位」。v0.8 把两件事拆开重做：**问谁**可以多家并行，**给它看什么**由插件负责而不是靠调用方复述。

### 默认两家，一 GPT 一 Claude（v0.8.0 的默认，v0.9.0 已改成默认一家）

> **v0.9.0 起默认只问 `portdan` 一家**，下面的 `DEFAULT_JUDGES` 已不再是默认值。
> 双跑能力完整保留，只是要显式传 `judges`。改的理由见 [默认只问一家 GPT](#默认只问一家-gptv090-改双跑是按需)。

```text
DEFAULT_JUDGES = ['portdan']            # v0.9.0
       portdan      → gpt-6.2-sol       vendor: openai   （第 2 次尝试回落 gpt-6.1-sol）
       quna-sonnet  → claude-sonnet-5-5 vendor: anthropic   （按需显式加入）
```

理由不是「多一个模型更保险」，而是**跨厂商**：portdan / tokenfuture / aisz 全是 GPT 系，它们的一致不构成独立复核。quna-sonnet 与 quna-opus 虽然共用同一个中转站，但 vendor 都是 `anthropic`，`vendorCount` 会如实算成 **1 家**——同时选这两家不构成跨厂商意见，插件会在 note 里明说。

用法与互斥：

| 参数 | 含义 |
|---|---|
| `judges: ["portdan","quna-sonnet"]` | 显式指定；恰好一个元素时退化为单路（走 `runConsult`，不要求跨厂商） |
| 不传 `judges` | 走 `DEFAULT_JUDGES` |
| `provider: "portdan"` | 钉死单路，与 `judges` 互斥（同传直接报错，不静默二选一） |
| `dual: true` / `failover: false` | 与 `judges` 同传同样报错 |

并行的是**请求**，不是结论：顶层 `ok` = 至少一家成功，`partial` = 部分成功，`results[]` 逐家给 `ok/ms/conclusion/evidence/counterexamples/verification/verdict/source/log`，`failed[]` 给 `reason/hint/log`。一个反直觉但重要的推论：**两路里至少一路失败的概率 ≈ 35%，三路 ≈ 48%**（按单路成功率 80.3% 算），所以「多上几家」并不会自动让结论更可靠，只让等待更久、失败面更大。

### 材料注入：把「我说它看了」变成「它真的看了」

改之前，`paths` 只用于签凭证，内容从不进 prompt。于是会出现这种自欺：凭证声称覆盖了 `config.js`，而 judge 只看到调用方在 `context` 里复述的片段。这正是 10 月两次事故的病根——**凭证比证据强**。

现在：

- `material: ["a.js", "b.js"]` 显式指定要注入的文件；
- **`paths` 里的文件默认也会被注入**（`materialStats.auto = true`），因为「声称审过却从未给对方看」本身就是矛盾的；
- 注入的文件必须是受审路径的**完整内容**才算覆盖：截断的不算；**目录型 paths 一律不算覆盖**——目录里只要有一个文件进了 prompt，凭证就会声称「这个目录被审过」，那种凭证比没有更坏（要审目录请把文件逐个列进 `paths`）；
- 用 diff 覆盖也可以，但**必须能与工作区对上**：每份像 diff 的材料都会跑 `git apply --check --reverse`（先规范化 CRLF），结果分 `ok / mismatch / unavailable`，只有 `ok` 才算覆盖。过期 diff、伪造 diff（`+++ b/x` 加一个 `@@` 就想蒙）都会被拒——否则随手编一份 diff 就能替任何文件作证；
- 覆盖只说明「字节进了 prompt」，还要证明**是 judge 看的那一版**：`collectMaterials` 对自己读入的那段字节算 sha1，签发前 `checkMaterialFreshness` 重新读文件比对 sha 与长度（未截断时也比长度，否则「后面追加一段」察觉不到）。

限制与拒绝（`collectMaterials`，纯函数、可单测）：

| 项 | 值 / 规则 |
|---|---|
| 单文件 | 60 KB，超出截断并标记 `truncated`（**截断的文件不算覆盖**） |
| 总量 | 200 KB |
| 文件数 | 40 个，超出的合并成一条「因总量/文件数封顶未读取」而不是逐个报 |
| 越界 | 只认 `workRoots`；**没配 `workRoots` 时 cwd 也不许当白名单根**（否则传 `cwd: "C:/Users/me"` 整棵主目录都能读） |
| 禁止目录 | 按路径**段**判 `.git / node_modules / .ssh / .aws / .docker / .kube / .gnupg / .azure / .gcloud / .terraform / .vault`，另有裸名 `gcloud`（真实路径是 `.config/gcloud`），并覆盖 8.3 短名（`GIT~1`、`SSH~1`、`CONFIG~1.JSO`） |
| 凭据 | `.env*`、`.envrc`、`credentials*`（含 `credentials.db`/`credentials.toml`）、`npmrc/netrc/pypirc/git-credentials`、`auth.json`、`id_(rsa\|dsa\|ecdsa\|ed25519)`、`*.pem/key/pfx/p12/p8/ppk/jks/keystore/tfstate/tfvars/kubeconfig/ovpn`、`service-account*.json`、`secrets.{yaml,yml,json,txt}`、`access_tokens*.db`、`msal_token_cache.bin`、`tandem.json`、`provider-state.json` |
| Windows 变形 | 结尾点/空格（`key.pem.` 与 `key.pem` 等价）、8.3 短名前缀表（`CREDEN~1.YAM`、`ENV~1`）、**basename 里带任何冒号都拒**（`notes.txt:secret` 是 NTFS 命名流）；`README.md:Zone.Identifier` 放行（浏览器下载标记，不是凭据） |
| 硬链接 / 竞态 | `nlink > 1` 直接拒；`open` 之后 `fstat` 比对 `dev/ino/size`，不一致就拒（挡住「检查完再换成别的文件」） |

围栏长度自适应：文件内容里出现连续 4 个以上反引号时，包裹用的围栏会比它更长——否则被注入的内容可以提前闭合围栏，把自己抬成指令。

### 凭证判据：从「有没有意见」改成「能不能背书」

旧的签发条件只有「全部成功 + 无冲突 + 有 paths」。这条在实测里立刻露馅：两位 judge 都说「存在严重缺陷，必须修改」时冲突数为 0，凭证照样签发，而 `tandem_delegate` 会把它显示成「这部分审过」。**否决是结论，不是「没意见」。**

现在签发判据收敛到一个纯函数 `decideReview({verdicts, failedCount, judgeCount, conflicts, paths, changedDuring, vendors, materialCoverage, fingerprintUnknown})`，八条依次拦：

| # | 拒绝条件 | note 里的原话（节选） |
|---|---|---|
| 1 | 没指定 `paths` | 没有覆盖范围的标记无法证明任何内容是审过的 |
| 2 | 有 judge 失败，或 `verdicts.length !== judgeCount` | 部分意见不足以声称这段内容被复核过 |
| 2b | 有**未知的** verdict 值 | 未知判定值既不是通过也不是否决，不能放行 |
| 3 | judge 之间结论冲突 | 冲突本身就是要停下来看的东西 |
| 4 | 有任何一家判 fail | 否决是结论，不是「没意见」 |
| 5 | 没有任何一家判 pass | 全都没表态不等于审过 |
| 6 | 多路且 `vendors < 2` | 同一厂商的多个模型共享训练与偏好，不构成独立复核 |
| 7 | `materialCoverage.ok === false` | 凭证不能为一篇没人看过的文件作证 |
| 8 | `changedDuring` 或 `fingerprintUnknown` | 受审文件在会审期间发生了变化 |

第 6、7 条只对多路生效（单路豁免），否则所有既有的单路调用会永远签不出凭证，闸门变成死锁。第 7 条在 v0.8 里取消了「单路不看材料」的旧豁免——这条限制的是**证据**，与「独立厂商有几家」无关。

**判「通过 / 否决」以声明为准，正则是只能否决不能放行的兜底。** judge 的 JSON 里多一个字段：

```json
{ "verdict": "pass" | "fail" | "unclear", "conclusion": "...", "evidence": [...], "counterexamples": [...], "verification": "..." }
```

- 有声明就听声明（`source: "declared"`）；
- 声明 `fail` / `unclear` 直接采纳；
- 声明 `pass` 时正则仍可否决（正文说「不行」而字段写 pass，按不行算）；
- **没有声明时，正则最多把回答读成 fail 或 unclear，永远读不出 pass**。

最后这条是整次改造里最值钱的性质：一张凭证背后的「通过」，一定是某个模型显式写了 `"verdict": "pass"`，不是从散文里猜的。判方向靠正则读自由文本永远追不上措辞空间——本会话第 3、5、6、8、9、10 轮，每一轮都能找出一句新说法绕过词表（「当前版本不可用，修好后可以上线」「I would not approve this」「说它可以直接用是错误的」），这正是改用声明式字段的原因。

签发失败时 note 说明是哪一条拦的；成功时 note 写明「已签发：A=pass、B=unclear，1 家厂商」，乙语义下 `unclear` 不挡路但不背书，结论原样带回。

### 这套判据被自己审了 12 轮

改的是「判据」，而按工作区规则改完还要它审自己——所以这段代码同时是被审对象和判据本身。历史：第 1 轮推翻「Codex 接受 `wire_api=chat`」这个未验证前提（实测报错 `wire_api = "chat" is no longer supported`，而 qunaapi 其实**有** `/v1/responses`，于是不需要 Chat 适配器）；第 2 轮起逐轮被挑出真路径：零位 judge 也签发、`judges: []` 过滤后为空数组、claude 系习惯套 ```json 围栏、opus 照抄正则导致 `Bad escaped character`、`没有声明 → 正则给 pass`、非字符串 verdict 被 `typeof` 丢掉导致 bogus 闸门失效、单路指纹取三次的竞态……

已经**接受**的残留局限（不是漏审，是取舍）：

1. 乙语义下，一家 pass + 一家 unclear 会签发——`unclear` 不背书也不否决，这是用户 2026-11-13 拍板的语义；
2. 声明优先、正则兜底，于是「完全不给 verdict 字段」的回答只能表达否决或沉默，不能表达通过；
3. 单路凭证弱一档（judgeCount=1 不要求跨厂商），它本来就只代表「问了一家，那家说可以」。

### 自测

`npm test` 里有 12 份纯离线冒烟（不需要网络、不花钱）：判据词表 31 条、单向闸门 15 条、`decideReview` 21 条（含「两家都否决 → 不签发」「一家 pass 一家 unclear → 签发并点名」「非字符串声明 → 不签发」「未知值 → 不签发」「取指纹失败 → 不签发」）、材料覆盖 7 条、凭据黑名单 25 种名字加 Windows 三种变形、围栏长度 5 条、路径分隔符 5 条、状态并发 5 条。会真的起 Codex 的两份在 `npm run test:live` 里单独跑。

### 材料安全：这是降低误送概率，不是 DLP

材料注入会把文件内容**原样**发给第三方 judge，所以前面有三层机械校验：文件名黑名单、类型白名单（只收源码/文档/配置文本）、内容扫描（私钥块、各厂令牌、JWT、带口令连接串、带标签的长随机值）。diff 另要过 `git apply --check --reverse` 与目标路径重复校验。

**边界写清楚**：这套检查证明不了一个否定命题（「不可能有凭据漏出去」）。任何按名字/按正则的扫描，面对「我从未见过的新令牌格式」都会被绕过——实测会审连续七轮，每轮都能构造出一种新格式（`APPLIC~1.JSO`、`app.envrc`、`prod-secrets.yaml`、`github_pat_`、裸 `token:`、`glpat-`…）。

所以定位是：**调用方自己决定送哪些文件，插件只做机械校验把明显不该送的挡掉**。要审含密钥的文件，先自己脱敏。

### 凭证（reviewId）到底证明了什么

只证明这几件事：材料确实进了 prompt（`materialCoverage`，diff 要能对上工作区、截断的不算）、材料在会审期间没变（sha1 新鲜度 + 文件指纹）、有至少一家 judge 明确判 `pass`、没有一家明确否决、多路时厂商数 ≥ 2、没有结论冲突。

它**不**证明「这份代码没有安全问题」——judge 只读材料，看不到运行时。

### 会审闸：两个固定环节，**每轮**各一次（v0.9.0 起，v0.9.4 修正「一轮」的口径）

旧机制是「同一个任务最多问 N 轮」，任务身份由 `paths` 或者**问题的哈希**决定。它有一个当时没看出来的洞：

> 没有 `paths` 时，任务键是 `sha1(question 前 500 字)`。**换个问法就换一个键，计数器从 0 重来。**

这不是理论推演，是磁盘上的记录对出来的 —— `consult-budget.json` 里躺着 18 个键、每个只有 1 轮，`consultMaxRounds: 2` 一次都没响过。所谓「限 2 轮」，在「每修一次就换个措辞再问一次」的循环里从来没起过作用。

现在改成**两个离散的格子**，取代可反复触碰的数字上限：

| 参数 | 说明 |
|---|---|
| `phase` | **必填**，只认 `design` / `delivery`。写错或漏写 → 直接拒绝，**且不消耗额度** |
| `design` | 设计 / 方案 / 排查思路已经成形、还没动手改代码或动文件 |
| `delivery` | 活已经干完、准备交付之前（要带上真实 diff 与运行证据） |

- **一格用掉就永久用掉**：判 `fail` 不返还，判 `unclear` 也不返还。没有「再来一轮」这个概念，也没有时间窗口能恢复。
- **身份是「根会话 + 本轮 turn」**，不是我的措辞：子代理顺着 `header.parentSession` 上溯到根、沿用根那一轮的 turn 号，`fork` 一个新会话拿不到独立额度；而下一轮对话（用户再发一句话）**自动重新给两格**。
  > ❗这一点在 v0.9.0～v0.9.3 做错了：那时身份只到根会话，于是一个跨几十轮的会话总共只有两格。2026-11-19 用户的原话是「我图一的意思是一轮对话两个额度啊，**不是本会话两个额度**！」。v0.9.4 把 turn 加进身份，账本格式随之从 v2 升到 v3（`s:<根会话>#t<turn>`），v2 老记录自动迁移成 `#t?` 保留、不静默清空。
- **turn 号从内核取，不靠自己数**：`ctx.agents.turnBoundaryOf(rootSession).lastTurn`（`@deepseek-ai/dsh-agent` 的 `AgentRegistry`，服务名 `agents`；`lastTurn` 就是最近一次 `turn/start` 的编号）。取不到时退回 `#t0`，退化成「整个会话共用一个键」而不是每次白送两格。
- **没有 `cwd` 兜底**（会混合无关工作、换个目录就绕过去了），**也没有 agent 可用的 `forceRound` 入口**（配置文件不是权限边界）。
- 账本损坏或版本不符 → **fail-closed 拒绝**，不会静默当成「零次」。只有文件根本不存在才算空账本。
- 放行时**先把 `pending` 落盘再发请求**；拿不到锁也 fail-closed。
- 独立文件 `<stateDir>/consult-rework.json`，旧的 `consult-budget.json` 完全没动 —— 要回退不用清账本。

**明确的代价**：**同一轮**里做五件互不相关的事，也只有两次会审额度。这是取舍，不是遗漏。下一轮对话会刷新；要在本轮内追加，那属于政策例外 —— 由人直接编辑 `consult-rework.json`，agent 没有放宽这一层的工具入口。

**它做不到的事**（设计会审最后留下的一句话，我没能驳倒）：实现「两个阶段名各调用一次」不等于实现了「动手前」和「交付前」。靠调用方提交字符串和日志，证明不了时序。要真强制环节，宿主得自己维护受信基线、阶段状态和交付快照 —— 那超出这个插件的边界。

### 账本里的时间一律带时区标注（v0.9.3）

`consult-rework.json` 里的 `rec.at` 存的是 **UTC**。v0.9.2 及以前，拒绝文案只做 `replace('T',' ').slice(0,16)` —— **既不换算、也不标 UTC**，于是在 UTC+8 的机器上把 `2026-11-17T15:46:46.852Z` 显示成「2026-11-17 15:46」。

我据此判断「额度在这轮对话开始前就被用掉了」，去查了账本、`consult-history.jsonl` 和会话目录的创建时间，最后把它当成插件的 bug 报给用户。真实时间是本地 **23:46**，会话开始之后 36 分钟，账没错。

修复后的契约（`lib/time.js`）：

| 输入 | 输出 |
|---|---|
| `'2026-11-17T15:46:46.852Z'` | `2026-11-17 23:46:46 (UTC+8)` |
| `''` / `null` | `时间未知` |
| `'not-a-time'` | `时间无法解析(not-a-time)` |

- **本地时间在前、标注在后**。UTC 放前面读者仍会按 UTC 心算，等于没修。
- 坏值**不返回空串、也不退回当前时间** —— 那会把坏数据伪装成「刚刚」。
- 同一写法共 **5 处**（`rework.js` 的拒绝文案与 `describeUsed()`、`budget.js` 的 `describe()`、`index.js` 的两处 `reviewId · ${rev.at}`）一起改掉，回归测试 `test/time-stamp.mjs` 钉住「当初读错的那件事」，并扫描源码防止改回去。

### 默认只问一家 GPT（v0.9.0 改），双跑是按需

- 不传 `judges` → 走 `DEFAULT_JUDGES = ['portdan']`，也就是 portdan 一家；链路也只有这一家（内部试 2 次：先 gpt-6.2-sol，失败回落 gpt-6.1-sol），不会滑到别的后端。
- 想交叉验证，显式传 `judges: ['portdan', 'quna-sonnet']` —— 要求 ≥ 2 家厂商的 `vendorCount` 判据仍然生效，只是不再默认开启。
- `consultRequireDual` 默认 **false**；设成 `true` 就退回旧行为（`judges` 少于两家直接拒绝）。
- 要钉死某一家，继续用 `provider` 参数。

**为什么改**：397 条会审记录里，portdan 成功率 94%（143 次挂 8 次），quna-sonnet 64%（67 次挂 24 次）。后者失败时不是「少一份意见」，而是整条会审白等 —— 实测一次 104 秒后退出码 1，然后什么也没有。默认双跑的成本从「多一份独立意见」变成了「三分之一的概率白等两分钟」。

这是 v0.8.0「默认必须双跑」的反向调整，理由不同：v0.8.0 那条规定是为了治「为了快一点而悄悄降低标准」，靠机制挡住我自己的懒惰；v0.9.0 这次不是降低标准，是那条链**可用性不够撑起默认位置**。一家稳定的 judge 加一次真材实料的会审，比两家里有一家常挂更有用。想要两家时它仍然在。

## 会审失败 ≠ 没有意见

`tandem_consult` 不是「问了就有答案」。它失败时会给出 `reason` 和 `hint` 两个字段，**那不是在说「没问题」**：

| reason | 含义 | 该做什么 |
|---|---|---|
| `policy_blocked` | 上游内容策略拦下了提示词 | 改写措辞（去掉可能触发的技术细节）后重试一次 |
| `auth_failed` / `model_not_found` | 凭据或模型名不对 | 先跑 `tandem_status` 核对 |
| `rate_limited` | 上游限流 | 等一会儿，别连发 |
| `empty_response` | 进程正常退出但没产出（空转） | 已自动重试一次；仍空就换个问法 |
| `invalid_answer` | 不是合法 JSON，或缺四段之一 | 原文在 `tail` 里，据此决定要不要重问 |
| `timeout` / `spawn_failed` / `unknown` | 超时、启动失败、未能识别 | 缩小材料 / 查路径 / 读 `tail` |

**规则（写在这里就是把话说死）**：`ok:false` 时不许把它当成「审过了、没意见」继续实施改动。
要么改写措辞重试一次，要么在回复里明写「未获独立复核」并停下来问人。

每一次会审的结果（含失败）都会追加到 `<stateDir>/consult-history.jsonl`，`tandem_status` 的
`lastConsult` 直接显示最近一次的时间 / 是否成功 / 原因 / 尝试次数 —— 「上次到底审成没审成」不再靠记忆。

## 会审后端链路：默认只问 portdan（v0.9.6）

**一句话**：默认链路只有一家 —— `portdan`（先 gpt-6.2-sol，失败回落 gpt-6.1-sol），共试 2 次；要它两次都失败后再补一条备用，得同时传 `failover:true`（那时才追加 `aisz` 1 次）。

| 情形 | 顺序 |
|---|---|
| 默认（不传 `provider`、不传 `failover`） | `portdan` × 2 |
| `failover:true` | `portdan` × 2 → `aisz`（gpt-6.1-terra）× 1 |
| 显式传 `provider:'portdan'` | 与默认完全同形（**不会因为「显式指定」反而更弱**） |
| `provider:'portdan'` + `failover:true` | 与不传 provider + `failover:true` 完全同形 —— **`provider` 只决定谁打头，不是「只问这一家」的边界** |
| `provider:'aisz'` + `failover:true` | `aisz` × 2 → `portdan` × 1（让位者不是写死的 portdan） |
| `failover:false` | 与默认完全一致（三态塌成两态） |

**为什么改（2026-12-08，用户原话）**：「以后默认 gpt 会审走 portdan 渠道，不再用别的」。

改之前的链路是「当天第一次 `portdan → tokenfuture → aisz`，其余 `tokenfuture → portdan → aisz`」，理由是 tokenfuture 白送额度、portdan 按量计费，所以默认先烧免费的。这条理由在本机**从来没成立过**：凭据文件 `~/.dsh/.credentials.yaml` 的 `refs` 段里根本没有 `TOKENFUTURE_API_KEY`，默认链一旦走到它就必然 `missing_env` —— 白白吃掉一次尝试和一段预算，而它永远不会成功。2026-12-07 到 12-08 的两次会审都是这么失败的（`consult-history.jsonl` 里 `reason: "missing_env"`）。

**代价要写清楚**：所有会审现在都按量计费，没有免费额度兜底。这是明知的选择，不是漏配。如果哪天 portdan 的 key 失效，会审会直接失败 —— 不会自动滑到别的后端。

**额度怎么算（2026-12-08 会审反例后修正，两处账本规则相同）**：会审有**两层**额度，各自的账本不同，但退款规则一致，别再混：

| 层 | 账本 | 身份 | 上限 |
|---|---|---|---|
| 固定环节闸 | `consult-rework.json`（`lib/rework.js`） | 根会话 + 本轮 turn | 每轮 `design` / `delivery` 各一次 |
| 任务级预算 | `consult-budget.json`（`lib/budget.js`） | `paths` 集合（无 paths 时用 question 前 500 字） | 默认 2 轮 / 24 小时窗口 |

两层的记账规则都是这两条：

- **拿到判定**（pass / fail / unclear）→ 算「已用」，额度不复原。这正是要治的病：拿 fail 就改写措辞重问，等于无限次免费重试。
- **一次判定都没拿到**（上游整体失败：`empty_response` / `timeout` / `auth_failed` / `missing_env` / `spawn_failed`）→ **撤销这次认领、把额度还回来**（`recordRework` 的 `refundClaim` / `recordRound` 的退款分支）。

第二条是这次会审（portdan，80723 ms）逼出来的。**但 0.9.10 又改了一次判据**：原来写的是「上游整体失败」六个字，实现里落成了 `ok:false + 零判定`，而 `invalid_answer` / `timeout` 其实是**上游真被调了、钱和时间都花了，只是回答不能用** —— 按 `ok:false` 一刀切退款，等于「问到一份不合规的回答就免费重来」，那恰恰是这套额度要挡的动作。现在只认一份白名单 `NOT_STARTED_REASONS = {missing_env, spawn_failed, budget_exhausted}`：进程根本没起来才退。原实现只有第一条，而 `index.js` 的注释却写着「上游整体失败时 recordRework 不扣额度」——**注释与实现相反**。实测：claim → `recordRework(ok:false, verdicts:[])` → 再 claim 返回 `phase-used`，额度确实被吃掉了。后果在默认链收窄到单家后被放大：以前要 5 次尝试才失败，现在 2 次就失败，上游抖一下（或本机 key 没配）就白丢本轮那道会审额度 —— 那不是「成本变高」，是「没拿到任何意见却被记成已审」，与额度的存在目的正好相反。

`recordRound` 那处是**同一个缺陷的第二处副本**（v0.9.7 修）：0.9.6 只修了返工轮那层，修完当场又踩了一次 —— 两次 `missing_env` 在 673 毫秒内失败，各占一格任务级额度，之后这个任务 24 小时内再也问不了。判据同样是三条同时满足：`ok === false`（显式假，`null` 不退）+ 零判定 + 确实存在本次认领的 pending 占位。

撤销只删「确实是这次 claim 留下的那一格」（比对 `at` 时间戳）：别人后来覆盖过这一格就什么都不删，宁可少退一次额度也不抹掉别人真实跑过的记录。用例 E2 / E3 钉住这两条。

**退款会反映在返回值上**：`budget.refunded` / `rework.refunded` 为 `true` 时，`used` 不加、`remaining` 回补 1，并附一句说明。不这样做的后果很具体 —— 人看到「已用 2/2、剩 0」会以为被闸门卡死，转头去手工编辑账本，那才是真正的坏结果。

**每天一次 portdan 的规则已取消**：`claimPortdanDay` / `portdanDayUsed` / `releasePortdanDay` / `markPortdanStarted` 这些函数**还在**（历史兼容，函数级测试仍覆盖），但 `planStages` 不再调用它们，日期不再参与决策。`portdan-used-*.json` 与 `lastPortdanDay` 只作展示，`tandem_status` 里标着 `legacyFieldsNote`。

**旧状态文件**：`<stateDir>`（默认 `~/.dsh/tandem-state/`）里可能还留着 `portdan-used-2026-12-0X.json` 共若干个。它们现在没有任何作用，删不删都不影响；`prunePortdanDays`（7 天清理）只在 `claimPortdanDay` 内部调用，不再 claim 之后这些文件不会被自动清掉，介意就手动删。

**`tokenfuture` 仍然可以显式用**：`provider:'tokenfuture'` 照旧，`tf-exhausted.json` 的 24 小时退避也照旧对它生效（`no_balance` 只对它写）。只是它不再出现在任何默认链上。

**跨进程并发（v0.9.10）**：`~/.dsh/tandem-state` 是桌面端进程与 headless 会话**共享**的。`lib/budget.js` 原来没有锁，只靠「写临时文件再 rename」——那只保证读到的文件完整，**不保证「读-改-写」原子**。两个进程同时认领时可能生成同一个 `at`（凭证就废了），也可能互相覆盖丢更新。现在与 `rework.js` 共用 `lib/lock.js`（`O_CREAT|O_EXCL` + 自旋 + 残留清理），`claimRound` / `recordRound` / `releaseRound` 全程持锁。**拿不到锁一律 fail-closed**：认领返回 `{allowed:false, reason:'locked'}`，记账返回 `{unwritten:true}` —— 争锁超时还继续无锁写，等于没加锁。

**每家自带 base_url**：Codex 侧用 `-c model_providers.<name>.base_url=... / .env_key=... / .wire_api=responses` 传进去，不依赖 `~/.codex/config.toml` 里有没有声明。旧版靠全局配置，换台机器装插件就会静默走错网关或者直接 404。

## 已知局限（2026-12-08）

会审（portdan）在 0.9.10 那轮列出的三条，这轮没修，都写在这里而不是藏起来：

| 位置 | 问题 | 后果 |
|---|---|---|
| `index.js` 的 `tandem_reject` | `ticket.rounds` 在 `runOne` 返回后无条件 `+1` | spawn 失败也吃掉 2 轮驳回额度中的 1 轮，账本在 `lib/tickets.js` |
| `lib/rescue.js` 的 `fire()` | `st.fired += 1` 在发问**之前** | 上游失败只写 pending 文案、从不回退，`rescueMaxPerSession=3` 会被 3 次抖动吃光 |
| `lib/consult.js` 的 `claimPortdanDay` 一族 | `planStages` 已不再调用，成了死代码 | 无功能影响，只占代码；保留是为历史账本兼容 |

前两条与已修的三处是同一个病根（「没拿到结果」和「拿到了但结果不好」混为一谈）。没在这轮修，是因为它们都不在会审 `paths` 覆盖范围内 —— 改没被审过的文件，等于让会审的结论对不上代码。

## 失败自动换后端（v0.6.0）

主上游把自己的模型链试完（gpt-6.2-sol → gpt-6.1-sol）仍失败时，自动换另一条上游再问一次 —— **但这条机制现在默认关着**（v0.9.6）。传 `failover:true` 才是：`portdan`（6.2 → 6.1，各 1 次）→ `aisz`（gpt-6.1-terra）问 1 次。

**什么会切，什么不会**（这条表是刻意的，不是漏配）：

| 失败原因 | 重试同一后端 | 换后端 |
|---|---|---|
| `empty_response` / `rate_limited` / `unknown` / `model_not_found` / `invalid_answer` | 是 | 是 |
| `auth_failed` / `timeout` | 不重试 | 是 |
| `spawn_failed` / 缺环境变量 | 否 | **否** —— 本机执行器的问题，换后端只会用同样方式再失败 |
| `policy_blocked` | 否 | **否** —— 内容级拦截，换后端再问等于绕过策略 |

**预算**（不然「换后端」在长失败下永远是空话）：

- `deadlineMs`：整次会审的总预算，默认 `timeoutMs × 2`，夹在 60 到 900 秒。是所有尝试共享的一个总时钟，不是每次各自计时。
- 后面还有备用时，每次给主端算超时会先扣掉 90 秒预留。**这是「扣给后面」，不保证备用真能拿到 90 秒**：主端第一次仍可能占满 `timeoutMs`，预留只在后续每次计算时生效。
- 备用 `aisz` 单次上限 120 秒；剩余预算不足 18 秒时不再启动任何新尝试（其中 3 秒留给清理进程与写盘）。

**返回字段怎么读**：

- `attempts`：真的启动过 Codex 的次数。准备阶段就发现预算不够的那次不算，也不会计入。
- `attemptsLog`：每次尝试的明细。`started:false` 表示这一条**进程根本没起来**（预算问题），不是上游失败 —— 别把它统计成错误率。
- `failoverFrom`：只在备用后端**真的启动过**时才出现（值是让位的那个上游），成功失败都记。
- `stoppedBy:"budget"` + `budgetNote`：后续的重试或换后端被预算挡下了。此时 `reason` **只代表最后一次真正跑完的尝试**，不代表备用也失败。

**超时归因**（踩过的坑）：超时与进程退出有竞态，旧写法先等杀进程再落结论，会让退出事件抢先、把超时记成「退出码非 0」→ 触发一次毫无意义的同后端重试。现在超时一触发先占位，之后一律记 `timeout`。杀进程树有 5 秒兜底（且不超过剩余到 deadline 的时间），清不掉时如实写「可能仍有残余 Codex 进程」，不会假装清干净。

**默认就是关的（v0.9.6 起）**：不传 `failover` 与传 `false` 等价，都只问 `portdan` 2 次。**要打开**得显式传 `failover:true`，那时才会在 portdan 两次都失败后追加 `aisz` 1 次。显式指定 `provider` 视为钉死；`provider` + `failover:true` 与不传 provider + `failover:true` 同形（不会因为「指定了」反而更弱）。

## 凭据

Codex 需要 `PORTDAN_API_KEY`。插件在**加载时**若发现环境变量缺失，会自动从 `~/.dsh/.credentials.yaml` 的 `refs` 段补齐；`tandem_delegate` / `tandem_consult` 每次执行前还会再补一次（幂等），所以后来才写进凭据文件的情况也能赶上。补不到就在 `tandem_status` 里明确报出来。

## 已知限制

- Codex 非 tty 时输出会被吞，所以日志直接写文件（结果里给日志路径）。
- 「退出码 0」不等于干完活：偶发空跑（进程正常退出、日志只有头部和 prompt、文件没动）。已用完成标记兜住并重派一次，但它只是启发式判定，最终仍要靠 `checks` 自己核验产物。
- 上游缓存命中率不可控（实测 0~80% 波动），同一任务重复跑成本不是线性的。
- 超时按整棵进程树杀，避免 codex 子进程残留。
- `checks` 的命令用 shell 执行，语义随平台而定（Windows 是 `cmd /c`）；总时限到点后剩余检查直接判失败。
- `tandem_consult` 用 `read-only` 沙箱，它物理上改不了文件——这是刻意的。
  代价：Windows 上 `read-only` 沙箱会把**读取也拦住**（`exec_command ... rejected: blocked by policy`，连 cwd 里的文件都读不到），`cwd` 参数因此在本机不起作用。要让 Codex 会审一个真实项目，就把关键文件的内容拼进 `context` 传给它——实测这样效果正常。这个怪癖只在 Windows 的 Codex 沙箱上出现。

### 额度账本的三个已知缺口（v0.9.9 记下，未修）

- **`tandem_reject` 的驳回轮次不退款**：`index.js` 在 `runOne` 返回后无条件 `ticket.rounds = round + 1`，spawn 失败、缺 env、空跑一样吃掉 2 轮驳回额度中的 1 轮。
- **`lib/rescue.js` 的 `fire()` 先计数后发问**：`st.fired += 1` 在调上游之前执行，失败只写 pending 文案、从不回退，`rescueMaxPerSession=3` 会被 3 次抖动吃光。
- **`lib/budget.js` 没有文件锁**（`lib/rework.js` 有 `lockDb`）。`writeFileSync(tmp) + renameSync` 只保证读到的文件完整，不保证读-改-写原子。`stateDir` 是固定的 `~/.dsh/tandem-state`，桌面端与 headless 会话是两个进程共享同一账本 → 跨进程并发有 lost update 风险。单进程内 `claimRound` / `recordRound` 全同步、不会交错，所以影响面有限。

另外 `tandem_status` 只输出 `rework`（固定环节闸），**不展示 `consult-budget.json` 里任务级还剩几轮**——想知道还剩几轮得自己读文件。`tandem_consult` 的返回值里带 `budget.used / remaining`，单次调用够用。

### 与 Codex 0.163 的兼容性（2026-10-18）

- **必须 `--disable multi_agent`**：0.163 默认开启多 agent 协作工具，非交互 `exec` 下模型会调用 `collab wait`（等待一个不存在的子线程）然后永久挂起。实测一条 2K 字符的评审 prompt 挂 172 秒无输出；关掉后 27 秒正常返回。
- **必须 `-c mcp_servers={}`**：桌面端配置的 MCP 服务器（node_repl / computer-use）在非交互 exec 里反复启动失败，把一个 12 字节文件的活拖到 90~130 秒；只覆盖本次进程后降到 25 秒，且不改用户的 `~/.codex/config.toml`。

### 一个刻意的取舍：不做「跑完比对哪些文件被改」

只保证**各任务目录互不重叠**（重复、互相包含、越界都拒绝），不做运行前后快照对比。

原因是快照这条路两头都不讨好：并行任务和外部进程都会在同一个审计窗口里改文件，快照只能看到「差异」、看不到「谁改的」，归因错了就是误报；而 `mtime + size` 的粒度还会漏掉同尺寸改写。误报和漏报同时存在时，这个字段只会变成噪音，不如只保证「互不重叠」这个能确定的事实。

真需要知道改了哪些文件，就在 `checks` 里让任务自己 `git status --short` 并把输出写进产物。

## 装不上 / 工具不出现时先看这里

DSH **不写运行日志**，插件加载失败在界面上毫无提示（工具就是静默消失）。本插件在启动时写探针：

```
~/.dsh/tandem-state/load.log
```

正常应当长这样（五个工具各一行 `registered`）：

```
... module evaluated
... apply start, codex=...\codex.exe, tools service=object
... registered tandem_status
... registered tandem_delegate
... registered tandem_consult
... registered tandem_check
... registered tandem_reject
```

- 只有 `module evaluated` → `apply` 没被调用（插件未被激活 / 依赖的 `tools` 服务没起来）。
- 有 `REGISTER FAILED` → 那行后面跟着完整堆栈，是 schema 或定义不合法。

### 两个必须知道的坑（都实际踩过）

1. **不能 import `@deepseek-ai/dsh-tools`**：桌面端 profile 的 `node_modules/@deepseek-ai/` 里没有这个包，import 必失败。插件的 `defineTool` 是自带的 `compileSpec` / `compileParameters`（属性级 `required: true` → 对象节点 `required` 数组）。少了这层编译，`register()` 会抛 `required is not supported on type "boolean"`。
2. **`execute` 的返回值整体就是被校验的 value**：DSH 用 `createSuccessResult(exec, tool, returned)` 直接拿返回值去校验 `output.schema`，渲染才由 `output.render(args, value)` 做。返回 `{ content, structuredContent }` 会报 `missing required property "value.ok"`。

## 自测（不经过 DSH）

```bash
node --check index.js
node --check lib/consult.js
node --check lib/acceptance.js
node --check lib/ledger.js
# 机械验收 + 票据单测（含会审给的反例：echo PASS && exit 1、notContains 假阳性、超时）
node test/acceptance.mjs
# 会审闸单测：账本判定、重启不洗白、交付留痕、三个 hook 的装配
node test/guard.test.mjs
# 会审链路单测：默认只走 portdan、failover:true 才补 aisz、pin 同形、tf 退避、状态文件损坏
node test/consult-chain.mjs
# 假 ctx 走一遍 apply，确认五个工具都注册成功
node -e "import('./index.js').then(m=>{const r=[];m.apply({tools:{register:d=>{r.push(d.name);return()=>{}}}});console.log(r)})"
```
