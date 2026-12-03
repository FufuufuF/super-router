# DSH Superagent 插件

这个包负责 DSH 配置和模块组装，现有派工与运行时实现在 `@dsh-superagent/superagent`，Task 树和文档引用由 `@dsh-superagent/task` 提供，数据库连接由 `@dsh-superagent/database` 提供。每个 Router 的固定状态目录保存独立 `tasks.sqlite`；插件装配通用运行时扩展，给 Router 和 Worker 安装相同的 Task 操作。

在仓库根目录安装、构建并链接插件：

```sh
pnpm install --frozen-lockfile
pnpm check
dsh plugin --profile superagent add "link:$PWD/apps/dsh-plugin"
```

插件保留 `dsh-superagent/core`、`dsh-superagent/codex-credentials` 和同名 CLI。完整配置、状态目录和验证说明见仓库根目录的 README。

内部 workspace 包尚未独立发布。复制到仓库之外时，从仓库根目录执行：

```sh
pnpm build
pnpm --filter dsh-superagent deploy --legacy --prod /absolute/path/to/plugin
```

将 DSH 链接到生成的完整目录即可。已有 Router 和 Worker 的状态目录无需改变。

部署包包含三个 Task skill、模板和来源许可证。启动时检查文件可读，派工正文使用 Router 上下文提供的绝对路径；Worker 代码工作目录可以不同。
