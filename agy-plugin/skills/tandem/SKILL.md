---
name: tandem
description: 按需双 Agent 协作外挂（AGY 主 Agent + 本地 Codex/GPT）：仅当用户明确要求「让 Codex/GPT 盲审/会审方案」「派给 Codex 并行做」「走冻结判据机械验收闭环」，或遇到高风险架构设计需要跨模型第二意见时触发。日常改动与常规并行任务优先使用 Antigravity 原生工具与子代理，不强制拦截。
---

# 双 Agent 协作外挂（tandem-codex）

本插件是**按需使用的跨模型外挂**，不复刻 DSH 的“未审禁止动手”硬拦截，以免拖慢 Antigravity 日常节奏。

`tandem-codex-mcp` 提供 5 个原版 `dsh-tandem` 工具：
- `tandem_status`：查看 Codex 路径、模型、并发上限（默认 3）、工作根白名单（自动包含当前工作区及 `AGY_TANDEM_WORK_ROOTS` 配置目录）与会审状态。
- `tandem_consult`：请本地 Codex(GPT) 作为**独立的跨模型判断者**盲审方案/交付，传 `phase`（`design` / `delivery`），签发带内容指纹的 `reviewId`。
- `tandem_delegate`：将目录隔离、互不依赖的子任务并行派给本地 Codex（每项带 `timeoutMs` 与 `acceptance`）。
- `tandem_check` / `tandem_reject`：对派活产物执行冻结判据的机械验收与失败回灌重做（最多 2 轮）。

## 分工原则
- **日常开发、调研、多文件扇出、浏览器前端验证** → 优先直接用 AGY 原生 `invoke_subagent` / `run_workflow` / `browser`。
- **需要 GPT 跨模型独立第二意见、或明确要把离线目录编码任务分流给本地 Codex** → 再调用 `tandem_*`。
