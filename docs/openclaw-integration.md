# OpenClaw / Tokener 接入说明

本页记录 P0 实际实现与验证边界，2026-09-10。

## 当前接法

生活内核管理权威状态、记忆检索、事件队列、后台唤醒、工具执行和终端发件箱。`OpenClawProvider` 将一次完整 `DecisionContext` 交给 OpenClaw，接收并校验一个结构化决定。它不启动 Gateway，也不让模型直接调用宿主工具。

运行命令使用 `spawn(executable, argv, {shell:false})`，等价于：

```text
openclaw agent --local --json --session-id <新的 UUID> --thinking off --timeout <秒数> --message <完整上下文>
```

没有 `--deliver`、渠道、收件人或用户现有 Agent 参数。每轮建立新的私有 OpenClaw state、home、workspace、配置和 session；完成后清理。OpenClaw 不继承上一轮会话；连续性来自 SSAI 数据库。这是有意收窄的嵌入式 CLI 接入，不代表已经完成 OpenClaw Gateway、浏览器、Computer Use 或真实社交渠道集成。

## Tokener 配置

官方 [API 端点文档](https://www.tokener.ai/zh/docs/reference/api-endpoint) 当前提供 `/models`、`/chat/completions`、`/responses`、`/messages`；P0 使用 `openai-completions` 和流式 `/chat/completions`，Bearer API key。

该页正文和页脚写 `https://api.tokener.ai/v1`，TypeScript 示例仍写 `https://api.tokener.dev/v1`。适配器默认采用正文地址，并允许显式设置 `SSAI_MODEL_BASE_URL`。模型 ID 应来自所用密钥可访问的模型目录；本项目不假定某个模型一定可用。

在项目目录运行 `npm run model:configure` 创建仅自己可读的 `.env`；也可用本地编辑器填入，勿把密钥发到聊天或写入角色文件：

```dotenv
SSAI_MODEL_BASE_URL=https://api.tokener.ai/v1
SSAI_MODEL_ID=填写账号可用的模型ID
TOKENER_API_KEY=在本地填写密钥
```

```sh
chmod 600 .env
npm run club -- init --id linche --character characters/linche.json --provider openclaw --clock real
npm run club -- doctor --id linche
npm run club -- runtime start
npm run club -- chat --id linche
```

已有 `linche` demo 实例时，使用新的实例 ID，避免将固定逻辑测试历史混入真实模型评估。修改环境变量后需重启后台运行端，新值才会生效。`doctor` 只检查 CLI 与配置，不代表 API 已连接或模型已成功生成。

`SSAI_MODEL_API_KEY_ENV` 可指定其他 API key 环境变量名；非 Tokener 的 OpenAI 兼容服务可以显式提供 base URL 和模型 ID。生成配置使用结构化环境 SecretRef，例如 `{"source":"env","provider":"default","id":"TOKENER_API_KEY"}`，并显式限定环境变量白名单；不会把原始密钥写入角色上下文或由适配器写入配置。整个临时运行目录仍置于私有目录内，正常成功、失败和超时后删除。

强制终止父进程不能保证即时终止已经启动的 OpenClaw 子进程；子进程另有 CLI 自身的 `--timeout`，但父进程消失后不能承诺其清理逻辑一定执行。下一次调用会检查带本项目标识的过期 turn 目录，仅在记录的父、子 PID 均已退出时清理。仍在运行、PID 被复用、租约不完整或来源不明的目录会保留。硬崩溃后不能承诺所有临时凭证文件即时消失；这些目录不是角色权威状态，不应上传或作为日志分享。

也可使用 OpenClaw 内置 API Provider：设置 `SSAI_OPENCLAW_MODEL=provider/model` 和对应的 API key 环境变量，清空 `SSAI_MODEL_ID`。P0 不导入 `~/.openclaw` 的 auth store，不支持通过已有 OAuth/CLI 会话隐式认证。

## 决策边界

| 机制 | 已实现行为 |
|---|---|
| 上下文 | 仅使用生活内核提供的角色、观察、状态、记忆、近期消息和可提议工具；默认上限 96 KiB。 |
| 工具 | `tools.deny=["*"]`；禁用插件、浏览器、记忆搜索和 Skills 提示注入。实际行动由生活内核独立授权执行。 |
| 输出 | 只接受 CLI 的 `{payloads,meta}` JSON；必须恰好一个文本 payload，其中必须是纯 JSON 决定。Markdown、多个对象、媒体、未知字段和非法状态变更被拒绝。 |
| 运行报告 | 要求 `meta.systemPromptReport.tools.entries` 存在且为空；缺失或暴露工具则拒绝接收决定。 |
| 持久状态 | 新 session 和新 state directory，避免 OpenClaw 隐式旧记忆影响人物；多实例目录不共用。 |
| 限额 | 单轮默认 120 秒、总 stdout/stderr 512 KiB、模型输出默认 8192 tokens；输出与上下文容量支持显式配置。超时终止进程，必要时强制终止进程组。 |
| 错误 | 失败不会回退成 demo 内容；不把可能包含请求或密钥的原始 provider 错误写进终端和人物事件。 |
| 用量 | 从 `meta.agentMeta.usage.input/output` 记录真实返回数值；缺失时保持未知。 |

工具禁用是当前内置运行器的策略边界，不是操作系统级沙箱；不能据此批准任意新增的 CLI Runtime。升级 OpenClaw 时需重新跑下面的接入测试。

## 代码与验证依据

2026-09-10 已从初版使用的全局 `2026.3.8` 升级为项目独立的 **OpenClaw 2026.9.3 (1391f7c)**，配套 **Node 26.8.2**。版本来自 npm `latest` 与[官方发布记录](https://github.com/openclaw/openclaw/releases/tag/v2026.9.3)交叉核对，精确写入 package.json 与 package-lock.json。默认执行项目 `node_modules/.bin/openclaw`，子进程继续使用相同 Node。

升级适配包括：将失效的 `agents.defaults.memorySearch` 改为顶层 `memory.search.enabled=false`；每模型显式指定 `agentRuntime:{id:"openclaw"}`、`codeMode:false`，防止自动切换 Harness；凭证使用结构化 SecretRef。保留 `agent --local --json` 路径，未切换使用不同返回格式的 `agent exec`。配置通过安装包 schema 校验，实际协议由下述测试验证。

验证命令：

```sh
npm test
SSAI_TEST_OPENCLAW=1 npm test
```

第二条会开启临时 loopback HTTP 服务，用无效于任何真实服务的假密钥，运行本机真实 OpenClaw CLI 并接收固定 SSE 响应。它验证配置通过安装版 schema、实际 HTTP 请求路径/模型名、请求无工具、返回解析及 token 字段。需要允许本地监听端口；无需访问外部模型。

本轮此适配器的 **9 项测试全部通过**，包括真实 CLI 到本地 stub 的链路、超时/输出上限、错误脱敏、隔离、失败后临时目录清理、保守恢复过期目录和严格解析。**本地 stub 只证明工程链路，不证明 Tokener 网络/账号可用、角色自然度或长期模型表现。** 实际 Tokener 调用需机主本地配置有效密钥后单独验证。

## 2026-09-20 输出截断修复

16:51 的角色请求获得 HTTP 200，但随后 OpenClaw 记录 `stopReason=length`、`compactions=0`，未生成完整可提交回复。这表示生成因长度预算结束，不等于输入超过了模型真实容量。输入压力诊断 `compact_only` 并未拒绝该次请求，也不代表压缩失败。

当时适配器向 OpenClaw 固定声明 32768 上下文、4096 输出额度；预估输入为 26633 token。OpenClaw 对兼容代理还可能根据剩余上下文收缩实际输出额度，旧失败记录没有保留实际额度和用量，所以无法事后断言“恰好用完 4096”。本次经已配置 Tokener 的只读 `/v1/models` 核实，`claude-sonnet-5` 返回 `max_input_tokens=1000000`、`max_output_tokens=128000`。

当前实例配置 `SSAI_MODEL_CONTEXT_WINDOW=1000000`、`SSAI_MODEL_MAX_OUTPUT_TOKENS=8192`。这是可用容量与单次生成上限；角色组装提示的 80000 字节限制和适配器 96 KiB 限制仍保留，不会自动把更多历史塞入模型。上限也不表示每次要输出那么长。其他模型应依据其提供方实际能力设置；未配置的兼容模型继续采用保守的 32768 上下文。

参数优先级为显式 `OpenClawOptions`、对应环境变量、默认值。后台模型可单独使用 `SSAI_MEMORY_MODEL_CONTEXT_WINDOW` 与 `SSAI_MEMORY_MODEL_MAX_OUTPUT_TOKENS`；默认输出仍为 8192，后台思考强度与角色独立。

新诊断将模型截断记为 `output_limit`，与输入超限 `context_limit`、请求超时 `request_timeout`、本地 stdout 字节上限区分。失败清理前只从本次隔离日志和精确 session 中提取终止原因、额度及可用的 token 用量，原始正文、提示词、推理和凭证不进入持久错误。若数据未报告实际额度或用量，就不猜测。

轨迹详情分开显示当前事件状态与历史失败：待重试显示本地重试时间与次数，执行中不重复提供重试按钮，完成后以真实消息回执或本轮静默为准。旧 `unknown` 记录保留原文，不被追溯改写成未经记录支持的具体错误。

叙事与感知提示按完成日期解释后的整个请求限制为 90000 字节；超出时省略整条旧来源或可重建摘要，记录省略数量，不截断来源正文。请求构建同时返回本次实际提供的来源 ID，响应不能再引用已省略的来源。角色提示仍限制为 80000 字节。

17:17（Asia/Shanghai）上线核验：完整测试 402 项，399 通过、3 个可选安装版 OpenClaw 用例跳过；101 个 TypeScript/JavaScript 文件语法检查通过。安装版 OpenClaw 的本机模拟接口另行验证了五类职责实际使用 8192 输出上限，以及 HTTP 200 + `length` 被准确归类为 `output_limit`；这些不代表真实模型行为质量验证。管理台的重试、处理中、完成静默、失败和长度截断在桌面/移动两种尺寸共 10 个合成场景通过。

运行端与管理台已重启，实际运行端 doctor 返回上下文 1000000、输出 8192、配置 schema 有效；本机 snapshot/memory/trace-detail 均返回 200。截图输入实际状态为 done、尝试 2 次、完成回合未发消息，页面展示“已处理 / 本轮未发消息”，历史失败保留。

本次备份与上线后核对：`.ssai/backups/before-output-intentions-2026-09-20T09-15-39-720Z/`。demo/linche 数据库完整性均通过；林澈原有 19 条旧记忆、42 条消息、379 条剧情、1 条提醒哈希与备份一致。没有为验证重放真实用户输入，也没有调用真实模型补写对话。
