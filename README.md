# dsh-model-failover

模型请求失败之后，自动换一条路重试：同一个模型换一个 provider（换 key/换源）优先，实在没有再按你配的 `chain` 换模型。

## 和官方 dsh-llm-retry 的分工

官方 dsh-llm-retry 先注册（waterfall 外层），负责**同模型重试**（按 provider 的 retryPolicy，默认 normal、最多 5 次、可重试码 EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT）。它重试耗尽、或者遇到的失败码根本不在它的名单里（AUTH、QUOTA、INVALID_CREDENTIAL、PI_AI_ERROR 这类），才会把决定权交出来。本插件只接它交出来的活。

所以实际时间线是：

1. 请求失败（比如 429）→ llm-retry 同模型退避重试（最多 8 次，间隔 2s→60s）；
2. 还是不行 → 本插件接管：记熔断 → 挑备选 → `agent.model.select()` 把会话的持久选择切过去（写一条 model/selection，自带 [model changed] 提示）→ 当前回合按原错误结束；
3. **对内容筛（422）**：select 之后返回 `{kind:"retry"}`——loop 重入 `agent/request` 时 installModelSelection 把最新持久选择重放进请求，**本回合就跑在新路由上，无需手动重发**；
4. 备选也不行 → 继续按链切换（内容筛路径受硬顶约束），直到链尽落 `contentFallback`（默认官方 deepseek-account/deepseek-flash）。

## 内容筛救援三段式（0.4.0，重点）

NVIDIA NIM 等上游的 content safety screening（`422: input rejected by content safety screening`，code `PI_AI_ERROR`）是**流内终局错误**——宿主把它送进 `agent/request-error` waterfall（dsh-agent-loop:1152），本插件在这里做三段式救援：

1. **剥旧图 + 同模型自动重试**：图多被筛是主因（实测 5 张小图 200 / 14 张 422，2MB 纯文本 200）。按 `imageOffload.maxImages`（默认 4 张）+ `maxBytes`（默认 512KB）**双预算**从最旧的图开始剥（`image/offload` 事件协议，账本一字不动，请求里换占位文字），剥完返回 `{kind:"retry"}` 同模型重发——用户无感。每回合只自动重试一次（防循环），retry 前摘掉本端点的熔断（剥图解决了，端点没坏）。
2. **重试仍 422 → 同模型换源**：`pickCandidate({sameModelOnly:true})` 只挑「同一个模型、别的 provider」的候选（chain 里同模型的 + autoChain 目录里同模型的），select + retry，本回合跑在新源上。熔断中的源不赌。
3. **同模型备源也尽 → contentFallback 终点兜底**（默认 deepseek-account/deepseek-flash）。

硬顶：内容筛救援的切换次数上限是 `maxSwitches + 6`，全部候选 + 兜底都被筛的极端回合在这里收敛，不会无限循环。

**剥图投影**：`image/offload` 事件需要有人注册投影（`registerMessageProjection`）才会被消费——官方 compaction-image-offload 插件在本 profile 未加载，所以本插件**自带同款投影**（apply 时注册），剥图自洽，不依赖官方插件状态。

## 输出截断自动续写（0.4.0 并入）

模型输出撞到 maxTokens 上限时，`turn/end` 的 `reason.kind === "max-tokens"`，GUI 提示「发送"继续"可让模型接着输出」。本插件自动往该会话递一条 `[自动续写 N/3] 继续`（`sessionController.prompt`，与输入框同一条路），模型接着上次的输出继续，上下文无损。

- **防循环**：同一会话连续自动续写上限 `autoContinue.maxContinues`（默认 3），正常完成即清零，递送失败不占额度；同一回合的重复投递幂等跳过。
- `error` / `aborted` 结束的回合不触发。

## 候选怎么选

1. `chain` 里显式配的 `[{provider, model}]`，按顺序，同一条不重复用；
2. `autoChain`：用 `ctx.llm.listProviders()` + `ctx.llm.listModels()` 找「**别的 provider 也有同一个模型**」的路线（目录缓存 10 分钟，**每个目录请求 3 秒超时**，拉取并行化，失败结果缓存 1 分钟）。**内容筛救援只挑同模型的备源**（`sameModelOnly`），普通失败同模型优先、链上其他模型兜底。

## 配置（cordis.patch.yml 里的 config）

| 键 | 默认 | 意思 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `chain` | `[]` | 显式备选链，如 `[{provider: nvmine, model: z-ai/glm-5.3-flash}]`；同模型条目优先于跨模型 |
| `autoChain` | `true` | 自动「同模型换源」 |
| `maxSwitches` | `8` | 每回合最多切换几次（换回合就重置）；内容筛救援另有 maxSwitches+6 的硬顶 |
| `breakerMinutes` | `5` | 切失败的模型歇多少分钟再考虑（跨回合熔断）；`0` = 不歇 |
| `imageOffload` | `{enabled:true, maxImages:4, maxBytes:524288}` | 内容筛救援的剥图预算：保留张数与总字节（KB 配置按字节计算）双上限 |
| `autoContinue` | `{enabled:true, maxContinues:3, promptText:"继续"}` | 输出截断自动续写（见上） |
| `contentFallback` | `{provider:"deepseek-account", model:"deepseek-flash"}` | 内容筛救援的终点兜底路由；显式 `null` = 关闭兜底 |
| `excludeProviders` | `[]` | 不参与切换的 provider（比如不想动 deepseek-account） |
| `ignoreCodes` | 见下 | 永不切换的失败码；**设置页清空 = 回落默认保护**（默认：ABORTED、CONTEXT_WINDOW_EXCEEDED、INVALID_REQUEST、IMAGE_OFFLOAD_REQUIRED） |

## 设置界面

设置 → 「模型故障转移」一节（客户端插件，往 `settings.section` 挂卡片）。备选模型是**勾选式**（按勾选顺序生效——先勾的先试）；配置区有全部功能开关：换源上限、熔断时长、**内容筛剥图（开关 + 张数/字节预算）**、**输出截断自动续写（开关 + 连写上限 + 续写指令）**。运行状态卡里能看到「最近一次切换」「走着的会话」「熔断中的候选」「插件日志尾部」。改的是插件数据目录里的 `config.json` **覆盖层**（优先于 cordis.patch.yml 的 config，不碰 profile 文件），保存即生效（2 秒内缓存刷新），不用重启。删掉覆盖层文件就完全回到 patch 配置。

## 行为细节

- **熔断**：切失败的模型记一笔「歇 `breakerMinutes` 分钟」，往后的回合挑候选直接跳过歇着的——一个端点整体宕掉时，第一个回合把链上它的几条试完记满，之后的回合就直奔活着的备选。全都歇着时赌一把挑链首（端点可能自己好了）；provider 报 `providerRetryAfterMs`（429 常带）就按它扩延，封顶半小时。**内容筛救援不赌**（连续 422 的回合直接落兜底，别再撞）。
- **跨回合状态**：熔断/候选状态在内存里，宿主重启即清空（README 声明过）。会话的持久选择只能由 `agent.model.select()` 或你手动改。
- **手动换模型优先**：你在模型选择里手动换了模型 → 插件立刻放弃进行中的故障转移，从新路由重新出发，不跟你的选择打架。
- **流内 422 的落点**：422 是流内终局错误（pi-ai 把 HTTP 422 转成 finish chunk），宿主送进 `agent/request-error` waterfall（dsh-agent-loop:1152）——`{kind:"retry"}` 是唯一合法的回合内重试通道（不改路由就不违反 selection 守卫）。
- 换模型这件事在会话日志里可见（宿主本来就会记 `request/header` 与 `model/selection`），插件自己的日志带 `[model-failover]` 前缀（设置页状态卡可看）。

## 已知边界

- 「换 provider 重试」要求备选 provider 的 key 有效、模型目录能列出来；目录列不出来的 provider 不参与 autoChain（显式 chain 不受此限，但打了也会失败再升级）。
- 422 的 failure 只有 `{message, code:"PI_AI_ERROR"}`（没有 status、没有 offloadImages 字段）——剥图数量由本插件按预算自算，不依赖上游提示。
- `reasoningEffort` 等 select 不带的控件：宿主在重放 selection 时会沿用会话当前值。
- 熔断/连续续写计数在内存里，宿主重启即清空。

## 验证

- 单测：`node --test test/`（27 条：三段式救援、剥图双预算、投影可用性钉、截断续写防循环、跨回合熔断、retryAfter 封顶、/models 目录、设置页补丁校验）。
- 真机：把某个会话的模型切到一个必失败的 provider/model，发一句话，看日志出现「切到 …」且回复正常；设置页改配置看状态卡变化。

## 卸载

宿主 GUI 里禁用/删除 `dsh-model-failover` 即可；或把本目录从 profile 移除后重启宿主。
