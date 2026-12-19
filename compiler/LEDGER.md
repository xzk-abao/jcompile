# 制度台账

> 由 `jcompile ledger --write` 从 registry.json 生成，勿手工编辑。
> 更新时间：2026-12-19

## 制度（有载体或需纪律执行，进回归）

| ID | 名称 | 类别 | 载体 | 挂点 | Agent | 状态 | 验证 |
|---|---|---|---|---|---|---|---|
| INS-0001 | 时效性事实必须实时验证 | mechanical | hook | UserPromptSubmit:user-prompt-hooks.js<br>Stop:stop-hooks.js | claude+codex+dsh | active | INS-0001.json |
| INS-0002 | 提交门：commit/push 需用户明确授权 | mechanical | hook | UserPromptSubmit:user-prompt-hooks.js<br>PreToolUse:pretool-shell-checks.js | claude+codex+dsh | active | INS-0002.json |
| INS-0003 | 内联 PowerShell 危险写法必须改 .ps1 | mechanical | hook | PreToolUse:pretool-shell-checks.js | claude+codex+dsh | active | INS-0003.json |
| INS-0004 | 不熟功能先调研再动手 | semantic | hook+skill | UserPromptSubmit:user-prompt-hooks.js | claude+codex+dsh | active | INS-0004.json |
| INS-0005 | 通用目录启动时告警记忆分桶 | mechanical | hook | SessionStart:warn-generic-cwd.js | claude+dsh | active | INS-0005.json |
| INS-0007 | 先 plan 再动手 | semantic | rule | — | claude | active | — |
| INS-0008 | TDD + 看证据 | mechanical | hook | Stop:stop-hooks.js<br>PostToolUse:posttool-hooks.js | claude+codex+dsh | active | INS-0008.json |
| INS-0009 | 命令分级与业务库只读 | governance | rule | — | claude | active | — |
| INS-0010 | 不得擅自启动用户服务 | semantic | rule | — | claude | active | — |
| INS-0011 | 草拟方案不得说成既定 | semantic | rule | — | claude | active | — |
| INS-0012 | 不得编造用户决策 | governance | rule | — | claude | active | INS-0012.json |
| INS-0013 | Web UI 验证纪律 | semantic | rule | — | claude | active | — |
| INS-0014 | 照参考实现必读源码本体 | semantic | rule | — | claude | active | — |
| INS-0016 | 问题/需求完成后归档 | semantic | skill | — | claude | active | — |
| INS-0018 | 敏感材料不提交、禁止 git add . | mechanical | hook | PreToolUse:pretool-shell-checks.js | claude+codex+dsh | active | INS-0018.json |
| INS-0020 | 配置修改必须语义化 | mechanical | hook | PostToolUse:posttool-hooks.js | claude+codex+dsh | active | INS-0020.json |
| INS-0022 | AI 犯错后自动提醒入制度 | mechanical | hook | UserPromptSubmit:user-prompt-hooks.js<br>Stop:stop-hooks.js<br>PostToolUse:posttool-hooks.js | claude+codex+dsh | active | INS-0022.json |
| INS-0023 | 会话启动注入关键制度摘要 | mechanical | hook | SessionStart:inject-ledger.js | claude+codex+dsh | active | INS-0023.json |
| INS-0035 | 误报可标注并统计 | mechanical | hook | UserPromptSubmit:user-prompt-hooks.js | claude+codex+dsh | active | INS-0035.json |
| INS-0040 | 全局钩子不得跨项目读取个人知识库索引 | governance | rule | — | claude | active | — |
| INS-0041 | 调研材料须如实标注阅读深度 | semantic | rule | — | claude | active | — |
| INS-0042 | 自动化机制默认跨 Agent/工具可移植 | semantic | rule | — | claude | active | — |
| INS-0043 | 设计稿交付前逐条对照调研结论与已确认原则 | semantic | rule | — | claude | active | — |
| INS-0044 | 常驻/开机自启类交付须提供状态与关闭入口 | semantic | rule | — | claude | active | — |
| INS-0047 | 制度 agents 登记须与 manifest 实挂点一致 | mechanical | rule | — | claude | active | 豁免 |
| INS-0048 | 公开导出前须过脱敏与完整性检查 | governance | rule | — | claude | active | — |

## 合并组（只合并维护入口与上下文展示，成员保留原 ID 追溯）

- **用户意图与决策真实性**（user-intent）：INS-0011 草拟方案不得说成既定；INS-0012 不得编造用户决策
- **Hook 开发规范与测试模板**（hook-dev）：INS-0038 文本匹配类钩子必须过滤系统回显与子 Agent 回传；INS-0039 匹配类钩子 fixtures 用真实长句样本
- **引擎开发契约与自动测试**（engine-contract）：INS-0040 全局钩子不得跨项目读取个人知识库索引；INS-0047 制度 agents 登记须与 manifest 实挂点一致

## 行为教训（一次踩坑的记录，用于提醒，不做接线预期）

| ID | 名称 | 类别 | 载体 | 挂点 | Agent | 状态 | 验证 |
|---|---|---|---|---|---|---|---|
| INS-0033 | 修改 Office 文件后须另存重开并渲染核验 | truth | rule | — | claude | active | — |
| INS-0034 | MCP 工具名从工具清单原样取，不手工拼层级 | truth | rule | — | claude | active | — |
| INS-0037 | 采集与文档分离：钩子只写本机状态日志 | truth | rule | — | claude | active | — |
| INS-0038 | 文本匹配类钩子必须过滤系统回显与子 Agent 回传 | truth | rule | — | claude | active | — |
| INS-0039 | 匹配类钩子 fixtures 用真实长句样本 | truth | rule | — | claude | active | — |

⚑ = 高优先级、可编译候选（目前仍是文字规则）。
