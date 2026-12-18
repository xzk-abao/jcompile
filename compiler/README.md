# jcompile — 制度编译器

把「AI 犯过的错」变成**可执行、可验证、可退役**的制度：台账（`registry.json`）+ 回归测试（`fixtures/`）+ 接线对账（`doctor`）。

制度条数与正反 fixtures 以 `registry.json`、`LEDGER.md`（由 registry 生成，勿手工改）与 `jcompile test` 输出为准。

> 安装与首次使用见仓库根 `README.md`。本文件是引擎与台账格式说明。

## 用法

```bash
node compiler/jcompile.js ledger [--write]     # 台账视图；--write 生成 compiler/LEDGER.md
node compiler/jcompile.js test [ID]            # 跑 fixtures 回归；不传 ID 跑全部 active + challenged 制度（写全量记录），传 ID 写独立单项记录
node compiler/jcompile.js doctor [--targets claude,codex,dsh]   # 对账 registry ↔ hook 脚本 ↔ 宿主接线 ↔ 回归覆盖/指纹
node compiler/jcompile.js mistake --text "…"   # AI 犯错时：记成制度草稿，或归入已有制度；成功写入后落执行回执
node compiler/jcompile.js pending [--all]      # AI 犯错待处理队列；--mark <序号> --as <INS-xxxx|dismissed> 标记处理结果
node compiler/jcompile.js status <ID> <active|challenged|dormant|retired> [--reason "…"] [--force]
node compiler/jcompile.js stats [--days 30] [--stale-days 90]   # 每制度拦截数 / 最近触发 / TTL 候选退役
```

退出码 `0` 表示没有错误（仍可能有 WARN），检查失败返回 `1`，参数或清单错误返回 `2`。

`doctor` 默认核对三端（Claude / Codex / DSH）；只安装部分端时用 `--targets`（或环境变量 `JCOMPILE_TARGETS`）限定已安装的端，例如默认安装后运行 `node compiler/jcompile.js doctor --targets claude`。

独立检查与自测：

```bash
node compiler/hooks-doctor.js --target all      # 只跑接线对账（Windows 下；只查 DSH 可用 --target dsh）
node --test test-hooks-doctor.js                 # 接线检查器 + Stop 分派回归
node test-jcompile-stats.js                      # 拦截统计纯函数回归
node test-parse-exceptions.js                    # parseExceptions 纯函数回归
node test-check-powershell-inline.js             # 内联 PowerShell 钩子回归
node test-hooks-fixes.js                         # 钩子关键修复回归
node test-dsh-runtime.js                         # DSH 原生 Linux node 运行时冒烟（WSL 下运行）
```

### 三端接线

- 接线由 `node scripts/install.js` 写入（`--codex`、`--dsh` 可选）。`doctor` 与 `hooks-doctor.js` 只读配置，绝不改配置。
- 按 `compiler/hooks.manifest.json` 核查事件、matcher、同步 node 命令、脚本真实路径、超时与重复或额外挂载。Codex 的空缺 matcher 与 `*` 等价。缺文件、非 UTF-8 或坏 JSON 均失败。DSH 的 Stop 由 `stop-hooks.js` 从 DSH 会话日志补 `last_assistant_message`。
- Claude 配置默认 `~/.claude/settings.json`；Codex 默认 `~/.codex/hooks.json` 与 `~/.codex/config.toml`；DSH 在 Windows 默认 `~/.config/jcompile/dsh-hooks.json`（`~/.dsh/cordis.patch.yml` 以 `jcompile-hooks` 登记桥接插件 `@deepseek-ai/dsh-hooks-claude-code`）。仅 Windows 缺省 DSH 文件不存在时，会读未入库的 `compiler/targets.local.json` 的 `dsh_hooks` 或自动发现 WSL 发行版里的 `~/.config/jcompile/dsh-hooks.json`（唯一候选直接采用，多个候选告警并回落默认路径，用 `JCOMPILE_DSH_HOOKS` 指定）。
- `node compiler/hooks-render.js --target dsh` 输出 WSL 用 DSH hooks JSON；`--check` 与现有文件对比，不一致退出 1；`--out` 只新建文件不覆盖。`--hooks-root` 可传带空格的盘符路径、WSL 路径或 WSL UNC；普通网络共享请传挂载点。
- registry 变更（新增条目、改状态等）后需 `node compiler/jcompile.js ledger --write` 刷新 `LEDGER.md`；rule/skill 类制度 `source` 用相对 `compiler/` 的文件路径加 `#INS-xxxx` 锚点（须含路径分隔符），doctor 会核对出处文件存在。

## 目录

```
compiler/
├── registry.json          # 唯一事实源：每条制度一个 id
├── hooks.manifest.json    # 宿主接线清单（事件 / 脚本 / 各端 matcher 与 timeout）
├── fixtures/              # 每条 hook 制度的正例 + 反例
├── jcompile.js            # 引擎（无第三方依赖）
├── hooks-doctor.js        # 接线对账器（也是 hooks-render 的依赖）
├── hooks-render.js        # DSH hooks JSON 渲染
├── LEDGER.md              # 生成的台账视图
├── .jcompile-last-test*.json         # 回归测试记录（运行时产物，已 gitignore）
└── README.md
```

## 一条制度长什么样

```json
{
  "id": "INS-0001",
  "name": "时效性事实必须实时验证",
  "scope": "global",
  "class": "mechanical",              // mechanical | semantic | truth | governance
  "carrier": "hook",                  // rule | hook | hook+skill | skill | hook+rule
  "severity": "high",
  "trigger": "提问或回复含版本/价格/UI 路径断言",
  "action": "命中注入规则；Stop 拦截未验证断言",
  "wire": [
    { "event": "UserPromptSubmit", "script": "user-prompt-hooks.js" },
    { "event": "Stop", "script": "stop-hooks.js" }
  ],
  "exceptions": ["本轮已验证内容", "静态知识"],
  "fixtures": "fixtures/INS-0001.json",
  "status": "active",
  "source": "../rules/ai-workflow.md#INS-0001",
  "agents": ["claude", "codex", "dsh"]
}
```

`status`：`draft` / `active` / `challenged`（误报待修）/ `dormant`（未挂载）/ `retired`。

字段约束（doctor 校验）：`scope`=global/project/machine、`class`=mechanical/truth/semantic/governance、`carrier`=rule/hook/hook+skill/skill/hook+rule、`severity`=critical/high/medium/low、`status`=上述枚举、`agents` 取 claude/codex/dsh；`wire.event` 必须为已知事件；`wire.matcher` / `wire.codex_matcher` 可选字符串（分别核对 Claude settings 与 Codex hooks.json 的 group matcher）。枚举/类型错误为 ERROR，非 truth 制度 `trigger`/`action` 为空为 WARN。

状态转 `active` 门禁：`status <ID> active` 先校验字段与非空 `trigger`/`action`；hook 类还要求有 wire、fixtures 且同时有正例与反例，并通过与当前内容指纹一致的回归测试；`retired` 不能直接恢复，需显式 `--force` 并在 `--reason` 说明。

## fixture 格式

两种模式可混用。

**cases** — 每个用例独立沙箱，喂 payload 给 hook，断言输出：

```json
{
  "institution": "INS-0001",
  "hooks": ["user-prompt-hooks.js", "stop-hooks.js"],
  "cases": [
    {
      "name": "未验证断言 → 拦截",
      "hook": "stop-hooks.js",
      "payload": {},
      "transcript": [
        { "type": "user", "message": { "content": "这个库什么版本" } },
        { "type": "assistant", "message": { "content": [{ "type": "text", "text": "现在最新版本是 5.2。" }] } }
      ],
      "expect": { "decision": "block" }
    }
  ]
}
```

**scenarios** — 同一个沙箱内按顺序执行，验证有状态制度（提交门授权写入 → 校验）：

```json
{
  "scenarios": [
    {
      "name": "用户说提交 → 同 session 放行",
      "steps": [
        { "hook": "flag-commit-authorization.js", "payload": { "prompt": "帮我提交", "session_id": "s1" } },
        { "hook": "check-commit-gate.js", "payload": { "tool_name": "Bash", "tool_input": { "command": "git commit -m x" }, "session_id": "s1" }, "expect": { "decision": "allow" } }
      ]
    }
  ]
}
```

断言字段：`decision`（allow/deny/ask/block）、`context`（present/absent）、`contextContains`、`exitCode`、`stderrContains`。

执行协议断言先于业务断言：进程必须有正常退出码与合法 JSON 输出（默认 `exitCode=0`；stdout 非空必须是合法 JSON；期望 deny/ask/block、context present 或 contextContains 时必须提供合法 JSON 输出）；未指定 `exitCode` 时非零退出、异常输出或静默无输出都不算 allow。

`${TMPDIR}` 替换为该用例沙箱路径；`files` 可在沙箱预置文件（路径必须落在沙箱内，`../` 与绝对路径被拒绝）。hook 在沙箱副本中以沙箱为 cwd 执行，子进程环境剥离含 `KEY/TOKEN/SECRET/PASSWORD/PASSWD/CREDENTIAL/AUTH` 的宿主变量，再由 fixture 的 `env` 显式补充；不污染真实 token 与日志。

## AI 犯错后的流程

```bash
# 已有制度能覆盖这次错误 → 归入并标 challenged，等补反例
node compiler/jcompile.js mistake --id INS-0001 --text "又拿训练数据回答版本号"

# 新错误 → 生成制度草稿
node compiler/jcompile.js mistake --text "AI 编造了一个不存在的配置项" \
  --class truth --carrier rule --severity high
```

`--hook <脚本> --event PreToolUse` 同时生成 wire 骨架；`--dry-run` 只打印不落盘，也不产生执行回执。`--exceptions "出口1；出口2"` 记录例外/确认出口。

作用域与回执：`mistake` 缺省按 `--cwd`（默认进程 cwd）解析到的项目根归 `scope=project`（写入 `project_root`/`project_key`），无项目根时归 `global`；可用 `--scope global|project|machine` 显式指定。成功写入 registry 后向状态目录（win32 为 `compiler/.state/`，WSL/DSH 为 `<工作区>/.jcompile-state/`）的 `mistake-receipts.jsonl` 追加执行回执（`--session <id>` 绑定会话）；`verify-institution.js` 只认该会话本轮存在且在 registry 中能找到对应 ID 的非 dry-run 回执。

固定三步：① 在 `fixtures/` 补正例与反例（没有反例的制度不算编译完成）；② 跑 `node compiler/jcompile.js test <ID>` 与 doctor；③ 接线由安装器或人工按 manifest 落地，doctor 对账。

`challenged` 状态的制度仍进入默认全量回归（与 `active` 一并覆盖）。

## 平台支持（Windows v1）

| 能力 | 正式入口 |
|---|---|
| 完整台账、doctor、全量回归 | Windows Node（`node compiler/jcompile.js ...`） |
| Claude Code 接线 / 运行 | Windows（`scripts/install.js` 写入 `~/.claude/settings.json`） |
| Codex 接线 / 运行 | Windows（`--codex`；hooks 需在 Codex 中信任，doctor 检查 `[hooks.state]`） |
| DSH 接线 / 运行 | Windows 侧 DSH（`--dsh`：`~/.config/jcompile/dsh-hooks.json` + `~/.dsh/cordis.patch.yml`），桥接插件 `@deepseek-ai/dsh-hooks-claude-code` 需已装在所用 profile |
| WSL 调用管理命令 | `bash scripts/jcompile-wsl.sh doctor\|test\|ledger\|stats\|pending`（调用 Windows node） |
| WSL 侧 DSH 接线检查 | WSL Linux node + `compiler/hooks-doctor.js --target dsh` |
| DSH 原生 Linux node 冒烟 | `node test-dsh-runtime.js` |

- macOS/Linux 未实测，不作承诺。
- 测试记录写 `runtime: {platform, node, execPath}`；非 Windows 平台另存 `.jcompile-last-test.<platform>.json`，`passingTestFor` 只认与当前平台一致或 win32 基线的记录。
- 状态目录：`lib/state-dir.js` 在 win32 用 `compiler/.state/`，在 WSL/DSH 用 `<CLAUDE_PROJECT_DIR|cwd>/.jcompile-state/`（沙箱限制只能写工作区）。

## 边界

- **只读配置**：`jcompile` / `hooks-doctor` 只读 `settings.json`、`hooks.json`、`config.toml`、`dsh-hooks.json`，不自动改接线（只有 `scripts/install.js` 按用户显式运行写入，且保留已有条目、改前备份）。doctor 按命令中脚本 token 的 realpath 精确比对（同名脚本放在别处不算接线）；wire 带 `matcher` 时核对 Claude settings 的 group matcher；Codex 信任逐事件核对：按 Codex `hook_hash` 算法计算每个 handler 的当前哈希，比对 `config.toml` 的 `[hooks.state]` 对应键的 `trusted_hash` 与 `enabled`，缺记录/缺哈希/不一致/未启用分别 WARN。
- **测试记录可追溯**：`test` 不传 ID 写全量记录并计算每条制度内容指纹（registry 条目、fixture、hook 脚本与 `lib/`），传 ID 写独立单项记录；doctor 要求存在全量记录、覆盖所有 active/challenged 且有 fixtures 的制度；台账/hook/fixture 变化后旧指纹失效，会提示重跑。
- **拦截统计口径**：doctor 只报用户明确标注的误报数及其占全部拦截比例（真实误报率下限）；Agent 标注的疑似误报单独统计待用户确认；未标注不代表正确拦截。
- **hook 必须 fail-open**：异常静默放行，不能阻塞会话；测试覆盖允许路径。
- **治理类不机械化**：价值观边界只进规则 checklist，不进 hook。
- **fixtures 同时是误报台账**：发现误报，先加反例让它失败，再修 hook 或加豁免。
- **CLI 可 require 约定**：把 CLI 脚本改造成可单测纯函数时，命令分发必须包在 `if (require.main === module)` 内；模块末尾导出纯函数。

## 环境变量（测试/隔离用）

- `JCOMPILE_REPO` 覆盖 hook 仓库路径；`JCOMPILE_REGISTRY` 覆盖 registry；`JCOMPILE_PENDING` 覆盖待处理队列；`JCOMPILE_FP_LABELS` / `JCOMPILE_FP_SUSPECTED` 覆盖误报/疑似误报文件；`JCOMPILE_LAST_TEST` / `JCOMPILE_LAST_TEST_SINGLE` 覆盖全量/单项测试记录；`JCOMPILE_SETTINGS` / `JCOMPILE_CODEX_HOOKS` / `JCOMPILE_CODEX_CONFIG` / `JCOMPILE_DSH_HOOKS` 覆盖对账用配置路径；`JCOMPILE_TARGETS` 或 `doctor --targets` 限定核对端；`TASK_USAGE_STATE`（优先）/ `JCOMPILE_STATE_DIR` 覆盖状态根目录（含执行回执）。
- 隔离实写（如验证 `mistake` 落盘）必须用工具真正读取的变量：`JCOMPILE_REGISTRY` 与 `JCOMPILE_STATE_DIR`（必要时加 `JCOMPILE_PENDING` / `JCOMPILE_LAST_TEST`）一起指向临时副本，且传绝对路径；`JCOMPILE_REPO` 只影响 hook 仓库根，不重定向 registry。
- `jcompile status --force` 仅用于显式跳过转正门禁（`retired → active` 或强制恢复）；`retired → active` 必须同时给 `--reason`，会在 history 中留痕。
