# 改编来源

本 skill 按本项目已确认的 Task 约定重新组织并用中文编写，参考以下 GitHub 项目的 skill。它可以独立使用，不要求安装或调用上游 skill。

上游项目：[obra/superpowers](https://github.com/obra/superpowers)。作者：Jesse Vincent。许可证：MIT；原始版权及许可全文保存在本目录外的 [LICENSE.third-party](../LICENSE.third-party)。

## 参考内容

- [brainstorming](https://github.com/obra/superpowers/blob/main/skills/brainstorming/SKILL.md)：先理解现有材料和真实目标，围绕影响方案的问题讨论，区分用户结论与 Agent 建议。
- [writing-plans](https://github.com/obra/superpowers/blob/main/skills/writing-plans/SKILL.md)：按可交付结果拆分，给后续执行者明确的输入、接口、约束和验证依据。

## 本地改动

合并为讨论与拆解、分析影响、更新已确认方案三种模式；只分析时不修改正式说明。加入子任务上下文覆盖、三类文档、外部材料偏差、独立验收判断和 Router 交接。未沿用固定审批轮次、专用目录、强制提交及自动调用下一项 skill。

## 来源核对

检索日期：2026-12-02。通过 skills.sh 目录找到上述 GitHub 项目。GitHub 直连超时，实际阅读的是 skills.sh 展示的上游正文；许可证通过 jsDelivr 的 GitHub 镜像获取。目录内容可能滞后于 GitHub。未取得不可变 commit SHA，以上 `main` 链接用于定位来源，不代表已锁定上游版本。

- 正文镜像：[skills.sh/brainstorming](https://skills.sh/obra/superpowers/brainstorming)。
- 正文镜像：[skills.sh/writing-plans](https://skills.sh/obra/superpowers/writing-plans)。
- 许可证镜像：[jsDelivr / LICENSE](https://cdn.jsdelivr.net/gh/obra/superpowers@main/LICENSE)。

许可证文件 SHA-256：`a37e0e9697144819e1d965176ac4ae5bc3fa02d11e7812036bbcadf6dafe2400`。

后续升级时按项目约定逐条审阅，不用上游新版本覆盖本地规则。许可证保留英文原文，其余面向 Agent 的规则与模板使用中文。
