# 公开版与个人版同步关系

本仓库是 **jcompile 公开版**（可发布、可复用底座）；维护者另有一份 **个人版**（下游私有仓库与个人状态，不入本仓库）。两者共享引擎与安全钩子，各自保留本地扩展，改动后按本文件对账。

## 文件归属

| 类别 | 文件 | 同步方向 |
|---|---|---|
| 共享核心（改动成对同步） | 安全钩子 `pretool-shell-checks.js` / `check-commit-gate.js` / `check-powershell-inline.js` / `check-staged-secrets.js`、`label-false-positive.js`、`posttool-hooks.js`、`inject-ledger.js`、`prompt-institution.js`、`record-activity.js`、`record-task-usage.js`、`retro-candidates.js`、`retro-session-end.js`、`usage-report.js`、`validate-config-write.js`、`verify-completion-claims.js`、`verify-institution.js`、`state-gc.js`；`lib/` 通用模块；`compiler/registry-schema.js`、`compiler/hooks.manifest.json`、`compiler/hooks-doctor.js` 的公共部分 | 双向：先在任一侧修，再同步另一侧并各跑测试 |
| 引擎（同一文件、存在已知本地差异） | `compiler/jcompile.js`、`compiler/fixtures/*.json`、`compiler/registry.json`、`compiler/LEDGER.md` | 逐段对齐：个人版多 `report` / 规则 TTL / 个人制度（INS-0019/0021/0026 等），公开版只保留默认制度；同步前先 `diff`，不要整文件覆盖 |
| 公开版独有 | `scripts/install.js`、`scripts/check-public-export.js`、`scripts/check-skills.js`、`skills/`、`commands/`、`retro/`、`rules/ai-workflow.md`、`README.md`、`SYNC.md`、`LICENSE` | 公开版维护；个人版按需引用，不反向导出个人内容 |
| 个人版独有 | 个人制度与 fixtures、平台/外部守卫脚本、`notify-im.js`、`compiler/targets.local.json`、`compiler/pending-mistakes.jsonl`、`compiler/.state/`、`effectiveness-report.js` 等 | 不进入公开版；导出前用 `node scripts/check-public-export.js` 检查 |

## 同步流程

1. 共享文件改动：先在主改仓跑该文件的测试，再把文件复制到另一仓，另一仓跑同套测试。
2. 引擎文件改动：对照 `diff` 只迁移公共逻辑，保留另一侧本地功能；两仓分别跑 `node compiler/jcompile.js test` 与 `doctor`（公开版 `doctor` 只核对已安装端）。
3. 制度与 fixtures：公开版新增/修改的制度需同步规则原文 `rules/ai-workflow.md` 与 `registry.json`/fixtures；个人版特有的触发词和阈值不回写公开版。
4. 导出前：`node scripts/check-public-export.js`、`node scripts/check-skills.js`、`node test-check-public-export.js`、`node compiler/jcompile.js test` 全部通过。
5. 记录：每次同步在个人版变更归档中写明改了哪些共享文件、另一仓是否已同步、测试输出。

## 追溯口径

- 公开版提交记录只体现公开内容；个人版维护记录写在个人版仓库与其本地文档中，不写进本仓库。
- 同一问题的修复在两侧提交哈希可能不同，以共享文件内容与各自测试结果为准，不以提交号为准。