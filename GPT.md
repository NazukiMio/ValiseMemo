# Codex routing

The Orchestrator keeps the user conversation across milestones and owns design, task sheets, acceptance, and stage reports. The repository is the handoff across chats. Start from STATUS.md, the task sheet, and the relevant design sections.

| Role | Conversation | Model and reasoning |
| --- | --- | --- |
| Orchestrator | Persistent user conversation across milestones | GPT-6.2 Sol / high. Astra / high for substantial cross-module design conflicts. |
| Dev | One child conversation per task, reused for plan revisions and rework | GPT-6.2 Sol / medium for normal changes and high for cross-module work. GPT-6.1 Terra / medium for narrowly scoped fixes with clear verification. Astra / high for difficult diagnosis. |
| Audit | Fresh context per formal audit, with the fixed checkout, baseline, relevant decisions, and known limitations | GPT-6.2 Astra / high. Sol / medium for a focused follow-up. |
| Test | Reuse the conversation within one experiment series. Use a short-lived child for a fixed check | GPT-6.1 Terra / low for prescribed commands and counts. GPT-6.2 Sol / medium for analyzing behavior and discrepant evidence. |

Dev proposes a plan and waits for the Orchestrator to approve it. Use one code writer for overlapping paths. Audit reports reproducible findings without editing the product. Test uses synthetic data and reports observed results, inferences, and unavailable evidence separately. When changing Pi RPC settings during a smoke run, use a smoke-local Pi agent directory from the first session. The Pi RPC setters persist their values to the active global settings file.

The Orchestrator schedules Test and Audit within the current Goal. Each major stage starts on a new local branch from the previous accepted checkpoint. Preserve accepted stage branches as recovery points. Record scope, entry condition, start SHA, checks, accepted SHA, and outstanding issues in STATUS.md. Report each stage in Chinese. Commit explicit paths once per accepted task and never push. Confirm with the user before expanding product capabilities, changing established design, or expanding the data scope. Never read or copy private datasets for these tasks.
