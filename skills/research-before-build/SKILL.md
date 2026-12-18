---
name: research-before-build
description: Use BEFORE implementing an unfamiliar feature, module, protocol/algorithm, or adding a third-party dependency. First find existing solutions INSIDE this product (PFE — Proudly Found Elsewhere), then survey actively maintained, clearly-licensed open-source solutions on GitHub/package registries (approach, dependencies, issues, CVEs). Reuse/adapt when compatible; build custom only with justification. 当要求实现不熟悉的功能、新模块、接入新协议/算法、引入第三方依赖时触发：先查产品内部是否已有同类职责，再联网查成熟开源方案，确认维护状态、LICENSE、兼容性和 issue 踩坑后再动手。
---

# 先找已有方案（内部 PFE + 外部开源），再动手写代码

## 触发与豁免

- 触发：没做过的功能 / 新模块 / 新协议或算法 / 引入新依赖
- 豁免（一句话说明即可）：bugfix、改配置、写测试、一次性脚本、项目内已有明确同款模式

## 第一阶段：明确职责

用需求描述、现有产品行为和项目的领域语言，一句话说清：这个功能承担什么**职责**、目的是什么、硬约束是什么
（语言/框架版本、运行环境、可接受许可证、接口边界）。职责含义不清时，先向用户问清楚，不要带着猜测往下走。
本 Skill 不授权推翻项目已有的架构决策，也不顺手扩大改动范围。

## 第二阶段：产品内部复查（PFE）

不要只按名字搜，要按**领域概念**搜：行为、调用方、测试、文档、数据流、归属模块；
职责可能跨越组件、服务、工具边界时要跨边界搜。用 Grep/Glob/codegraph 广泛排查。

判断候选看领域含义：它拥有什么职责、服务于什么目的、规则和不变量是什么、生命周期如何。

- 结构或名字不同，不代表不匹配；长得像，也不代表是同一职责。
- 证据足够判断"有/没有合适候选"时就停止搜索，不做无边界调查。

## 第三阶段：外部网络调研

内部没有合适候选，或需要引入新库时，联网调研：

1. GitHub 至少 2-3 组关键词（中英文）；包生态查 Maven Central / npm / PyPI 等；官方文档用 context7
2. 候选不少于 3 个，逐项核对：
   - 维护活跃度：最近提交、发版节奏、未修 CVE
   - LICENSE：优先 MIT / Apache-2.0 / BSD；GPL/AGPL 评估传染性；无 LICENSE 视为不可用
   - 兼容性：语言/框架版本、传递依赖、包体积
   - 质量与坑：测试覆盖、文档质量；用报错关键词搜 issues，看高频未决问题
3. 学习成熟方案的实现思路和依赖选择，但不整段复制来源不明或许可证不兼容的代码；
   借鉴处记录来源 URL 与 LICENSE。

## 第四阶段：选择最小且合理的结果

按优先级：

1. 直接复用内部已有的合适方案
2. 职责本应属于某处 → 改造现有方案
3. 模块化现有方案，暴露可复用的部分（保持其原有职责和行为不变）
4. 采用外部成熟库（LICENSE 与兼容性通过）
5. 以上都不成立 → 明确指出缺口，再自行实现

输出格式：简表列出候选（来源 / LICENSE / 维护状态 / 兼容性 / 关键坑），
给出「内部复用 / 外部引入 / 借鉴自研 / 纯自研」的结论和理由。
复杂选型或有架构影响时，先等用户确认再写代码；小改动把结论压缩成 1-2 行。

> 思路来源：改编自 terryyin/lizard 仓库中的 dough-pfe（Proudly Found Elsewhere）Skill，
> 原文：https://github.com/terryyin/lizard/blob/master/.agents/skills/dough-pfe/SKILL.md
