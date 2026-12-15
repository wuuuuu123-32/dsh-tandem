# Antigravity (AGY) 适配版说明（`agy` 分支）

本分支在原版 `dsh-tandem` 基础上新增 **Antigravity 按需 MCP 桥接插件**（位于 `agy-plugin/`）：

- 零依赖 stdio MCP Server（`scripts/mcp-server.mjs`）：完整暴露 `tandem_status`、`tandem_delegate`、`tandem_consult`、`tandem_check`、`tandem_reject` 5 个工具。
- 针对 Antigravity 调整为**按需外挂**（`reviewGuardNotice: 'off'`），不阻塞 AGY 原生工具与子代理日常流程。

## 一键安装到 Antigravity

```powershell
powershell -ExecutionPolicy Bypass -File .\agy-plugin\install-agy.ps1
```

如果将插件安装到 `~/.gemini/config/plugins/tandem-codex`，请设置环境变量：
- `AGY_TANDEM_DIR`：指向本仓库根目录（含 `index.js`）
- `AGY_TANDEM_WORK_ROOTS`（可选）：额外允许的工作目录列表，多个目录用 `;` 分隔

> 完整 Antigravity 插件合集与 `gemlatch-web` 省额闭环请见总库：[wuuuuu123-32/agy-kit](https://github.com/wuuuuu123-32/agy-kit)。
