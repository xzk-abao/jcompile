# jcompile

把「AI 犯过的错」变成**可执行、可验证、可退役**的制度，再一键装进你的机器与项目。

jcompile 是一套面向 AI 编码 Agent（Claude Code、Codex、DSH）的 AI 工程化默认包：

- **31 条默认制度**（A 机制类 10 条 + B 通用工作约定 20 条 + 公开导出检查 1 条），规则原文在 [`rules/ai-workflow.md`](rules/ai-workflow.md)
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

安装器会自检：先跑全量 fixture 回归，再跑 `doctor`（只核对已安装的端），接线与宿主信任全部通过才报安装完成；Codex 钩子未信任/信任失效时安装器以非零退出并说明“配置已写入并接线核对，但钩子不会执行”，`--no-verify` 时只写“安装写入完成但未自检”。

## 安装器会写入什么

| 位置 | 内容 |
|---|---|
| `~/.claude/settings.json` | 合并 `compiler/hooks.manifest.json` 的 Claude 钩子（保留你已有的 hooks 条目；重复运行幂等） |
| `~/.claude/CLAUDE.md` | `<!-- jcompile:begin … -->` 起止标记之间的 31 条默认规则原文（保留标记外的你的内容） |
| `~/.claude/commands/retro.md` | `/retro` 复盘命令（仓库路径已渲染为实际安装路径） |
| `~/.claude/jcompile/reviewer-prompt.md` | 复盘评审子 Agent 提示词（已渲染路径） |
| `~/.claude/skills/research-before-build/SKILL.md`、`incident-docs/SKILL.md`；`~/.agents/skills/…` 同名副本 | 两份配套 skill（Claude Code 读 `.claude/skills`，Codex 用户级发现位置 `.agents/skills`；任一目标目录是符号链接时跳过不覆盖） |
| `~/.codex/hooks.json`、`~/.codex/AGENTS.md` | `--codex`：Codex 钩子 + 规则片段（hooks 需在 Codex 中确认信任，`doctor` 检查 `[hooks.state]`，未信任/禁用/哈希不符报 ERROR 并失败） |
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
node compiler/jcompile.js test                       # 全量 fixture 回归（184 个用例）
node scripts/check-public-export.js                  # 公开导出检查（脱敏 + registry 完整性 + 运行态文件）
node test-check-public-export.js                     # 公开导出检查自测
node scripts/check-skills.js                         # Skills 可移植性检查（frontmatter + 宿主发现目录声明）
node test-check-skills.js                            # Skills 检查自测
node state-gc.js [--days 30]                         # 状态目录清理预览（只读；--apply 只清临时/遗留/陈旧锁）
node test-state-gc.js                                # 状态清理自测
node test-registry-schema.js                         # schema 枚举与 registry.note 一致性自测
node compiler/jcompile.js doctor --targets claude    # 只安装 Claude 时
node compiler/jcompile.js doctor --targets claude,codex,dsh
node compiler/jcompile.js ledger                     # 台账视图（--write 生成 compiler/LEDGER.md）
node compiler/jcompile.js schema [--write]           # 打印/刷新 registry.note（由 compiler/registry-schema.js 生成）
node compiler/jcompile.js mistake --text "这次 AI 错在哪"   # 记成制度草稿
node compiler/jcompile.js stats                      # 拦截统计 / TTL 候选退役
```

- 引擎、registry / fixture 字段约束、环境变量与平台支持见 [`compiler/README.md`](compiler/README.md)。
- 规则原文（31 条）见 [`rules/ai-workflow.md`](rules/ai-workflow.md)。
- 每次 `mistake` 之后按打印的下一步补正反 fixture，再跑 `test` 与 `doctor`。

## 目录结构

```text
.
├── scripts/install.js      # 安装器（无第三方依赖）
├── scripts/check-skills.js # Skills 可移植性检查
├── scripts/check-public-export.js # 公开导出检查
├── state-gc.js             # 状态目录清理预览/受控清理
├── SYNC.md                 # 公开版与个人版同步关系
├── rules/ai-workflow.md    # 默认规则包原文（31 条，与 registry 的 INS-xxxx 对应）
├── compiler/               # 制度引擎：registry、manifest、fixtures、test/doctor/ledger
├── lib/                    # hook 共用模块
├── commands/retro.md       # /retro 命令模板（{{JCOMPILE_REPO}} 由安装器渲染）
├── retro/reviewer-prompt.md
├── skills/                 # research-before-build、incident-docs
├── scripts/jcompile-wsl.sh # WSL 下调用 Windows node 的管理入口
├── *.js                    # hook 与工具脚本（入口见 compiler/hooks.manifest.json）
└── test-*.js               # 自测脚本
```

## 跨宿主能力矩阵（v1）

| 能力 | Claude Code | Codex | Windows 侧 DSH |
|---|---|---|---|
| 规则加载 | `~/.claude/CLAUDE.md` 写入受管规则片段，项目 `CLAUDE.md` 用 `@AGENTS.md` 引入 | `~/.codex/AGENTS.md` 写入同一规则片段（2026-12-19 `codex exec` 探针确认加载）；项目 `AGENTS.md` 由 Codex 读取（未专项实测） | `~/.dsh/AGENTS.md` 写入规则片段（未实跑验证） |
| Skills | 已配置 `~/.claude/skills/`，已校验 frontmatter | 已配置 `~/.agents/skills/`（公开版安装器写入）；2026-12-19 在临时项目实测 Codex 发现并调用项目 `.agents/skills/probe-skill`，返回预期 token | 未验证发现机制 |
| Hooks 接线 | 已配置：PreToolUse / UserPromptSubmit / PostToolUse / Stop / SessionStart / SessionEnd | 已配置并完成宿主信任：PreToolUse / UserPromptSubmit / PostToolUse / Stop / SessionStart；无 SessionEnd | 已配置：PreToolUse / UserPromptSubmit / PostToolUse / Stop（经官方桥）；Stop 用会话日志补回复 |
| 事件实际触发 | 已实测（本机日常使用） | 2026-12-19 `codex exec` 探针已实测全部五个已注册事件：SessionStart（会话日志含制度摘要）、UserPromptSubmit（prompt/taskctx 状态）、PreToolUse（提交门 deny 并入 block-events）、PostToolUse（activity 时间线）、Stop（INS-0008 拦截并入 block-events） | 未实测整条插件链路（仅配置生成、doctor 静态对账、钩子进程探针；2026-12-20 WSL 原生 Linux node 跑 `test-dsh-runtime.js` 9/9） |
| Subagents | 宿主原生能力，规则不提供权限隔离 | 宿主原生能力，权限受宿主控制 | 未验证 |

判断「已生效」以 `jcompile doctor` 的生效层级为准：配置写入 → 接线核对 → 宿主信任（Codex）→ 事件实际触发（Codex 以 2026-12-19 探针证据为准，doctor 不执行宿主探针）。

## 状态目录与清理

状态统一在 `compiler/.state/`（Windows）或 `<工作区>/.jcompile-state/`（WSL/DSH）。活动时间线只记能力标签与结果分类，不保存命令、查询词、URL、路径或返回正文；提问状态与任务状态按项目+会话隔离，普通提问不存原文；Stop 证据读取统一走 `lib/turn-evidence.js`（支持 Claude/Codex transcript 或本机 activity；成功须有明确成功信号，查询还需非空正文，失败/超时/未知结果不算）。`node state-gc.js` 默认只读预览过期临时文件（activity / prompt / taskctx / 旧平铺 retro / 陈旧锁），`--apply` 只删除这几类并受路径越界保护；`usage`、`block-events`、`fp-*`、`mistake-receipts`、`commit-gate-token` 等授权/评估/审计证据与 `projects/` 下项目台账永不自动清理，过期授权条目只统计。

## 范围与边界（v1）

- 默认包含 A 机制类 + B 通用工作约定 + 公开导出检查 31 条；个人偏好与项目级制度不随包分发，推荐用 `jcompile mistake` 在自己的台账里维护。
- 规则片段写入用户级规则文件；项目级规则请在项目自己的 `docs/任务类型-制度索引.md` 与 `AGENTS.md` 中维护（`--project` 会生成模板）。
- 复盘候选默认保持 `pending` 待用户确认；项目若手动创建 `docs/retro-auto/observations.md` 并写入 `<!-- retro-auto: enabled -->` 启用标记，`auto-triage` 才会把「文档/知识更新」类、置信度非低、有具体落点且落点不涉及规则/制度/钩子/脚本/skill/memory 的候选以 `observed` 状态追加到该页（未经用户确认、不作规则依据），踩坑/制度等其余候选保持待拍板（制度类高优先），未启用项目跳过。
- 文档治理（docgov）是独立仓库，默认包不包含；`contract.yaml` 仅作文档占位与项目根识别标记。全局 `docgov-on-edit.js` / `doc-health-if-present.js` 仅在用户级信任清单（`~/.config/docgov/trusted-projects.json`）登记且可执行闭包哈希未变化时运行项目脚本；`check-trust-gate.js` 阻止 Agent 自行执行 docgov 信任写操作（shell 文本与文件工具改写，Claude/Codex 均已接线）。
- `--dsh` 依赖 DSH 官方桥接插件 `@deepseek-ai/dsh-hooks-claude-code`；未安装该插件的 DSH profile 不会加载钩子（安装器会告警）。
- **未实跑**：Windows 侧 DSH 当前只验证到配置生成、`doctor` 静态对账与钩子进程探针，未在真实 DSH 进程里实跑整条插件链路。
- **人工验收未完成**：已通过的是机制验收（临时 home 安装/卸载/幂等 + 全量 fixture + `doctor` 三端 PASS）；干净 Windows 用户或干净机器按本 README 从零走查尚未完成，在完成前不宣称 v1 可直接交给陌生人使用。

## 常见问题

### `git push` 走 HTTPS 超时

GitHub HTTPS 443 在部分网络下直连会超时，可改用 SSH over 443：在 `~/.ssh/config` 配置

```text
Host github.com
  HostName ssh.github.com
  Port 443
  User git
```

然后把远端改为 SSH：`git remote set-url origin git@github.com:xzk-abao/jcompile.git`，再 `git push -u origin main`。

## License

[MIT](LICENSE)
