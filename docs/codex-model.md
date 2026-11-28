# Router 复用 Codex 的公司模型配置

DSH Router 可以直接调用 Codex 已配置的 Responses 网关。Router 仍在 DSH 内运行，Worker 仍使用原生 Codex；两者向同一网关认证，额度归属由网关上的个人 token 决定。

本机已验证 Genius 网关、`gpt-6-astra` 和 `high` 推理等级。实际 Router 完成了一次 `superagent_query` 调用，并根据工具结果回答 Worker 数量；该验证没有创建 Worker 或修改项目文件。

公司模型现已配置在 `~/.dsh/cordis.patch.yml`。DSH 在各 profile 的配置之后加载这个全局文件，普通 `dsh web`、`dsh headless` 和 `dsh --profile superagent` 共用它。认证模块已独立安装到 `~/.dsh/plugins/codex-model`，全局配置不依赖本项目目录。协作插件和 Worker 状态仍由 `superagent` profile 管理。

## 配置方式

以下配置可放在 `~/.dsh/cordis.patch.yml`，供使用 `dsh-base` 的标准 profile 共用。全局使用时，`name` 填独立安装的认证模块绝对路径，例如本机的 `/Users/bytedance/.dsh/plugins/codex-model/index.js`。只在已链接本插件的单个 profile 中使用时，才用示例中的包入口 `dsh-superagent/codex-credentials`。将示例 endpoint 替换为 Codex provider 的 `base_url`；两处必须一致。`provider` 填 Codex 的 provider 名称，DSH 的 `codex-genius` 是独立的路由名。

```yaml
- insert:
    - id: codex-model-credentials
      name: dsh-superagent/codex-credentials
      config:
        provider: genius
        baseURL: https://your-company-gateway.example/v1
- id: llm-pi-ai
  inject:
    - codexModelCredentialReady
  config:
    providers:
      codex-genius:
        displayName: Genius · Codex 配置
        apiKeyEnv: DSH_CODEX_GENIUS_API_KEY
        api: openai-responses
        baseURL: https://your-company-gateway.example/v1
        headers:
          X-LLM-Force-Sticky: "true"
          X-Request-Source: dsh-superagent
        reasoning: high
        compat:
          supportsStrictMode: false
        models:
          - id: gpt-6-astra
            name: GPT-6 Astra · Genius
            contextWindow: 272000
            input: [text, image]
            reasoningEfforts:
              low: low
              medium: medium
              high: high
              xhigh: xhigh
              max: max
```

同时将 `agent-loop.config.agents` 中 Router 的 `provider/model`，以及 `agent-default-model.config`，改为 `codex-genius/gpt-6-astra`，然后重启 profile。继续使用已有的 **Superagent Router** 会话；普通新会话可以使用公司模型，但不会获得只向 Router 注册的协作工具。

`sdk-minimal` 刻意不包含通用模型 adapter 和凭据服务，不适用这份基于 `dsh-base` 的配置；SDK 集成应使用标准 `sdk` profile。自定义精简 profile 也需要先补齐对应服务。

## 启动和重复启动

```sh
dsh web                       # 普通 Web 工作台，默认使用公司模型
dsh headless "你的问题"        # 单次执行并退出，默认使用公司模型
dsh --profile superagent      # 带 Router 和持久化 Worker 的工作台
```

同一个 `superagent` profile 只启动一次。`EADDRINUSE 127.0.0.1:3082` 和 `Lock file is already being held` 同时出现，通常表示已有实例占用了 Web 端口和 Worker 状态目录；回到原启动终端按 `Ctrl+C`，待退出后再启动。不要删除正在使用的锁文件。普通 `web` 和 `headless` profile 不挂载协作运行时，不会争抢这份 Worker 状态锁。

## 认证与更新

同步入口默认读取 `${CODEX_HOME:-~/.codex}/config.toml`，可用 `configPath` 指定其他文件。它支持显式 provider 的 `experimental_bearer_token` 或 `env_key`，不读取 ChatGPT OAuth 凭据。

每次启动先核对当前 provider、Responses 协议和 HTTPS endpoint，再通过 DSH 的凭据接口写入私有存储；profile 只保存 `DSH_CODEX_GENIUS_API_KEY` 这一引用。本机存储为 `~/.dsh/.credentials.yaml`，权限已验证为 `0600`。凭据同步成功后才启用上述模型 adapter，避免配置失配时误用旧凭据。Codex 原始配置不作修改。

token 更新后重启 DSH 即可同步。模型目录、endpoint 和模型选择目前是 profile 中的明确配置，不会随着 Codex 模型选择器自动变化；更换时同步调整 DSH 配置。这个入口不负责刷新公司登录，也不替换 Genius 插件的认证流程。
