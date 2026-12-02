# 改编来源

本 skill 按本项目已确认的 Task 约定重新组织并用中文编写，参考以下 GitHub 项目的 skill。它可以独立使用，不要求安装或调用上游 skill。

上游项目：[obra/superpowers](https://github.com/obra/superpowers)。作者：Jesse Vincent。许可证：MIT；原始版权及许可全文保存在本目录外的 [LICENSE.third-party](../LICENSE.third-party)。

## 参考内容

- [requesting-code-review](https://github.com/obra/superpowers/blob/main/skills/requesting-code-review/SKILL.md)：用清楚的需求和产物范围交接审查，将发现与影响一起反馈。
- [receiving-code-review](https://github.com/obra/superpowers/blob/main/skills/receiving-code-review/SKILL.md)：结合当前代码验证审查意见，保留有依据的异议，避免盲目接受新增工作。
- [verification-before-completion](https://github.com/obra/superpowers/blob/main/skills/verification-before-completion/SKILL.md)：独立核对产物与验证结果，不把执行者的成功声明直接当作证据。

## 本地改动

将审查行为交给本次受派的 Worker，不要求再创建 reviewer。加入 Task 级与组合验收、证据覆盖范围、独立文档记录及真实 Human 验收来源。审查默认不实现修复、不改验收要求，也不自动合并或推进后续工作。

## 来源核对

检索日期：2026-12-02。通过 skills.sh 目录找到上述 GitHub 项目。GitHub 直连超时，实际阅读的是 skills.sh 展示的上游正文；许可证通过 jsDelivr 的 GitHub 镜像获取。目录内容可能滞后于 GitHub。未取得不可变 commit SHA，以上 `main` 链接用于定位来源，不代表已锁定上游版本。

- 正文镜像：[skills.sh/requesting-code-review](https://skills.sh/obra/superpowers/requesting-code-review)。
- 正文镜像：[skills.sh/receiving-code-review](https://skills.sh/obra/superpowers/receiving-code-review)。
- 正文镜像：[skills.sh/verification-before-completion](https://skills.sh/obra/superpowers/verification-before-completion)。
- 许可证镜像：[jsDelivr / LICENSE](https://cdn.jsdelivr.net/gh/obra/superpowers@main/LICENSE)。

许可证文件 SHA-256：`a37e0e9697144819e1d965176ac4ae5bc3fa02d11e7812036bbcadf6dafe2400`。

后续升级时按项目约定逐条审阅，不用上游新版本覆盖本地规则。许可证保留英文原文，其余面向 Agent 的规则与模板使用中文。
