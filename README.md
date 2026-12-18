# jcompile

把「AI 犯过的错」变成**可执行、可验证、可退役**的制度，再一键装进你的机器与项目。

jcompile 是一套面向 AI 编码 Agent（Claude Code、Codex、DSH）的 AI 工程化默认包：

- **30 条默认制度**（A 机制类 10 条 + B 通用工作约定 20 条），规则原文在 [`rules/ai-workflow.md`](rules/ai-workflow.md)
- **机械强制**：真实可跑的 hook（提交门、时效性拦截、PowerShell 写法检查、敏感材料拦截、JSON 语义写入校验、误报标注、任务上下文注入、自动复盘等）
- **可验证**：每条 hook 制度都带正例 + 反例 fixture，`jcompile test` 回归、`jcompile doctor` 对账
- **可维护**：`jcompile mistake` 把新的 AI 犯错记成制度草稿，而不是只写一句提醒

## 前置条件

- Windows 10/11 + Node.js 18 及以上（v1 只在 Windows 实测；macOS/Linux 未实测，不作承诺）
- Claude Code（主，默认安装）
- 可选：Codex（`--codex`）；Windows 侧 DSH（`--dsh`，需所用 DSH profile 已安装 `@deepseek-ai/dsh-hooks-claude-code` 桥接插件）

## 快速开始

```bash
git clone https://github.com/xzk-abao/jcompile.git
cd jcompile

# 只装 Claude Code（默认）
node scripts/install.js

# 同时接 Codex / Windows 侧 DSH
node scripts/install.js --codex
node scripts/install.js --dsh
node scripts/install.js --codex --dsh

# 可选：给某个项目初始化协作骨架（AGENTS.md / contract.yaml / 任务类型索引模板）
node scripts/install.js --project D:/work/my-project
```

安装器会自检：先跑全量 fixture 回归，再跑 `doctor`（只核对已安装的端），全部通过才报安装完成。

## 安装器会写入什么

| 位置 | 内容 |
|---|---|
| `~/.claude/settings.json` | 合并 `compiler/hooks.manifest.json` 的 Claude 钩子（保留你已有的 hooks 条目；重复运行幂等） |
| `~/.claude/CLAUDE.md` | `<!-- jcompile:begin … -->` 起止标记之间的 30 条默认规则原文（保留标记外的你的内容） |
| `~/.claude/commands/retro.md` | `/retro` 复盘命令（仓库路径已渲染为实际安装路径） |
| `~/.claude/jcompile/reviewer-prompt.md` | 复盘评审子 Agent 提示词（已渲染路径） |
| `~/.claude/skills/research-before-build/SKILL.md`、`incident-docs/SKILL.md` | 两份配套 skill（目标是符号链接时跳过不覆盖） |
| `~/.codex/hooks.json`、`~/.codex/AGENTS.md` | `--codex`：Codex 钩子 + 规则片段（hooks 需在 Codex 中确认信任，`doctor` 会检查 `[hooks.state]`） |
| `~/.config/jcompile/dsh-hooks.json`、`~/.dsh/cordis.patch.yml`、`~/.dsh/AGENTS.md` | `--dsh`：DSH 钩子配置、插件登记（id `jcompile-hooks`）、规则片段 |
| `~/.jcompile/install.json` | 安装清单（已装端、写入文件哈希、仓库路径；供重装迁移和卸载使用） |

所有配置写入都是语义化的（JSON 读入 → 只改目标字段 → 写回 → 回读校验），改动前保留 `.jcompile-bak-<时间戳>` 备份。

## 常用选项

```text
--codex            同时接入 Codex
--dsh              同时接入 Windows 侧 DSH
--project <dir>    为项目初始化 AGENTS.md / contract.yaml / docs/任务类型-制度索引.md 模板（已存在文件不改）
--uninstall        移除安装器写入的受管内容（保留仓库本身、备份文件与内容已变更的文件）
--home <dir>       指定目标用户目录（默认当前用户主目录，便于测试）
--no-verify        跳过安装后的 fixture 回归与 doctor 自检
```

升级：`git pull` 后重新运行同一条 `node scripts/install.js ...` 命令即可（幂等，旧受管条目自动替换）。
卸载：`node scripts/install.js --uninstall`。

## 自检与开发

```bash
node compiler/jcompile.js test                       # 全量 fixture 回归（149 个用例）
node compiler/jcompile.js doctor --targets claude    # 只安装 Claude 时
node compiler/jcompile.js doctor --targets claude,codex,dsh
node compiler/jcompile.js ledger                     # 台账视图（--write 生成 compiler/LEDGER.md）
node compiler/jcompile.js mistake --text "这次 AI 错在哪"   # 记成制度草稿
node compiler/jcompile.js stats                      # 拦截统计 / TTL 候选退役
```

- 引擎、registry / fixture 字段约束、环境变量与平台支持见 [`compiler/README.md`](compiler/README.md)。
- 规则原文（30 条）见 [`rules/ai-workflow.md`](rules/ai-workflow.md)。
- 每次 `mistake` 之后按打印的下一步补正反 fixture，再跑 `test` 与 `doctor`。

## 目录结构

```text
.
├── scripts/install.js      # 安装器（无第三方依赖）
├── rules/ai-workflow.md    # 默认规则包原文（30 条，与 registry 的 INS-xxxx 对应）
├── compiler/               # 制度引擎：registry、manifest、fixtures、test/doctor/ledger
├── lib/                    # hook 共用模块
├── commands/retro.md       # /retro 命令模板（{{JCOMPILE_REPO}} 由安装器渲染）
├── retro/reviewer-prompt.md
├── skills/                 # research-before-build、incident-docs
├── scripts/jcompile-wsl.sh # WSL 下调用 Windows node 的管理入口
├── *.js                    # hook 与工具脚本（入口见 compiler/hooks.manifest.json）
└── test-*.js               # 自测脚本
```

## 范围与边界（v1）

- 默认包只含 A 机制类 + B 通用工作约定 30 条；个人偏好与项目级制度不随包分发，推荐用 `jcompile mistake` 在自己的台账里维护。
- 规则片段写入用户级规则文件；项目级规则请在项目自己的 `docs/任务类型-制度索引.md` 与 `AGENTS.md` 中维护（`--project` 会生成模板）。
- 文档治理（docgov）是独立仓库，默认包不包含；`contract.yaml` 仅作文档占位与项目根识别标记。
- `--dsh` 依赖 DSH 官方桥接插件 `@deepseek-ai/dsh-hooks-claude-code`；未安装该插件的 DSH profile 不会加载钩子（安装器会告警）。

## License

[MIT](LICENSE)
