# dsh-model-failover

模型请求失败之后，自动换一条路重试：同一个模型换一个 provider（换 key/换源）优先，实在没有再按你配的 `chain` 换模型。

## 和官方 dsh-llm-retry 的分工

官方 dsh-llm-retry 先注册，它负责**同模型重试**（按 provider 的 retryPolicy，默认 normal、最多 5 次、可重试码 EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT）。它重试耗尽、或者遇到的失败码根本不在它的名单里（AUTH、QUOTA、INVALID_CREDENTIAL 这类），才会把决定权交出来。本插件只接它交出来的活：选备选路由，返回 `{kind:"retry"}`，下一次 `agent/request` 里替换 provider/model。

所以实际时间线是：

1. 请求失败（比如 429）→ llm-retry 同模型退避重试（最多 5 次，间隔 0.5s→10s）；
2. 还是不行 → 本插件接管：切到备选（日志 `[model-failover] …失败（RATE_LIMIT，HTTP 429），切到 …`）；
3. 备选也不行 → 本回合最多再切 `maxSwitches` 次（默认 8），然后放弃，让这一步正常失败。

## 候选怎么选

1. `chain` 里显式配的 `[{provider, model}]`，按顺序，同一条不重复用；
2. `autoChain`：用 `ctx.llm.listProviders()` + `ctx.llm.listModels()` 找「**别的 provider 也有同一个模型**」的路线（模型目录缓存 10 分钟，失败结果缓存 1 分钟，不反复打网络）。

## 配置（cordis.patch.yml 里的 config）

| 键 | 默认 | 意思 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `chain` | `[]` | 显式备选链，如 `[{provider: nvmine, model: z-ai/glm-5.3-flash}]`；优先于 autoChain |
| `autoChain` | `true` | 自动「同模型换源」 |
| `maxSwitches` | `8` | 每回合最多切换几次（换回合就重置） |
| `cooldownMinutes` | `10` | 切走之后保持备选多少分钟，免得每个新回合都先撞一次死掉的主模型；到点自动回主模型 |
| `breakerMinutes` | `5` | 切失败的模型歇多少分钟再考虑（跨回合熔断，见下）；`0` = 不歇 |
| `imageOffload` | `{enabled:true, maxImages:4, maxBytes:524288}` | 内容筛救援：422 时先剥旧图保模型（见下），张数与字节双预算 |
| `autoContinue` | `{enabled:true, maxContinues:3, promptText:"继续"}` | 输出截断自动续写：turn/end 为 max-tokens 时自动往会话递「继续」，替用户省掉手动发送；`maxContinues` 是同会话连续续写上限（防循环），正常完成清零 |
| `excludeProviders` | `[]` | 不参与切换的 provider（比如不想动 deepseek-account） |
| `ignoreCodes` | 见下 | 永不切换的失败码，默认 `ABORTED`（你主动停）、`CONTEXT_WINDOW_EXCEEDED`（上下文超限，换模型救不了）、`INVALID_REQUEST`（请求本身坏了）、`IMAGE_OFFLOAD_REQUIRED` |

配了 `ignoreCodes` 就是**整体替换**默认名单（不是追加）。

## 设置界面

设置 → 「模型故障转移」一节（客户端插件，往 `settings.section` 挂卡片）。备选模型是**勾选式**：打开页面时向 `/models` 拉一遍各 provider 的模型目录（带缓存，首次可能要几秒），勾上的进备选链、先勾的先试；没勾任何一个就只靠自动找同模型备用源。某个 provider 想整个排除（连自动兜底也不挑它），在分组标题上勾「整组不切」。配置区有「失败的模型歇 N 分钟再试」（`breakerMinutes`）；运行状态卡里能看到「熔断中」的候选和各自还剩几分钟。改的是插件数据目录里的 `config.json` **覆盖层**（优先于 cordis.patch.yml 的 config，不碰 profile 文件），保存即生效（2 秒内缓存刷新），不用重启。「不切的失败码」用顿号分隔；留空 = 回落默认。界面每 5 秒拉一次 `/dsh-model-failover/status`，能看到最近切换、走着的会话和插件日志尾部。删掉覆盖层文件就完全回到 patch 配置。

## 行为细节

- **内容筛救援（0.3.3）**：上游内容安全筛（NVIDIA NIM 的 `422: input rejected by content safety screening`，code `PI_AI_ERROR`）发生在流式返回里，不冒泡到 `agent/request-error`——原版 contentFallback 接不到它，用户只能手动切模型（2026-11-29 nvw/z-ai/glm-5.3-flash 现场：turn 3/4 两次 422 无自动切换）。现在 `agent/error` 补接，救援顺序两步：
  1. **先剥旧图、保模型**（`imageOffload`，默认开）：422 实测是图太多（NIM 内容筛对图片数量敏感：5 张 200 / 14 张 422，2MB 纯文本 200）。按 `maxImages`（默认 4）把最旧的图片标记 `image/offload`——账本一字不动，请求里换占位文本（与官方 image-offload 同一套协议）。**重发消息即跑在原模型上**，图只丢在请求里、翻账本还在。
  2. **剥不动才换模型**：没有图可剥（或 imageOffload 关掉/失败）→ 走 `contentFallback` 切官方兜底（默认 deepseek-account/deepseek-flash）。
  两条路都是写会话持久选择/事件，不碰回合内请求，不违反 selection 守卫；同路由不空转，非 422 的流内错误不受影响。
- 熔断：切走后 `cooldownMinutes` 内一直用备选；冷却一到，下一次请求自动回主模型，再失败再走一遍上面的流程。
- **流内 422 兜底（0.3.3）**：上游内容安全筛（NVIDIA NIM 的 `422: input rejected by content safety screening`，code `PI_AI_ERROR`）发生在**流式返回里**，不冒泡到 `agent/request-error`——原版 contentFallback 接不到它，用户只能手动切模型（2026-11-29 nvw/z-ai/glm-5.3-flash 现场：turn 3/4 两次 422 无自动切换）。现在 `agent/error` 补接：识别出 422/内容筛后记熔断 + `agent.model.select(contentFallback)`，下一句即跑在官方兜底上；同路由不空转，非 422 的流内错误不受影响。
- **跨回合熔断（0.3.0）**：切失败的模型记一笔「歇 `breakerMinutes` 分钟」，往后的回合挑候选直接跳过歇着的——一个端点整体宕掉时（2026-11-08 的 NIM 故障那样），第一个回合把链上它的几条试完记满，之后的回合就直奔活着的备选，不再每回合白撞一遍。全都歇着时赌一把挑链首（端点可能自己好了）；provider 报 `providerRetryAfterMs`（429 常带）就按它扩延，封顶半小时。切到上限放弃时会松开备选，下回合从主路由重新出发，不把最后那个死模型钉在会话上。
- 你在模型选择里手动换了模型 → 立刻放弃进行中的故障转移，不跟你的选择打架。
- 状态只在内存里，宿主重启即清空。
- 换模型这件事在会话日志里可见（宿主本来就会记 `request/header`），插件自己的日志带 `[model-failover]` 前缀。
- 不给模型发「模型换了」的提示消息（v1 从简）；官方那条 notice 只跟用户手动切换挂钩。

## 已知边界

- 「换 provider 重试」要求备选 provider 的 key 有效、模型目录能列出来；目录列不出来的 provider 不参与 autoChain（显式 chain 不受此限，但打了也会失败再升级）。
- `reasoningEffort` 等控件原样带过去；备选模型不支持时那次尝试会失败，然后照常升级或放弃。
- 不切换不代表放弃错误处理：剩下的码（PI_AI_ERROR 等未知码）默认**会**尝试切换一次。

## 验证

- 单测：`node --test test/failover.test.mjs`（11 条，含跨回合熔断、retryAfter 封顶、放弃松开备选、设置页补丁校验与 /models 目录路由）。
- 真机：把某个会话的模型切到一个必失败的 provider/model，发一句话，看日志出现「切到 …（同模型换源）」且回复正常；设置页改配置看状态卡变化。

## 卸载

宿主 GUI 里禁用/删除 `dsh-model-failover` 即可；或把本目录从 profile 移除后重启宿主。
