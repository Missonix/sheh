# SSAI Agent / Harness 选型对比

核对日期：2026-09-10。决策对象是会员自带机器、手机号和账号的长期角色服务；先终端验证，后社交平台接入。本轮依据官方文档和维护者仓库，没有安装或运行同条件性能测试。「首选」「适配」是工程判断，不是通用能力排名。

**建议：OpenClaw 作为首个宿主；当前 Letta Code 与 Hermes 是完整宿主备选；DSH 适合需要深度重组 Agent 内部机制的路线；Deep Agents / LangGraph 适合接受更多集成工作、希望掌握自有执行流程的路线。角色生活内核保持独立，不同时叠加多个顶层宿主。**

## 1. OpenClaw 与 DeepSeek Harness 的核心区别

OpenClaw 把常驻网关、消息渠道、设备、工具与 Agent 运行组织为一套系统。DeepSeek Harness（DSH）以 Cordis 插件系统为基础，把模型、工具、会话、存储、循环、调度和界面拆成可替换能力。两者都可运行、都可扩展；OpenClaw 也能替换运行器和上下文引擎，不能把它描述为只能修改提示词。[OpenClaw 架构](https://docs.openclaw.ai/concepts/architecture)、[DSH 架构](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md)、[OpenClaw runtime](https://docs.openclaw.ai/concepts/agent-runtimes)

| 比较维度 | OpenClaw | DeepSeek Harness | 对 SSAI 的含义 |
|---|---|---|---|
| 主要定位 | 面向实际运行的常驻 Agent 系统与消息网关。 | 面向开发者组合和改造 Agent 的插件化 Harness。 | 前者减少产品环境接入，后者强调内部组合自由。 |
| 内部扩展 | Tools、Hooks、context engine 和 Agent runtime 等扩展点。 | 模型、工具、日志、loop 等通过 Cordis 服务与事件组合。 | 两者都可接入自定义生活内核；需要验证采用路径上的控制权。 |
| 模型关系 | Provider、模型、runtime、channel 分层。 | 支持多种 provider 与自定义协议适配。 | DSH 不等于 DeepSeek 模型；选宿主和选模型应分开。 |
| 常驻与唤醒 | Gateway 长期运行，自动化持久化任务并唤醒 Agent。 | 可运行 headless/SDK，有后台任务与外部触发；完整角色生命周期需要组合。 | DSH 不是不能常驻，但需要明确谁启动、恢复和维持角色。 |
| 官方定时功能 | Automations 可持久化任务，并向渠道或 webhook 投递。 | Schedule 是同会话持久提醒，要求 live root agent；冷会话需恢复后才继续投递。 | 不能把两者都有 schedule 视为能力等同。 |
| 主动社交 | 已有消息渠道和自动化投递路径。 | 外部渠道可扩展，需核对所用社区插件或自建适配。 | 角色的主动联系仍需领域判断，OpenClaw 的外发接入工作相对少。 |
| 浏览器 | 已有受控浏览器 Profile、页面读取和交互工具。 | 官方 web 包为 search/fetch；交互浏览器可用社区插件、MCP 或独立执行器补充。 | 新闻读取与带登录态操作网页不是同一能力。 |
| Computer Use | 需要具体 runtime、节点、环境与动作适配。 | 也可扩展，但社区插件的发布内容和桌面覆盖需要逐项核对。 | 任一宿主都不能仅因支持工具就宣称微信等平台全能力可用。 |
| 记忆与状态 | 有会话、记忆、context engine 等机制。 | 有会话事件日志、搜索、恢复和插件式状态机制。 | 双方都不能直接替代人格、世界事实、主观信念、关系与约定的领域模型。 |
| 日志与调试 | 可观察运行、渠道、工具与扩展生命周期。 | 强调模型上下文、注入、工具和执行轨迹的事件记录。 | DSH 适合研究自己定义的循环；执行回放不等于重新执行外部副作用。 |
| 产品集成 | 需适配会员体验，并剥离默认助手行为和管理入口。 | TS/Python SDK 通过进程外 JSON-RPC 驱动运行时，可使用 profile/patch 组合。 | DSH 有可用产品集成入口，不只是一个 Web 聊天工具。 |
| 发布与维护 | 扩展与运行器存在兼容边界，需锁版本和回归检查。 | 官方仍标记 developer preview，明确会有破坏兼容的变更。 | 会员机器的软件分发需要升级、迁移和回滚策略。 |
| 开源许可 | MIT 核心。 | MIT 核心。 | 运行代码开源不代表所用模型、账号服务或所有第三方组件也开源。 |

关键证据：

- [OpenClaw Automations](https://docs.openclaw.ai/automation/cron-jobs) 明确包含持久任务、唤醒和渠道/webhook 输出。
- [DSH Schedule](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/schedule/schedule/README.md) 明确提醒可跨重启保留，但冷会话不自动执行，也不通过外部通知通道投递。固定间隔提醒与日历 cron 规则不可混同。
- [OpenClaw 浏览器](https://docs.openclaw.ai/tools/browser) 与 [DSH web 包](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/web/README.md) 确定搜索/获取和交互式浏览器的范围差异。
- [DSH SDK](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/README.md) 是进程外运行控制；[providers](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md) 证明模型不与宿主品牌绑定。
- [DSH README](https://github.com/deepseek-ai/deepseek-harness) 保留开发者预览说明；[OpenClaw Hooks](https://docs.openclaw.ai/plugins/hooks) 明确不同运行器不一定触发全部扩展事件。

DSH 并非没有自主任务或渠道生态。官方已有 jobs、goals、webhook；社区还有 cron、通信和 Computer Use 插件。判断应按实际采用的组件和版本进行，不能把所有社区功能都算成默认首方能力，也不能因默认包未包含就认定无法实现。[Webhook](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/webhook.md)、[社区浏览器/Computer Use 插件](https://github.com/hanzhangzzz/dsh-computer-use)

## 2. 代表性开源方案矩阵

这里列的是对决策有代表性的方案，不主张存在覆盖所有任务的「顶级第一」。OpenClaw/DSH/Hermes/Letta 与编程 Agent、嵌入式开发库不属于完全相同的产品层级。

| 项目 | 定位与已提供的能力 | 在这个项目中如何选择 |
|---|---|---|
| **OpenClaw · MIT** | 常驻 Gateway、渠道、工具、浏览器、自动化和可替换执行机制。[官网](https://docs.openclaw.ai/) | **首选宿主候选。** 用户提供机器、角色主动通过渠道联系的形态与它接近。 |
| **DeepSeek Harness · MIT** | 插件化模型、工具、loop、会话和 UI，事件轨迹以及 SDK。[官网](https://www.deepseek.com/harness/en/) | **深度定制路线。** 适合将认知循环拆分重组，接受更多生命周期与渠道集成工作。 |
| **Hermes Agent · MIT** | 可直接运行的宿主：终端、Gateway、MCP、Cron、记忆、历史搜索及经验生成 Skills。[仓库](https://github.com/NousResearch/hermes-agent) | **完整宿主备选。** 经验积累与自主任务值得比较，仍需自己定义人物生活与关系。 |
| **Letta Code + Agent SDK · Apache-2.0** | 当前已是完整有状态 Harness：身份与记忆、MemFS、后台整理、CLI、渠道、Hooks、权限和 Cron/Heartbeat。[内核](https://github.com/letta-ai/letta-code)、[SDK](https://github.com/letta-ai/letta-agent-sdk) | **与 OpenClaw 做同条件对照的强候选。** 不再仅视为可选记忆组件。实际角色一致性需要实测。 |
| **Deep Agents / LangGraph · MIT 核心** | 可嵌入 Harness 与底层执行运行时，工具、文件、上下文管理、中断和持久化。[官方概览](https://docs.langchain.com/oss/python/deepagents/overview) | **自有内核路线。** 接受更多渠道与部署工程时，可明确掌握状态流程。 |
| **Pi · MIT** | 极简 Agent toolkit，统一模型 API、工具循环、终端、SDK/RPC 和扩展。[官方仓库](https://github.com/earendil-works/pi) | 适合轻量执行器或研究原型；生活、社交、调度和环境控制需要补得更多。 |
| **OpenHands · MIT 核心，Enterprise 另许可** | 面向研发工作的 Agent 产品与 Software Agent SDK，有工作区、工具、会话和执行环境。[产品](https://github.com/OpenHands/OpenHands)、[SDK](https://github.com/OpenHands/software-agent-sdk) | 更适合编程任务执行，不作为角色服务首选；不否认其自动化能力，只是默认产品语义不同。 |
| **OpenCode · MIT** | 开源编程 Agent，终端和桌面开发体验。[官方仓库](https://github.com/anomalyco/opencode) | 用于开发这个项目，或作为将来的代码任务执行器；编程能力不能直接转化为角色交往优势。 |

三项容易使用旧信息误判的边界：

1. **Letta 当前具备完整宿主能力。** 本地 SDK backend 可以保留本地状态；Cloud 模式连接会员机器时，状态仍可能存于 Letta Cloud。不能将「在自己的机器执行」自动等同于「全部数据本地」。[部署说明](https://docs.letta.com/agent-sdk/deployment)
2. **Hermes 已有持久执行记录。** Cron 在独立 Agent 会话中运行并投递，记录执行结果和不确定状态；需要补的是人物语义与统一领域状态，不必从零造所有后台基础设施。[Cron](https://hermes-agent.nousresearch.com/docs/user-guide/features/cron)、[记忆](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)
3. **开源范围需看具体组件。** OpenHands Enterprise 不属于 MIT 核心；Claude Agent SDK 和托管模型服务也不能因为有公开文档或 SDK，就把完整依赖链称为开源。这里的推荐只覆盖已核对的运行软件范围。

## 3. 为什么仍建议从 OpenClaw 开始

这是对实施范围的推断，不是已经测出的费用或稳定性优势。SSAI 同时需要「角色生活内核」与「现实环境连接」。世界、动机、情绪、关系和行动结果无论选谁都需要定制；现成渠道、自动化、浏览器和设备连接则可以复用。OpenClaw 在这些外部连接上提供了更接近目标形态的组合，同时仍可替换上下文与运行器，因此目前作为首个集成候选更合理。

若目标变为主要研究新的认知循环、进行 Harness 实验，并准备自己维护调度和渠道，则可以优先 DSH。若最关键的是持续身份与可编辑记忆，应将当前 Letta 列为同等重要的实验对象。若团队希望长期拥有完全明确的状态执行图，并愿意自建产品外围，则 Deep Agents/LangGraph 更值得考虑。

选择不会直接决定角色「更像人」。相同模型下，上下文、工具、运行逻辑会影响结果；人格内容、领域状态和真实交往数据同样重要。不能用编程榜单、Star 数或「自我学习」宣传代替角色测试。

## 4. 决定使用前的四项验证

使用同一角色、同一模型和同一组工具，优先比较 OpenClaw 与当前 Letta；当需要深改 loop 时加入 DSH。验证：

| 场景 | 必须取得的证据 |
|---|---|
| 生成前的状态控制 | 每个采用的输入路径都能注入指定人格、关系、目标与记忆；隐藏世界信息不泄漏。 |
| 生成后的状态提交 | 状态变更和真实操作经过校验；用户取消或并发变更不会被旧决定覆盖。 |
| 无终端在线的主动生活 | 客户端断开后仍按目标被唤醒；主动消息进入指定收件箱并能在重连后恢复。 |
| 故障与不确定结果 | 重启、重复输入、发送超时后不会重复影响情绪或盲目再次执行外部动作。 |

最终架构建议保持：**SSAI 生活内核持有权威人物状态；选择一个主宿主负责运行；模型和工具通过适配层接入。** 首期不同时引入 OpenClaw 与 DSH 作为两个顶层 Agent。日后可把另一个作为有明确输入、输出和副作用范围的任务执行器，但这不是本轮已经验证的即插即用组合。
