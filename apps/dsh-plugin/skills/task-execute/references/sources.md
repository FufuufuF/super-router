# 改编来源

本 skill 按本项目已确认的 Task 约定重新组织并用中文编写，参考以下 GitHub 项目的 skill。它可以独立使用，不要求安装或调用上游 skill。

上游项目：[obra/superpowers](https://github.com/obra/superpowers)。作者：Jesse Vincent。许可证：MIT；原始版权及许可全文保存在本目录外的 [LICENSE.third-party](../LICENSE.third-party)。

## 参考内容

- [executing-plans](https://github.com/obra/superpowers/blob/main/skills/executing-plans/SKILL.md)：围绕明确的执行依据开展工作，并留下可供后续接手的进展和结果记录。
- [verification-before-completion](https://github.com/obra/superpowers/blob/main/skills/verification-before-completion/SKILL.md)：用实际运行与可核查证据支持完成声明，分别说明成功、失败和未验证部分。

## 本地改动

收敛为一次 Assignment 的执行。删除原方案中的自行裁定需求冲突、整份计划连续执行、强制 worktree、TDD、提交和派发 reviewer 等流程。以当前任务说明为依据，需求冲突上报 Router，保留执行记录，区分自检与 Human 验收。

## 来源核对

检索日期：2026-12-02。通过 skills.sh 目录找到上述 GitHub 项目。GitHub 直连超时，实际阅读的是 skills.sh 展示的上游正文；许可证通过 jsDelivr 的 GitHub 镜像获取。目录内容可能滞后于 GitHub。未取得不可变 commit SHA，以上 `main` 链接用于定位来源，不代表已锁定上游版本。

- 正文镜像：[skills.sh/executing-plans](https://skills.sh/obra/superpowers/executing-plans)。
- 正文镜像：[skills.sh/verification-before-completion](https://skills.sh/obra/superpowers/verification-before-completion)。
- 许可证镜像：[jsDelivr / LICENSE](https://cdn.jsdelivr.net/gh/obra/superpowers@main/LICENSE)。

许可证文件 SHA-256：`a37e0e9697144819e1d965176ac4ae5bc3fa02d11e7812036bbcadf6dafe2400`。

后续升级时按项目约定逐条审阅，不用上游新版本覆盖本地规则。许可证保留英文原文，其余面向 Agent 的规则与模板使用中文。
