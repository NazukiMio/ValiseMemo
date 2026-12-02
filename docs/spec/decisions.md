# 流程决策日志（MakeAUsefulSlop）

只记开发流程的取舍。产品设计决策仍记在 `docs/08_roadmap.md` §8.4。

| 日期 | 决定 | 原因 | 推翻第几行 |
| :--- | :--- | :--- | :--- |
| 2026-11-28 | 套餐：标准（preset=medium），模块 delivery、critique:brief、review、security:full、prompt；不设 high_risk_paths，门禁不锁定 | 隐私是产品核心，需要完整安全清单；packages/prompts 有给模型的提示词；沿用 lab 的编排与审计会话，不额外加锁定的摩擦 | — |
| 2026-11-28 | 模型路由：Opus 主会话只做规划、判断与验收（验收不降级）；Haiku 做检索/总结/分类/简单测试；Sonnet 做有机械终点线的常规实现、读码、小改动审稿、文档、基准跑数；core compile/retrieve/store、提示词、隐私/IAM、正式审计留在 Opus；Sonnet 因能力原因验收失败一次即升 Opus；Fable 禁用 | 用户要求节约用量且不降质量，与 lab 的 CLAUDE-ROUTING.md 一致 | — |
| 2026-11-28 | 门禁基线：脱敏测试与历史 review 里的 14 处假密钥用 `.gitleaksignore` 按单条指纹忽略，不放宽规则；Hermes 3 处吞掉报错改成只捕获具体错误或记日志；TS 暂不加 eslint | 假密钥是脱敏测试的必需样例；吞错是真问题；加 TS lint 会扩大范围 | — |
| 2026-11-28 | 摘掉自动提交门禁（由用户手动撤销 core.hooksPath；插件不允许 AI 改），保留 `.guardrails/` 与全量检查脚本，交付前手动跑；TS 暂不接 lint，全量检查里 TS lint 一项按已知未接如实报告 | typescript-eslint 只支持 TS <6.1，仓库用 TS 7.0.2；门禁固定用 bun 跑测试，bun 下 7 个测试失败；提交钩子会拦下所有含 .ts 的提交 | 第 3 行（TS 部分） |
| 2026-12-02 | 并回本地 main，基于现有零依赖本机网页服务分两期升级交互式控制中心（第一期：总览体检、核心配置含隐私/向量/重排/时间线开关、记忆与时间线管理、宿主接入；第二期：旧记忆迁移与冲突审核） | 保持零重型前端构建依赖，先让核心配置与管理主流程顺手可用 | — |
| 2026-12-02 | 汇报档位设为 plain（大白话优先），语言 zh | 用户确认 | — |
