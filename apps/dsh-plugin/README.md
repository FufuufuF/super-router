# DSH Superagent 插件

这个包负责 DSH 配置和模块组装，现有派工与运行时实现在 `@dsh-superagent/superagent`，数据库连接由 `@dsh-superagent/database` 提供。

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
