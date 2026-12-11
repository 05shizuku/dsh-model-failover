# dsh-model-failover

当前版本：**0.9.1**。

### 0.9.1：429 限流感知

真实请求撞过限流（`RATE_LIMIT`/`QUOTA`/429）的端点记一笔 **5 分钟限流窗口**（与熔断分开记）：

- 延迟排序把这些端点排到「探测失败」同级——**探测再绿也不可信**：探测是 1 token 的小请求，撞不到真实请求的配额墙（实测 nvidia6 探测 409ms 健康、真实请求连续 429，被延迟优先排序推成首选）；
- 候选选择跳过限流窗口内的端点；
- 熔断兜底从「赌链首」改为「链内挑最早解除」（链里一个都没有才用 autoChain 的同模型源垫底）——429 风暴里链首往往是最早烧穿的那个；
- **0.11.0 阶梯熔断**：和 NVIDIA 的阶梯惩罚对齐——同一端点连续失败递增冷却（2min→10min→1h→1天，以 `breakerMinutes` 为下限），**一次成功请求（流正常结束）清零**；429 冷却中不代发「继续」（自动续写/422 救援都检查），巡检把「探测通但正在 429 冷却」的路由也当坏路线切走；
- `request-error` 的补数据探测不再触发巡检自动切换（一次失败双切 bug 修复）。

> 注意：429 是**配额维度**，不是连通性维度。若多个 key 属于同一上游账户（共享配额），切 key 救不了——把独立配额的 provider（如 deepseek-account）放进链才是根治。

模型请求失败之后，自动换一条路重试：同一个模型换一个 provider（换 key/换源）优先，实在没有再按你配的 `chain` 换模型。

## 和官方 dsh-llm-retry 的分工

官方 dsh-llm-retry 先注册（waterfall 外层），负责**同模型重试**（按 provider 的 retryPolicy，默认 normal、最多 5 次、可重试码 EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT）。它重试耗尽、或者遇到的失败码根本不在它的名单里（AUTH、QUOTA、INVALID_CREDENTIAL、PI_AI_ERROR 这类），才会把决定权交出来。本插件只接它交出来的活。

所以实际时间线是：

1. 请求失败（比如 429）→ llm-retry 同模型退避重试（宿主默认最多 5 次，间隔 500ms→10s 指数退避，10% 抖动；provider 带 `providerRetryAfterMs` 时优先）；
2. 还是不行 → 本插件接管：记熔断 → 挑备选 → `sessionController.selectModel()` 把会话的持久选择切过去（宿主公开 API：校验模型 → 写一条 model/selection → 装进下一条请求的 prompt 装配，自带 [model changed] 提示）→ 当前回合按原错误结束，重发即跑在新路由上；
3. **对内容筛（422）**：step 内只做「剥旧图 + 同模型重发一次」；换源在 step 内**不可能生效**（见下节），统一交给 turn 级救援；
4. 备选也不行 → 继续按链切换，直到链尽落 `contentFallback`（默认官方 deepseek-account/deepseek-flash）。

## 内容筛救援（0.5.0 起在 turn 级，重点）

NVIDIA NIM 等上游的 content safety screening（`422: input rejected by content safety screening`，code `PI_AI_ERROR`）是**流内终局错误**：pi-ai 把 HTTP 422 转成 finish chunk，宿主送进 `agent/request-error` waterfall（dsh-agent-loop:1152），最终以 `turn/end reason.kind === "error"` 收尾。

**为什么换源必须挪到 turn 级**（真机全链路取证 + 宿主源码复核）：

- step 内的重试（`{kind:"retry"}`）会重跑 `prepareRequest`，而 `agent/request` 瀑布里 `installModelSelection` 用的是**本 step 开头** `system-prompt/assemble` 时快照的 `selection.assembled`（dsh-agent:167-191）。此刻改 `selection.current` 只影响下一个 step —— 重发仍打在老路由上，白烧一次请求；
- 历史实现调 `agent.model.select()`：宿主**根本没有这个属性**（真正的切换是 `sessionController.selectModel → selectForNextRequest → append model/selection`）。所以那段代码一直是空转，真机上几十次 422 一次切换都没落下；
- 合法时机是 `turn/end` 落完、agent 空闲之后：`sessionController.selectModel({sessionId, provider, model})` 切路由，再 `sessionController.prompt(request, signal)` 递一条「继续」把回合接上。用户看到的不是「本轮运行失败」，而是模型自己换了个源接着跑。

**step 内唯一还做的事**：剥旧图 + 同模型重发一次（不改路由，所以合法且有效——重发会重新 `buildRequest`，占位文本生效）。

三段式（每档做完都自动递「继续」）：

1. **剥旧图（保住原模型）**：图多被筛是主因（实测 5 张小图 200 / 14 张 422，2MB 纯文本 200）。按 `imageOffload.maxImages`（默认 4 张）+ `maxBytes`（默认 512KB）**双预算**从最旧的图开始剥（`image/offload` 事件协议，账本一字不动，请求里换占位文字），剥完在原模型上接着跑；剥图解决了就摘掉本端点的熔断（端点没坏）。逐 target 提交，某张脏了只跳过那张，不会整批失效。
2. **同模型换源**：`pickCandidate({sameModelOnly:true})` 只挑「同一个模型、别的 provider」的候选（chain 里同模型的 + autoChain 目录里同模型的），筛按端点，换个 key 有活路。熔断中的源不赌。宿主拒收某个候选（模型下架/不支持）会**继续试下一个**，不会白瞎这一回合。
3. **同模型备源也尽 → contentFallback 终点兜底**（默认 deepseek-account/deepseek-flash）。`contentFallback: null` 只关这一档，不影响第 2 档。

收敛保护：

- 会话级 `tried` 记住救援链上试过的路由，不会切回刚失败的那条；
- 连续救援次数硬顶 `maxSwitches + 2`；`maxSwitches: 0`（不切换）时救援一次都不做；`aborted`/`max-tokens`/`completed` 都会让救援链收敛，不会几小时后还在继承旧计数；
- 同一 (会话, 回合) 只救一次：`turn/end` 重放/双投递不会双开；
- **子代理会话（`session.header.origin === "subagent"`）不续跑**：父代理在子代理 turn 结束时已拿到结果继续往下走，替子会话递「继续」是错位动作；
- 设置页状态卡会显示「内容筛救援」这条链的当前状态（第几次、切到哪、为什么停手）。

**剥图投影**：`image/offload` 事件需要有人注册投影（`registerMessageProjection`）才会被消费——官方 compaction-image-offload 插件在本 profile 未加载，所以本插件**自带同款投影**（apply 时注册），剥图自洽，不依赖官方插件状态。投影照官方实现补齐了校验（只许 targets、seq 必须是当前 surface 节点、索引严格递增）并冻结派生消息。

## 输出截断自动续写（0.4.0 并入）

模型输出撞到 maxTokens 上限时，`turn/end` 的 `reason.kind === "max-tokens"`，GUI 提示「发送"继续"可让模型接着输出」。本插件自动往该会话递一条 `继续`（`sessionController.prompt`，与输入框同一条路），模型接着上次的输出继续，上下文无损。

- **正文只有配置里那句（默认「继续」）**，不加 `[自动续写 1/3]` 之类的内部前缀：这条消息是永久写进账本的 user 消息，前缀会一直污染上下文。计数、档位、原因都只进插件日志与状态卡。
- **防循环**：同一会话连续自动续写上限 `autoContinue.maxContinues`（默认 3），正常完成即清零，递送失败不占额度；同一回合的重复投递幂等跳过。
- `error` / `aborted` 结束的回合不触发续写。

## 延迟探测（0.7.0）

设置页「模型延迟」卡片，点「测延迟」对**已配置的模型**逐条测一轮：目标 = 备选链（按勾选顺序）+ 内容筛兜底；两者都空且 autoChain 开着时，退而测每个认识的 provider 的目录。

- **call 模式（默认）**：每条目标发一个 `maxTokens=1` 的最小真实请求，取「第一个流 chunk」的耗时（首响应）。认证 → 模型校验 → 上游起流整条链路走一遍，链路任何一环坏了都直接显示为失败——这正是故障转移关心的信号。每条成本约 1 个 token。
- **catalog 模式**：只测 `listModels` 目录 RTT。零 token 成本，但只有 provider 粒度，且可能撞上适配器自己的目录缓存而偏小（仅供「这条线还通着」参考）。
- 结果按「通→慢」排序展示（最快的在最上面）；失败行带原因（超时/上游报错/目录拿不到）。**真实请求失败时会自动补测**：如果已配置备选缺少 30 分钟内的新鲜探测数据，先对配置链/兜底逐条探测（call 模式每条约 1 token），再从实测健康的候选中优先选择首响应延迟最低者；测量结果有效 30 分钟。探测失败不记熔断（那是真实请求失败的职责）。
- 「测延迟」按钮任何时候都能点；`latency.enabled` + `intervalMinutes`（>0）开自动轮测（60s 心跳检查，改间隔下一拍生效）。
- 数据接口：`POST /dsh-model-failover/probe`（触发一轮并返回结果）、`GET /dsh-model-failover/latency`（只读当前状态）；`/status` 里也带 `latency`。
- 防挂死：call 模式带 AbortSignal（`timeoutMs` 超时即断流），外层再加一道 `timeoutMs + 1.5s` 硬顶兜底——适配器不接 signal 也拖不死整轮。请求级超时定时器保持引用，确保挂起 Promise 能被超时结果收敛；只有后台心跳使用 `unref`。上一轮没跑完时再点只提示「测着呢…」，不会并发开第二轮。

## 延迟巡检自动切换（0.8.0，autoShift，默认关）

设置页开关打开后：探测按 `latency.intervalMinutes` 的节奏跑（**要每 5 分钟巡检就把间隔设 5**），每轮探测落地后评估在册会话——**会话当前路线探测不通时，自动切到实测最快且健康的备选**。

为什么不是「每 5 分钟无条件切到最低延迟」——裸想法有四个逻辑漏洞，这里逐个堵死：

| 裸想法的漏洞 | 护栏 |
| --- | --- |
| 延迟 ≠ 用户的链顺序：纯按延迟切会不停把会话从手勾的偏好模型上拽走 | 只动「当前路线探测不通」的会话；**健康路线延迟再高也不碰**（延迟不是切换理由） |
| 延迟分钟级抖动 → 每 5 分钟乒乓一次，账本堆满 `model/selection`、每次切换注入 `[model changed]` 提示污染上下文 | 同会话两次自动切换最少隔 `autoShift.cooldownMinutes`（默认 30 分钟） |
| 上游大面积故障时全员连切 = 雪崩 | 一轮最多切 `autoShift.maxPerRound` 个（默认 3），LRU 倒序先照顾最近活跃的会话 |
| 回合中途写持久选择会和 llm-retry / 救援链打架 | agent 非空闲（回合在跑）跳过，下一轮再评估 |
| 目的地可能是用户排除的/熔断中的源 | `excludeProviders` 与熔断照旧生效；目的地只从「本轮实测健康」的候选里挑最快 |

- 巡检开着时，在册会话的当前路线也会被纳入探测目标——否则「正踩在死路上」这个核心场景永远测不到（它的路线不在链里）。
- 总闸关着（默认）时：什么都不切，会话路线也不进探测目标（不多测）。
- 与失败驱动的切换**分工**：失败驱动处理「请求撞上错误」，必要时先补测并优先选择实测延迟最低的健康备选；巡检处理「下一句话来之前路线已经死了」——省掉白烧一轮 llm-retry 退避的等待。两者共用 `selectRoute` 通道。
- 每次巡检切换进「最近切换」（原因带 `LATENCY_PROBE`、目的地、实测毫秒数），状态卡显示冷却中的会话数与上次巡检时间。

## 请求节流（0.10.0，throttle，默认关）

免费层按「每分钟调用次数」限流（NVIDIA 控制台明示 **Up to 40 rpm，账户级**）。探测是 20 tokens 的稀发小请求，永远撞不到这个墙——429 只会在真实使用叠起来时出现。请求节流挂在 `llm/stream` 入口（每次模型调用的必经 waterfall）：按窗口做滑动计数，**达到上限就排队等最早那次滑出窗口再发**，从源头把「每分钟 40 次」压住。

- **口径** `throttle.scope`：`provider`（默认，每个 provider 各自 40——适合「每个 key 独立账户」，多个会话共享同一 provider 的窗口）；`global`（所有 provider 共享 40——适合多把 key 其实是同一账户）。
- **超频即排队**：`windowMs` 默认 60 秒，`maxWaitMs` 默认 15 秒——排队超时则放行，交给失败转移兜底（不把请求无限挂起）。要更稳可调大 `maxWaitMs`。
- 排队是**确定性等待**，不是失败：429 从「随机失败 + 随机切换」变成「按窗口排队的延迟」。
- 探测/自动续写/重试都走同一个入口，全都被计数——重试链不再是配额放大器。
- 设置页：总开关 + 口径（provider/global）+ 每分钟上限 + 最大排队秒数；状态卡显示每个窗口的 `已用/上限（排队数）`。

## 0.12.0：失败分类 / 额度组 / 状态机 / 被动统计 / 决策解释

- **429 分类**（`classifyFailure`）：rpm（分钟调用数）/ tpm（token 预算）/ concurrency / account（402、余额、quota）/ server / timeout / auth，各有冷却基线（rpm 2min、tpm 10min、account 30min、auth 60min），再叠加阶梯（2min→10min→1h→1天）。
- **额度组**（`providerGroups`）：组内 provider 共享限流窗口与冷却——同账户多 key 不再被当成多份额度；默认每个 provider 独立（对应「每 key 独立账户」）。account 级失败**整组冷却**。
- **状态机**（`/status.states`）：open / rate_limited / half_open / degraded / healthy / unknown 统一视图；熔断过期后保留 hits 供 half_open 判定与阶梯递增（不再过期即删、重置阶梯）。
- **被动统计**（`/status.samples`）：真实请求的 TTFT（首 chunk）与成败进样本（每端点最近 20 次），调度排序优先用真实 TTFT 中位数（样本 ≥3），探测数据兜底；设置页显示「实测 TTFT 中位 + 成功率」。
- **决策解释**：每条切换记录带 `explain`（失败分类 → 排除原因 → 选中理由），设置页折叠展示。
- 单测 88 条全绿（新增 classifyFailure 分类、组级冷却、被动样本与状态机）。

> 驻留时间/切换优势阈值：失败驱动切换必须立即生效（驻留会伤救火），性能型切换由 `autoShift.cooldownMinutes`（默认 30 分钟）兜底——重写驻留机制在当前调度结构里没有额外收益，故未引入。
## 候选怎么选

## 0.13.0：普通失败自动续跑（429 不再需要手动重发）

普通失败（429/超时/账户额度）后：`request-error` 在 step 级已把会话切到备选，`turn/end` 落完**自动代发「继续」**把回合接上——用户看到的从「本轮运行失败 + 手动点继续」变成「模型自己换 key 接着跑」。

- 护栏：只对可恢复失败（rpm/tpm/account/concurrency/server/timeout）；没切过路由（无备选）不代发；新路由在 429 冷却里不代发；同会话连续失败救援上限 **min(maxContinues, 3)**；子代理会话不代发（父代理已消费结果）。
- 与 422 救援共用同一套 queueContinue 通道；跟随 `autoContinue.enabled` 总闸。
- 单测 92 条全绿（新增：切后自动代发、无备选不代发、连续上限 3 次、子代理不代发）。


1. `chain` 里显式配的 `[{provider, model}]`，按顺序，同一条不重复用；
2. `autoChain`：用 `ctx.llm.listProviders()` + `ctx.llm.listModels()` 找「**别的 provider 也有同一个模型**」的路线（目录缓存 10 分钟，**每个目录请求 3 秒超时**，拉取并行化，失败结果缓存 1 分钟）。**内容筛救援只挑同模型的备源**（`sameModelOnly`），普通失败同模型优先、链上其他模型兜底。

## 配置（cordis.patch.yml 里的 config）

| 键 | 默认 | 意思 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `chain` | `[]` | 显式备选链，按顺序、重复条目自动去重；写法 `- { provider: nvmine, model: "z-ai/glm-5.3-flash" }` |
| `autoChain` | `true` | 自动「同模型换源」 |
| `maxSwitches` | `8` | 每回合最多切换几次（换回合重置）；内容筛救援的硬顶 = `maxSwitches + 2`，`0` = 内容筛也不切换 |
| `breakerMinutes` | `5` | 切失败的模型歇多少分钟再考虑（跨回合熔断）；`0` = 不歇 |
| `imageOffload` | `{enabled:true, maxImages:4, maxBytes:524288}` | 内容筛救援的剥图预算：保留张数与总字节（设置页按 KB 填，落盘字节，1KB = 1024B）双上限 |
| `contentRescue` | `{enabled:true}` | 内容筛（422）自动救援总闸：关掉后不剥图、不换源、不代发「继续」 |
| `autoContinue` | `{enabled:true, maxContinues:3, promptText:"继续"}` | 输出截断自动续写（见上） |
| `latency` | `{enabled:false, timeoutMs:8000, mode:"call", intervalMinutes:0}` | 延迟探测（0.7.0，见下）：`enabled` 只关自动轮测（手动按钮随时可用），`timeoutMs` 单条硬顶毫秒，`mode: call\|catalog`，`intervalMinutes` 轮测间隔分钟（0 = 只手动） |
| `autoShift` | `{enabled:false, cooldownMinutes:30, maxPerRound:3}` | 延迟巡检自动切换（0.8.0，默认关，见下）：只在当前路线探测不通时，切到实测最快且健康的备选 |
| `throttle` | `{enabled:false, scope:"provider", rpm:40, windowMs:60000, maxWaitMs:15000}` | 请求节流（0.10.0，默认关，见下）：按每分钟调用次数限流，超频排队等窗口滑出；scope=provider/global |
| `contentFallback` | `{provider:"deepseek-account", model:"deepseek-flash"}` | 内容筛救援的终点兜底路由；显式 `null` = 关闭兜底 |
| `excludeProviders` | `[]` | 不参与切换的 provider（比如不想动 deepseek-account） |
| `ignoreCodes` | 见下 | 额外「永不切换」的失败码，**只增不减**：默认保护（ABORTED、CONTEXT_WINDOW_EXCEEDED、INVALID_REQUEST、IMAGE_OFFLOAD_REQUIRED）永远在，这里填的是追加项 |

> `cooldownMinutes`（0.3.x 遗留）：现在宿主里会话的持久选择只能由 `selectModel` 或你手动改，没有「回合内冷却」这回事，这个键**不再影响任何行为**，设置页也已下架；留着只为兼容老覆盖层。

## 设置界面

设置 → 「模型故障转移」一节（客户端插件，往 `settings.section` 挂卡片）。备选模型是**勾选式**（勾上会显示序号 = 故障转移顺序，先勾的先试）；配置区有全部功能开关：换源上限、熔断时长、**内容筛自动救援**、**剥图预算（张数/字节）**、**输出截断自动续写（开关 + 连写上限 + 续写指令）**。

- 运行状态卡：累计切换、熔断中、**内容筛救援链状态（第几次 / 切到哪 / 为什么停手）**、**模型延迟摘要（几条通/最快谁/上次时间）**、设置页覆盖项、插件日志尾部。
- 「模型延迟」卡片：「测延迟」按钮 + 每条目标的延迟/状态/时间（通的按快→慢排）；配置区有探测方式（真实请求/只测目录）、单条超时、自动轮测开关与间隔、**延迟巡检自动切换（开关 + 冷却分钟 + 一轮上限）**。
- 「保存」写进数据目录的 `config.json` **覆盖层**（优先于 `cordis.patch.yml` 的 config，不碰 profile 文件），立刻生效、不用重启；「还原」只是丢掉未保存的编辑；「全部回落默认」清空覆盖层。
- 数字项留空/乱填会当场报错并**一个键都不发**（早先 `Number(x) || 0` 会把空输入框变成 0，等于静默关掉那项功能）。
- 覆盖层文件损坏/带 BOM 时：BOM 会被剥掉照读；真损坏会复制一份 `.bak`（原件保留）、继续用上一次成功的配置，并在状态卡红字提示。**注意**：设置页覆盖层里的值一旦保存就固定，之后改 `cordis.patch.yml` 不再影响它们——想回到补丁值请点「全部回落默认」。

## 行为细节

- **熔断**：切失败的模型记一笔「歇 `breakerMinutes` 分钟」，往后的回合挑候选直接跳过歇着的——一个端点整体宕掉时，第一个回合把链上它的几条试完记满，之后的回合就直奔活着的备选。全都歇着时赌一把挑链首（端点可能自己好了）；provider 报 `providerRetryAfterMs`（429 常带）就按它扩延，封顶半小时。**内容筛救援不赌**（连续 422 的回合直接落兜底，别再撞）。
- **跨回合状态**：熔断/候选状态在内存里，宿主重启即清空。会话的持久选择由本插件走 `sessionController.selectModel()` 写，或者你手动改。
- **全局默认模型不被救援改掉**：宿主 `selectModel` 会顺手把「新建会话的默认模型」也存下来，本插件切完会把它改回原值——一次 422 救援不该永久改你的默认模型。
- **手动换模型优先**：你在模型选择里手动换了模型 → 插件立刻放弃进行中的故障转移，从新路由重新出发，不跟你的选择打架。
- **流内 422 的落点**：422 是流内终局错误（pi-ai 把 HTTP 422 转成 finish chunk），宿主送进 `agent/request-error` waterfall（dsh-agent-loop:1152），最终以 `turn/end reason.kind === "error"` 收尾。`{kind:"retry"}` 是唯一合法的回合内重试通道（不改路由才合法）；换源 + 续跑在 turn 级（会话空闲，选择可以写）。
- 换模型这件事在会话日志里可见（宿主本来就会记 `request/header` 与 `model/selection`），插件自己的日志带 `[model-failover]` 前缀（设置页状态卡可看）。

## 已知边界

- 「换 provider 重试」要求备选 provider 的 key 有效、模型目录能列出来；目录列不出来的 provider 不参与 autoChain（显式 chain 不受此限，但打了也会失败再升级）。
- 422 的 failure 可能只有 `{message, code:"PI_AI_ERROR"}`（没有 status）——识别同时看 `status === 422`、消息里的 422/`content safety`/`screening`，措辞变了也不会漏。
- `reasoningEffort` 等 select 不带的控件：宿主在重放 selection 时会沿用会话当前值。
- 熔断/连续续写/救援链计数在内存里，宿主重启即清空。
- 子代理会话只换源、不代发「继续」（父代理已消费子代理的结果，续写会错位）。

## 验证

- 单测：`node --test test/`（83 条，三个文件：`failover.test.mjs` 主流程（含延迟探测 call/catalog/超时/并发闸、巡检护栏、429 限流感知、请求节流排队与 global 口径）+ `gap.test.mjs` 真机形状与边界 + `client.test.mjs` 设置页真渲染/真 payload）。
- 真机：把某个会话的模型切到一个必失败的 provider/model，发一句话，看日志出现「切到 …」且回复正常；设置页改配置看状态卡变化。

## 卸载

宿主 GUI 里禁用/删除 `dsh-model-failover` 即可；或把本目录从 profile 移除后重启宿主。
