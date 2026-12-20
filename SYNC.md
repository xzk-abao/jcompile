# 公开版与个人版同步关系

本仓库是 **jcompile 公开版**（可发布、可复用底座）；维护者另有一份 **个人版**（下游私有仓库与个人状态，不入本仓库）。两者共享核心模块、各自保留本地扩展；具体归属以维护者私有仓的 `compiler/sync-policy.json` 为唯一清单，公开仓不携带个人清单。

## 文件归属

| 类别 | 范围 | 同步方向 |
|---|---|---|
| 共享核心 | 安全钩子 `pretool-shell-checks.js` / `check-commit-gate.js` / `check-powershell-inline.js` / `check-staged-secrets.js` / `check-trust-gate.js`、提交授权 `flag-commit-authorization.js`、`label-false-positive.js`、`posttool-hooks.js`、`inject-ledger.js`、`inject-task-context.js`、`prompt-institution.js`、`record-activity.js`、`record-task-usage.js`、`retro-candidates.js`、`retro-session-end.js`、`usage-report.js`、`validate-config-write.js`、`verify-completion-claims.js`、`verify-institution.js`、`state-gc.js`；docgov 钩子 `docgov-on-edit.js` 与 `doc-health-if-present.js`；`compiler/registry-schema.js`、`compiler/hooks.manifest.json`、共享 fixtures（INS-0003/0018/0023 与 ledger）；`lib/` 通用模块（含 `turn-evidence.js`、`institution-trigger.js`、`task-context.js`、`block-log.js`、`redact.js`、`state-gc` 依赖的状态模块等）；共享自测 `test-docgov-trust.js`、`test-dsh-runtime.js`、`test-hook-contracts.js`、`test-state-gc.js`、`test-turn-evidence.js`、`test-parse-exceptions.js`、`test-publish-guards.js`、`test-registry-schema.js` | 双向：先在任一侧修改并跑该文件测试，再原样复制到另一侧并跑同套测试 |
| 允许差异 | `compiler/jcompile.js`、`compiler/hooks-doctor.js`、`compiler/hooks-render.js`、`compiler/registry.json`、`compiler/LEDGER.md`、`compiler/README.md`、fixtures（INS-0001/0002/0004/0005/0008/0012/0020/0022/0035，个人版多平台/守卫/个人制度，公开版只保留默认制度）、`stop-hooks.js`、`user-prompt-hooks.js`、`prompt-checks.js`、`verify-timeliness-claims.js`、`check-prior-art.js`、`check-timeliness.js`、`warn-generic-cwd.js`、`lib/retro-trigger.js`、`lib/system-echo.js`、`effectiveness-report.js`、`retro-digest.js`、`README.md`、`SYNC.md`、`.gitignore`、`commands/retro.md`、`retro/reviewer-prompt.md`、`scripts/jcompile-wsl.sh`、`test-check-powershell-inline.js`、`test-hooks-doctor.js`、`test-hooks-fixes.js`、`test-jcompile-stats.js` | 逐段对齐，不整文件覆盖；私有清单记录个人/公开双方内容指纹，任一侧变化都需维护者复核 |
| 公开版独有 | `scripts/install.js`、`scripts/check-public-export.js`、`scripts/check-skills.js`、`test-check-public-export.js`、`test-check-skills.js`、`skills/`、`rules/ai-workflow.md`、`LICENSE`、`.gitattributes` | 只在公开版维护；个人版按需引用，不反向导出个人内容 |
| 个人版独有 | 个人制度与 fixtures（INS-0019/0021/0026/0027/0029/0036）、`verify-platform-claim.js`、`check-outward-placeholders.js`、`flag-delete-authorization.js`、`notify-im.js`、`compiler/pending-mistakes.jsonl`、`compiler/targets.local.json`、`compiler/patches/`、`compiler/check-sync.js`、`compiler/sync-policy.json`、`eval/` 评估工具与语料、`test-effectiveness-report.js`、`test-retro-digest.js`、`test-sync.js`、`test-task-context-eval.js` 等 | 不进入公开版；导出前用 `node scripts/check-public-export.js` 检查 |

运行态（`.git/`、`.jcompile-state/`、`compiler/.state/`、`compiler/.jcompile-last-test*.json`、本机自动生成的运行态状态文件与 `*.bom.ps1`）不纳入双仓同步核对。

## 同步流程

1. 共享文件改动：先在主改仓跑该文件的测试，再复制到另一仓并跑同套测试。
2. 允许差异文件：对照 `diff` 只迁移公共逻辑，保留另一侧本地功能；公开仓修改后由维护者更新私有清单中的基线指纹。
3. 制度与 fixtures：公开版新增/修改的制度需同步 `rules/ai-workflow.md`、`registry.json` 与 fixtures；个人版特有的触发词、阈值和个人制度不回写公开版。
4. 导出前：`node scripts/check-public-export.js`、`node scripts/check-skills.js`、`node test-check-public-export.js`、`node test-check-skills.js`、`node compiler/jcompile.js test` 全部通过；共享证据/故障策略自测见 `compiler/README.md`。
5. 维护者在私有仓运行 `node compiler/check-sync.js <公开仓根目录>`，覆盖整个仓库（仅排除运行态与构建依赖目录），应输出 0 异常。
6. 记录：每次同步在个人版变更归档中写明改了哪些共享文件、另一仓是否已同步、测试输出。

## 追溯口径

- 公开版提交记录只体现公开内容；个人版维护记录写在个人版仓库与其本地文档中，不写进本仓库。
- 同一问题的修复在两侧提交哈希可能不同，以共享文件内容与各自测试结果为准，不以提交号为准。
- 公开版测试不执行外部守卫集成测试；外部守卫仅属于个人版运行环境，不随公开包分发。