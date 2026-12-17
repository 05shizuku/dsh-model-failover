/**
 * dsh-model-failover —— 模型请求失败后自动换 provider/model 重试。
 *
 * 与官方 dsh-llm-retry 的分工（重要）：
 * - dsh-llm-retry 属 base bundle，注册早，它的监听在 waterfall 外层：同模型、
 *   按 provider 的 retryPolicy（默认 normal，maxRetries=5，可重试码
 *   EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT）先退避重试。
 * - 只有当它放弃（次数用完，或失败码不在可重试名单——比如 AUTH、QUOTA、
 *   INVALID_CREDENTIAL）调 next() 时，才轮到我们。
 * - v0.3.1 起（适配 DSH 2.0.23-next / agent-loop 0.2.2-rc.3 的新守卫）：
 *   新版 agent-loop 在 step 准备时就把模型钉死（decision.selection），并在
 *   agent/request 瀑布返回后校验「提案必须等于已固定的 selection」，不等就
 *   拒绝整个回合（"use agent.model.select() before step preparation"）。
 *   所以「回合内改写请求换模型重试」在这个版本里是架构性禁止的——再那么干
 *   会把每个会话都撞死在守卫上（就是「换了模型就用不了」的根源）。
 *   现在的正确动作：失败时记录熔断，然后调用 agent.model.select()（官方
 *   指定的合法入口，往会话写一条 model/selection，自带 [model changed]
 *   提示）把会话切到备选；当前回合按原错误结束，用户重发的下一条消息自动
 *   跑在健康模型上。agent/request 监听只记账、绝不改写。
 *
 * 候选顺序：
 * 1) 配置里的 chain（显式 [{provider,model}]，按顺序，跳过已试过的）；
 * 2) autoChain：同模型换源——用 ctx.llm.listProviders() + ctx.llm.listModels()
 *    找「别的 provider 也提供同一个模型」的路线（目录缓存 10 分钟）。
 *
 * 熔断：切走之后会话一直用备选（免得每个新回合都先撞一次死掉的主模型）；
 * 上游自己换了路由（比如你在模型选择里手动换模型）则立刻放弃故障转移、
 * 从新路由重新出发。（v0.3.2 注：旧版的「冷却分钟数后自动回主模型」在
 * 新架构里不再成立——会话的持久选择只能由 agent.model.select() 或你手动改，
 * 插件不再在回合内改写请求，也就没有「回合内冷却」这回事了。）
 *
 * 跨回合熔断（0.3.0 起）：切失败的模型记一笔「歇 breakerMinutes 分钟」，
 * 往后的回合挑候选直接跳过歇着的（不再白撞一遍）。全都歇着时赌一把挑链首，
 * 给端点留恢复机会。provider 带 providerRetryAfterMs（429 常带）就按它扩延，
 * 封顶半小时。挑出的备选与刚失败的路由相同（比如官方通道自己被审查）则不切。
 *
 * 配置来源（0.2.0 起）：
 * - 补丁里的 config 是默认值；
 * - 数据目录（~/.dsh/.dsh-model-failover/config.json）里的覆盖层优先，
 *   设置页写的就落在这里——改完立刻生效，不用重启宿主；
 * - 覆盖层里某键写成 null = 这一项回落补丁默认。
 *
 * 设置页：client 半边挂在 设置 → 模型故障转移，数据走本插件挂的
 * /dsh-model-failover/*（同源 fetch）。webServer 没起来时插件照常跑，
 * 只是设置页读不到。
 *
 * 延迟探测（0.7.0）：对已配置的备选链/兜底逐条测延迟（call 模式发 maxTokens=1 的
 * 最小真实请求测首响应，catalog 模式只测目录 RTT）；设置页「测延迟」按钮手动触发，
 * latency.intervalMinutes > 0 时按间隔自动轮测；真实失败时若备选测量已过期，会先补测，再优先切到实测最快的健康候选。
 *
 * 延迟巡检自动切换（0.8.0，autoShift，默认关）：探测数据落地后评估在册会话——
 * 只动「当前路线探测不通」的会话，切到实测最快且健康的备选；健康路线永不碰、
 * 同会话有冷却、agent 非空闲跳过、一轮有总量上限。巡检节奏跟 latency.intervalMinutes。
 */

import { join, dirname } from "node:path";
import { homedir } from "node:os";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  existsSync,
  copyFileSync,
  openSync,
  closeSync,
  fsyncSync,
  unlinkSync
} from "node:fs";
/* 0.15.0 模块拆分：分类器（纯函数零状态）。对外导出经 index.js re-export 保持不变，
 * 测试与外部引用一字不动。 */
import { FAILURE_COOLDOWN_MINUTES, classifyFailure, isAbortLike, isContentScreeningFailure } from "./failure-classifier.js";
import { createRouteHealthStore } from "./route-health-store.js";
import { createCandidateSelector } from "./candidate-selector.js";
import { createRecoveryCoordinator } from "./recovery-coordinator.js";

export { classifyFailure, isContentScreeningFailure } from "./failure-classifier.js";
export { createRecoveryCoordinator } from "./recovery-coordinator.js";

export const name = "dsh-model-failover";
export const inject = ["llm", "webServer", "connection", "sessions", "sessionController", "agents"];

const VERSION = "0.17.0"; /* 0.17.0：切换能力匹配 + 探测/目录优化——①能力门禁：pickCandidate 前经 llm.resolveModelInfo（可选，无则行为与 0.16.x 一致）检查候选对当前请求形状（图片/reasoningEffort/maxTokens/上下文/工具）的兼容性，字段宽松识别、缺失跳过、查询 500ms 超时 + 缓存（成功 10min/失败 1min）、明确不匹配才剔除（不进兜底赌名单），绝因信息不全而拒绝切换；②救火不等探测：request-error 的补数据探测转后台（照旧不触发巡检防双切），切换按已知健康数据/链顺序立即进行；③目录请求 in-flight 去重（并发共享同一次飞行）；④快照写盘失败告警修复（链尾吞错不再丢 warn）。0.16.x：coordinator 文件化 + 熔断快照 + 生命周期收尾。0.15.0：模块拆分。0.14.x：状态机 + 三不变量。0.13.x：审查收尾。 */

/* 失败分类（FAILURE_COOLDOWN_MINUTES / classifyFailure）已搬至 failure-classifier.js（0.15.0）。
 * TTFT 口径：正文 chunk = 非 finish、非 usage 这类纯元数据。探测与被动样本共用
 * 这一个判定，否则「usage 先到」的流两边会量出不一样的首响应时间（0.13.3 复核）。 */
function isMetaChunk(chunk) {
  return chunk?.type === "finish" || chunk?.type === "usage";
}


/* isAbortLike 已搬至 failure-classifier.js（0.15.0） */

/** 永不切换的失败码：这些失败换模型救不了，或者不该由我们替用户做主。 */
const DEFAULT_IGNORE_CODES = Object.freeze([
  "ABORTED" /* 用户主动中止，绝不能替他重试 */,
  "CONTEXT_WINDOW_EXCEEDED" /* 上下文超限，换同量级模型救不了 */,
  "INVALID_REQUEST" /* 请求本身坏了，换谁都会再坏一次 */,
  "IMAGE_OFFLOAD_REQUIRED" /* 需要图片卸载，不是 provider 的错 */
]);

/* MODEL_CACHE_* 已搬至 candidate-selector.js（0.15.0） */

/** 覆盖层重读间隔：设置页改完最多等这么久生效 */
const CFG_REFRESH_MS = 2_000;
/** 最多记着的 agent 状态条数（内存防涨） */
const AGENT_CAP = 120;
/* BREAKER_EXTEND_CAP_MS / 阶梯矩阵已随熔断语义搬至 route-health-store.js（0.15.0） */

function asArray(v) {
  return Array.isArray(v) ? v : [];
}
function asBool(v, dflt) {
  return typeof v === "boolean" ? v : dflt;
}
function asCount(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}
function routeKey(r) {
  return `${r.provider}/${r.model ?? ""}`;
}
/* isContentScreeningFailure 已搬至 failure-classifier.js（0.15.0） */
function routeLabel(r) {
  return r?.model ? `${r.provider}/${r.model}` : `${r?.provider ?? "?"}/?`;
}
/**
 * 从会话里挑「最旧的 retained 图片」，剥到剩余张数 ≤ maxImages 且总字节 ≤ maxBytes；
 * 返回剥了几张。
 *
 * 与官方 dsh-compaction-image-offload 同一套事件协议：给会话 append 一条
 * `image/offload`（targets: [{ seq, imageIndexes }]），账本一字不动——请求构造时
 * pi-ai 的 projectOffloadedImages 会把这些图替换成占位文本（[图片已剥离]），
 * 模型和上游内容筛都看不到它们。这是 2026-11-29 的图量救援：NVIDIA NIM 的
 * 422 content safety screening 实测对图片负载敏感（5 张小图 200 / 14 张 422，
 * 2MB 纯文本 200）——真机上 YG 的截图单张就有 1-2MB，光按张数剥不够，
 * 按字节预算一起算（byte 预算兜底）。
 *
 * @param session - 宿主 sessions.get(agentId) 拿到的 live Session
 * @param maxImages - 保留多少张 retained 图（其余从最旧的开始剥）
 * @param maxBytes - 保留图片的总字节上限（attachment.bytes 估算）
 * @returns 实际剥掉的张数（0 = 没得剥）
 */
function offloadOldestImagesToLimit(session, maxImages, maxBytes) {
  if (!session || typeof session.append !== "function") return 0;
  /* 遍历 surface.nodes（官方 image-offload 同款）：投影校验要求 target seq 必须是
   * 「当前 surface 节点」——压缩折叠过的老消息不在 surface 上，用全量 log 会挑出
   * 非法 seq，append 时被投影校验拒掉（静默失败）。surface.nodes 是 seq 列表。 */
  const surfaceSeqs = session.surface?.nodes;
  let events;
  if (Array.isArray(surfaceSeqs) || (surfaceSeqs && typeof surfaceSeqs[Symbol.iterator] === "function")) {
    events = [...surfaceSeqs].map((seq) => (typeof session.eventAt === "function" ? session.eventAt(seq) : null)).filter(Boolean);
  } else if (typeof session.snapshotEvents === "function") {
    events = session.snapshotEvents();
  } else {
    return 0;
  }
  if (!Array.isArray(events)) return 0;
  /** @type {{ seq: number, imageIndex: number, bytes: number }[]} */
  const images = [];
  for (const event of events) {
    if (!event || (event.type !== "user/message" && event.type !== "tool/result")) continue;
    let message;
    try {
      message =
        typeof session.deriveEventMessage === "function"
          ? session.deriveEventMessage(event)
          : event.data?.message ?? event.data;
    } catch {
      message = event.data?.message ?? event.data;
    }
    if (!message || !Array.isArray(message.content)) continue;
    let imageIndex = 0;
    for (const block of message.content) {
      if (!block || block.type !== "image") continue;
      if (block.offloaded !== true) {
        const bytes = Number(block.attachment?.bytes ?? block.bytes ?? 0);
        images.push({ seq: event.seq, imageIndex, bytes: Number.isFinite(bytes) ? bytes : 0 });
      }
      imageIndex += 1;
    }
  }
  const total = images.reduce((sum, img) => sum + img.bytes, 0);
  const excessCount = Math.max(0, images.length - maxImages);
  const excessBytes = maxBytes > 0 ? Math.max(0, total - maxBytes) : 0;
  if (excessCount <= 0 && excessBytes <= 0) return 0;
  // 从最旧的开始逐张剥，每剥一张重算两个维度，直到「剩余张数 ≤ maxImages 且
  // 剩余字节 ≤ maxBytes」都满足（或剥光——0 张 0 字节恒在预算内）
  const bySeq = new Map();
  let removed = 0;
  let removedBytes = 0;
  for (let i = 0; i < images.length; i++) {
    const remainingCount = images.length - removed;
    const remainingBytes = total - removedBytes;
    if (remainingCount <= maxImages && (maxBytes <= 0 || remainingBytes <= maxBytes)) break;
    const img = images[i];
    if (!bySeq.has(img.seq)) bySeq.set(img.seq, []);
    bySeq.get(img.seq).push(img.imageIndex);
    removed += 1;
    removedBytes += img.bytes;
  }
  if (removed <= 0) return 0;
  const targets = [...bySeq].map(([seq, imageIndexes]) => ({ seq, imageIndexes }));
  /* 逐 target 提交（2026-12-09 审查修）：一次提交全部 target 时，只要其中一张是脏的
   * （已被别处剥过 / 索引不存在），投影会在 append 里 throw，把整批都带没——剥图整档
   * 静默降级成 0 张。逐条试、脏的跳过、能剥的照样剥。 */
  let removedOk = 0;
  for (const target of targets) {
    try {
      session.append("image/offload", { targets: [target] });
      removedOk += target.imageIndexes.length;
    } catch (err) {
      try {
        ctxLoggerWarn(`跳过 seq ${target.seq} 的剥图：${err?.message ?? err}`);
      } catch { /* ignore */ }
    }
  }
  return removedOk;
}

/** 模块级 warn（offload 在 apply 闭包外，拿不到那里的 warn） */
function ctxLoggerWarn(line) {
  console.warn(`[model-failover] ${line}`);
}

/**
 * 按 agentId 拿会话并剥图（request-error 与 turn 级救援两处共用）。
 *
 * 2026-12-09 修（子代理审查抓的）：只按 `agent?.id` 找会话是脆的——turn 级救援手上
 * 只有 `session`，`agents.get(sessionId)` 可能拿不到 live agent（冷会话/已换出），
 * 那时这里会静默返回 0，剥图整档被跳过。现在优先用调用方给的 sessionId，再退 agent.id。
 *
 * @returns 实际剥掉的张数（0 = 没拿到会话 / 没得剥）
 */
function tryOffloadImagesForAgent(ctx, agent, imageOffload, sessionId) {
  const sessions = ctx?.get?.("sessions") ?? null;
  const id = String(sessionId ?? agent?.id ?? "");
  const session = sessions && typeof sessions.get === "function" && id ? sessions.get(id) : null;
  if (!session) return 0;
  return offloadOldestImagesToLimit(session, imageOffload.maxImages, imageOffload.maxBytes);
}

/**
 * 0.17.0：会话里是否还有未剥离的 retained 图片（能力匹配用——只读扫描，不动账本）。
 * 与 offloadOldestImagesToLimit 同一套事件遍历（surface 优先、快照兜底）。
 * @param {Record<string, unknown>} agent - 宿主 agent（agent.session 可能就是 live Session）
 * @param {string} sessionId
 * @returns {boolean}
 */
function sessionHasLiveImages(ctx, agent, sessionId) {
  let session = null;
  if (agent?.session && (typeof agent.session.append === "function" || typeof agent.session.snapshotEvents === "function")) {
    session = agent.session;
  } else {
    const sessions = ctx?.get?.("sessions") ?? null;
    session = sessions && typeof sessions.get === "function" && sessionId ? sessions.get(sessionId) : null;
  }
  if (!session) return false;
  const surfaceSeqs = session.surface?.nodes;
  let events;
  if (Array.isArray(surfaceSeqs) || (surfaceSeqs && typeof surfaceSeqs[Symbol.iterator] === "function")) {
    events = [...surfaceSeqs].map((seq) => (typeof session.eventAt === "function" ? session.eventAt(seq) : null)).filter(Boolean);
  } else if (typeof session.snapshotEvents === "function") {
    events = session.snapshotEvents();
  } else {
    return false;
  }
  if (!Array.isArray(events)) return false;
  for (const event of events) {
    if (!event || (event.type !== "user/message" && event.type !== "tool/result")) continue;
    let message;
    try {
      message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(event) : event.data?.message ?? event.data;
    } catch {
      message = event.data?.message ?? event.data;
    }
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && block.type === "image" && block.offloaded !== true) return true;
    }
  }
  return false;
}
/**
 * 把 config 收拾成内部形状（不引 schemastery，零依赖）。
 * @param {Record<string, unknown>} raw
 */
/** 一条 { provider, model } 路由，不合法返回 null。 */
function asRoute(v) {
  return v && typeof v === "object" && typeof v.provider === "string" && v.provider &&
    typeof v.model === "string" && v.model
    ? { provider: v.provider, model: v.model }
    : null;
}
/** 内容审查失败时的兜底路由；显式配置 null 表示不兜底。 */
const DEFAULT_CONTENT_FALLBACK = Object.freeze({ provider: "deepseek-account", model: "deepseek-flash" });

/** 延迟探测的合法模式：call = 发 maxTokens=1 的最小真实请求测首响应（默认，模型粒度、
 * 最贴近真实切换体验，但每条目标花一个 token）；catalog = 只测 listModels 目录 RTT
 * （零 token 成本，但只有 provider 粒度，且可能撞上适配器自己的目录缓存而偏小）。 */
const LATENCY_MODES = new Set(["call", "catalog"]);

export function resolveConfig(raw = {}) {
  const chain = [];
  const seenChain = new Set(); // 手写补丁/覆盖层里的重复条目按首次出现去重
  for (const e of asArray(raw.chain)) {
    if (!(e && typeof e === "object" && typeof e.provider === "string" && e.provider && typeof e.model === "string" && e.model)) continue;
    const key = `${e.provider}\u0000${e.model}`;
    if (seenChain.has(key)) continue;
    seenChain.add(key);
    chain.push({ provider: e.provider, model: e.model });
  }
  return {
    enabled: asBool(raw.enabled, true),
    autoChain: asBool(raw.autoChain, true),
    maxSwitches: asCount(raw.maxSwitches, 8),
    cooldownMinutes: asCount(raw.cooldownMinutes, 10),
    breakerMinutes: asCount(raw.breakerMinutes, 5),
    /* selectModel 的确认等待（内部键，设置页不发）：超时后状态机标 uncertain
     * 而非 failed——宿主可能仍在写入。测试用它把 2500ms 缩到毫秒级。 */
    routeSwitchTimeoutMs: Math.max(1, asCount(raw.routeSwitchTimeoutMs, 2500)),
    /* uncertain 宽容期（内部键）：宿主晚于这个窗口才确认的，视为挂死，允许新操作接手 */
    routeSwitchUncertainGraceMs: Math.max(1, asCount(raw.routeSwitchUncertainGraceMs, 30_000)),
    /* 熔断快照写盘节流（内部键）：按 snapshotVersion 比对，有变化才写。下限 1ms——
     * 节流的保护是版本比对不是间隔，测试可把它缩到毫秒级。 */
    healthSnapshotIntervalMs: Math.max(1, asCount(raw.healthSnapshotIntervalMs, 10_000)),
    contentFallback: raw.contentFallback === null ? null : (asRoute(raw.contentFallback) ?? { ...DEFAULT_CONTENT_FALLBACK }),
    /* 2026-11-29：内容筛救援的图片剥离。NVIDIA NIM 的 422 content safety screening
     * 对「上下文图片负载」敏感（实测 5 张小图 200、14 张 422，纯文本 2MB 200）；
     * 真机上单张截图就有 1-2MB，光按张数剥不够——张数与字节双预算。
     * 开启后 422 时优先把最旧的图片标记 offload（会话账本不动，请求里换成占位文本），
     * 保住原模型；剥到预算内还 422 才走 contentFallback 换模型。 */
    imageOffload: {
      enabled: asBool(raw.imageOffload?.enabled, true),
      maxImages: asCount(raw.imageOffload?.maxImages, 4),
      maxBytes: asCount(raw.imageOffload?.maxBytes, 512 * 1024),
      /* 2026-12-13（猫猫：每次会话清除上下文图片）：proactive=true 时在每个请求构造前
       * 剥到 maxImages。背景：GLM 视觉路径挂死（裸调实测 text 571ms / 带图 45s 超时），
       * maxImages=0 给 text-only 路线保命——请求永远不带图。剥图是 image/offload 永久
       * 标注（占位符带只读路径，图还在盘上、工具可读），默认关（不改既有行为）。 */
      proactive: asBool(raw.imageOffload?.proactive, false)
    },
    /* 2026-12-05 并入：输出截断自动续写。turn/end reason 为 max-tokens（回答被输出
     * token 上限截断）时自动往该会话递一条「继续」，替用户省掉手动发送；带连写
     * 上限防循环，正常完成清零。 */
    /* 2026-12-09：内容筛（422）自动救援总开关。它会替用户在会话里替你发一条
     * 「继续」把回合接上——有人不喜欢插件代发消息，给一个总闸。 */
    contentRescue: {
      enabled: asBool(raw.contentRescue?.enabled, true)
    },
    autoContinue: {
      enabled: asBool(raw.autoContinue?.enabled, true),
      maxContinues: asCount(raw.autoContinue?.maxContinues, 3),
      promptText: (() => { const s = String(raw.autoContinue?.promptText ?? '').trim(); return s || '继续'; })()
    },
    /* 0.7.0：延迟探测。enabled 只关「自动轮测」，手动按钮随时可用；timeoutMs 是单目标
     * 探测硬顶（call 模式同时是AbortSignal 的超时）；mode 见 LATENCY_MODES；intervalMinutes
     * 是自动轮测间隔（0 = 只手动测）。 */
    latency: {
      enabled: asBool(raw.latency?.enabled, false),
      timeoutMs: (() => {
        const n = Number(raw.latency?.timeoutMs);
        return Number.isFinite(n) && n >= 1000 && n <= 60000 ? Math.floor(n) : 8000;
      })(),
      mode: LATENCY_MODES.has(raw.latency?.mode) ? raw.latency.mode : "call",
      intervalMinutes: asCount(raw.latency?.intervalMinutes, 0)
    },
    /* 0.8.0：延迟巡检自动切换。只在「会话当前路线探测不通」时动手，切到实测最快且
     * 健康的备选；健康路线永不碰（延迟高低不构成切换理由——那是用户手勾链顺序的
     * 职权），同会话有冷却防乒乓，一轮有总量上限防雪崩。巡检节奏跟 latency.intervalMinutes。 */
    autoShift: {
      enabled: asBool(raw.autoShift?.enabled, false),
      cooldownMinutes: asCount(raw.autoShift?.cooldownMinutes, 30),
      maxPerRound: asCount(raw.autoShift?.maxPerRound, 3)
    },
    /* 0.10.0：请求节流。按「每分钟调用次数」的免费层限流（如 NVIDIA 40 RPM），
     * 在 llm/stream 入口做滑动窗口节流：每 provider 最近 windowMs 内调用数达到
     * rpm 就排队等窗口滑出再发——探测永远测不出这个维度，只能从源头压住。 */
    throttle: {
      enabled: asBool(raw.throttle?.enabled, false),
      /* NVIDIA 控制台明示「Your API Rate Limit: Up to 40 rpm」是**账户级**——
       * 同一账户的多把 key 共享这个窗口。scope="global" 让所有 provider 共享
       * 一个窗口（适合「多个 provider 其实是同一账户」）；scope="provider"
       * （默认）各自 40（适合每个 provider 是独立账户）。 */
      scope: raw.throttle?.scope === "global" ? "global" : "provider",
      rpm: (() => {
        const n = Number(raw.throttle?.rpm);
        return Number.isFinite(n) && n >= 1 && n <= 1000 ? Math.floor(n) : 40;
      })(),
      windowMs: asCount(raw.throttle?.windowMs, 60_000),
      maxWaitMs: asCount(raw.throttle?.maxWaitMs, 15_000)
    },
    chain,
    /* 0.12.0：额度作用域分组——组内 provider 共享限流窗口/冷却/阶梯（同账户多 key
     * 或同一网关的多个路由）。默认空 = 每个 provider 自己是独立组（对应「每 key
     * 独立账户」）。写法：providerGroups: [["nvidia","nvida"],["nvidia3"]]
     * 0.13.2：同时接受 configToJson 的往返形状 [{provider, group}]——此前只认数组套
     * 数组，设置页/覆盖层里存的是对象形状，重读时整组静默丢失。 */
    providerGroups: (() => {
      const groupOf = new Map();
      asArray(raw.providerGroups).forEach((entry, i) => {
        if (Array.isArray(entry)) {
          for (const p of entry) if (typeof p === "string" && p) groupOf.set(p, `g${i}`);
        } else if (entry && typeof entry === "object") {
          const p = typeof entry.provider === "string" ? entry.provider : "";
          const g = typeof entry.group === "string" && entry.group ? entry.group : "";
          if (p && g) groupOf.set(p, g);
        }
      });
      return groupOf;
    })(),
    excludeProviders: new Set(asArray(raw.excludeProviders).filter((p) => typeof p === "string" && p)),
    ignoreCodes: new Set(
      /* 默认保护（主动中止/上下文超限/请求本身坏）**永远在**：以前这里是「全量替换」，
       * 用户加一条码就把 ABORTED 一起丢了，于是「你按了停止」也会被当成失败去切模型
       * （2026-12-09 审查抓的）。现在只增不减：默认 ∪ 自定义。 */
      [...DEFAULT_IGNORE_CODES, ...asArray(raw.ignoreCodes).filter((c) => typeof c === "string").map((c) => c.toUpperCase())]
    )
  };
}

/** JSON 安全的配置视图（Set → 数组），给设置页看。 */
export function configToJson(cfg) {
  return {
    enabled: cfg.enabled,
    autoChain: cfg.autoChain,
    maxSwitches: cfg.maxSwitches,
    cooldownMinutes: cfg.cooldownMinutes,
    breakerMinutes: cfg.breakerMinutes,
    routeSwitchTimeoutMs: cfg.routeSwitchTimeoutMs,
    routeSwitchUncertainGraceMs: cfg.routeSwitchUncertainGraceMs,
    healthSnapshotIntervalMs: cfg.healthSnapshotIntervalMs,
    contentFallback: cfg.contentFallback ? { ...cfg.contentFallback } : null,
    imageOffload: { ...cfg.imageOffload },
    contentRescue: { ...cfg.contentRescue },
    autoContinue: { ...cfg.autoContinue },
    latency: { ...cfg.latency },
    autoShift: { ...cfg.autoShift },
    throttle: { ...cfg.throttle },
    providerGroups: [...cfg.providerGroups].map(([provider, group]) => ({ provider, group })),
    chain: cfg.chain.map((c) => ({ ...c })),
    excludeProviders: [...cfg.excludeProviders],
    ignoreCodes: [...cfg.ignoreCodes]
  };
}

/** 深冻结（宿主契约：派生消息必须不可变）。本模块不引 @deepseek-ai/dsh-util-values
 *  （插件要能独立加载），自己实现一份；有循环引用就退化成浅冻结。 */
function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    try {
      deepFreeze(value[key], seen);
    } catch {
      /* ignore */
    }
  }
  return Object.freeze(value);
}

/* 读 JSON 配置。
 * 2026-12-09 修（子代理审查抓的）：① `readFileSync(...,'utf8')` 会保留 BOM，而
 * `JSON.parse('\uFEFF{...}')` 直接抛——PowerShell 5.1 的 `Set-Content -Encoding UTF8`
 * 就写 BOM，正好复现过「继续」被写成 GBK 的那类事故；② 原实现在任何解析失败时
 * 把用户文件 rename 成 .bak，等于让整份覆盖层静默消失（下次保存再按空值重写，
 * 原值就只剩一个手工恢复的备份）。现在：剥 BOM 先试；真损坏才**复制**一份备份
 * （不搬走原件），并把错误留给调用方显示。 */
/** 同一次损坏只备份一次（按文件记；读成功即重置）。 */
const backedUp = new Set();

function readJsonSafe(file, dflt) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return dflt; // 还没写过：正常首跑
    throw err;
  }
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (clean === "") return dflt;
  try {
    const parsed = JSON.parse(clean);
    backedUp.delete(file); // 读成功一次就重置：以后真损坏了还能再留一份新的现场
    return parsed;
  } catch (err) {
    /* 同一次损坏只留一份备份（getCfg 一回合可能读多次，别刷出一堆 .bak） */
    if (!backedUp.has(file)) {
      backedUp.add(file);
      try {
        copyFileSync(file, `${file}.bad-${Date.now()}.bak`);
      } catch {
        /* 备份不了也别拦着主流程 */
      }
    }
    const wrapped = new Error(`${file} 不是合法 JSON（已复制一份 .bak）：${err?.message ?? err}`);
    wrapped.code = "CONFIG_PARSE_FAILED";
    throw wrapped;
  }
}
/** 原子写：唯一临时名 + fsync + rename 失败退避重试（Windows 上 OneDrive/AV 会短暂占用目标）。
 *  2026-12-09 审查改 async：退避原来是「同步忙等」（while 空转把整个宿主事件循环钉住
 *  最多几百毫秒，拖住所有会话的流式输出与心跳）；两个调用点都在 /config 的 async
 *  handler 里，改成 await 真睡眠——重试次数、兜底直写、抛错路径全部保留。 */
async function atomicWriteJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const body = JSON.stringify(obj, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, "w");
    writeFileSync(fd, body, "utf8");
    try {
      fsyncSync(fd);
    } catch {
      /* 某些文件系统不支持 fsync，忽略 */
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 4) {
        /* 最后兜底：直接覆盖写（弱原子，但好过让用户保存失败） */
        try {
          writeFileSync(file, body, "utf8");
          try { unlinkSync(tmp); } catch { /* ignore */ }
          return;
        } catch {
          try { unlinkSync(tmp); } catch { /* ignore */ }
          throw err;
        }
      }
      const wait = 30 * (attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}
function resolveDshHome() {
  const raw = String(process.env.DSH_HOME ?? "").trim();
  return raw ? raw : join(homedir(), ".dsh");
}

/** 覆盖层允许出现的键（dataDir 只能写在补丁/环境里，不许从设置页改）。 */
const OVERRIDE_KEYS = new Set([
  "enabled", "autoChain", "maxSwitches", "cooldownMinutes", "breakerMinutes", "contentFallback", "imageOffload", "contentRescue", "autoContinue", "latency", "autoShift", "throttle", "providerGroups", "chain", "excludeProviders", "ignoreCodes"
]);

function toStrList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(/[、,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
  return null;
}
function toChain(v) {
  const out = [];
  const seen = new Set();
  const push = (provider, model) => {
    const key = `${provider}\u0000${model}`;
    if (seen.has(key)) return; // 去重：手抄重复条目别进候选链（/status 与勾选框会乱）
    seen.add(key);
    out.push({ provider, model });
  };
  for (const e of asArray(v)) {
    if (e && typeof e === "object") {
      if (typeof e.provider === "string" && e.provider && typeof e.model === "string" && e.model)
        push(e.provider, e.model);
    } else if (typeof e === "string") {
      const i = e.indexOf("/");
      if (i > 0 && i < e.length - 1) push(e.slice(0, i), e.slice(i + 1));
    }
  }
  return out;
}

/**
 * 把设置页交来的补丁并进覆盖层。ok=false 时一个都不写（可预测）。
 * 值为 null = 删掉这个键，回落补丁默认。
 */
export function applyConfigPatch(overrides, patch) {
  const out = { ...overrides };
  const accepted = [];
  const rejected = [];
  const bump = (key, why) => rejected.push({ key, why });
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!OVERRIDE_KEYS.has(key)) {
      bump(key, "不认识这个键");
      continue;
    }
    if (value === null) {
      if (key === "contentFallback") out[key] = null; /* 显式 null = 关闭内容兜底 */
      else delete out[key];
      accepted.push(key);
      continue;
    }
    if (key === "enabled" || key === "autoChain") {
      if (typeof value !== "boolean") {
        bump(key, "要 true / false");
        continue;
      }
      out[key] = value;
    } else if (key === "maxSwitches" || key === "cooldownMinutes" || key === "breakerMinutes") {
      const n = Number(value);
      const cap = key === "maxSwitches" ? 50 : key === "breakerMinutes" ? 720 : 1440;
      if (!Number.isFinite(n) || n < 0 || n > cap || Math.floor(n) !== n) {
        bump(key, `要 0–${cap} 的整数`);
        continue;
      }
      out[key] = n;
    } else if (key === "excludeProviders") {
      const list = toStrList(value);
      if (!list) {
        bump(key, "要字符串列表");
        continue;
      }
      out[key] = list;
    } else if (key === "ignoreCodes") {
      const list = toStrList(value);
      if (list !== null && list.length === 0) {
        /* 清空 = 回落默认保护（与设置页文案一致）：空列表会连「用户主动中止」
         * 都不忽略，太危险——这里删键回落补丁默认，而不是存全不忽略。 */
        delete out[key];
        accepted.push(key);
        continue;
      }
      if (!list) {
        bump(key, "要字符串列表");
        continue;
      }
      out[key] = list.map((c) => c.toUpperCase());
    } else if (key === "contentFallback") {
      const route = asRoute(value);
      if (!route) {
        bump(key, "要 {provider, model} 或 null");
        continue;
      }
      out[key] = route;
    } else if (key === "imageOffload") {
      const v = value && typeof value === "object" && !Array.isArray(value) ? value : null;
      if (!v) {
        bump(key, "要 {enabled, maxImages}");
        continue;
      }
      const enabled = v.enabled === void 0 ? true : v.enabled;
      if (typeof enabled !== "boolean") {
        bump(key, "imageOffload.enabled 要 true / false");
        continue;
      }
      const maxImages = v.maxImages === void 0 ? 4 : Number(v.maxImages);
      if (!Number.isFinite(maxImages) || maxImages < 0 || maxImages > 50 || Math.floor(maxImages) !== maxImages) {
        bump(key, "imageOffload.maxImages 要 0–50 的整数");
        continue;
      }
      const maxBytes = v.maxBytes === void 0 ? 512 * 1024 : Number(v.maxBytes);
      if (!Number.isFinite(maxBytes) || maxBytes < 0 || maxBytes > 64 * 1024 * 1024 || Math.floor(maxBytes) !== maxBytes) {
        bump(key, "imageOffload.maxBytes 要 0–67108864 的整数（字节）");
        continue;
      }
      const proactive = v.proactive === void 0 ? false : v.proactive;
      if (typeof proactive !== "boolean") {
        bump(key, "imageOffload.proactive 要 true / false");
        continue;
      }
      out[key] = { enabled, maxImages, maxBytes, proactive };
    } else if (key === "contentRescue") {
      const v = value && typeof value === "object" && !Array.isArray(value) ? value : null;
      if (!v || (v.enabled !== void 0 && typeof v.enabled !== "boolean")) {
        bump(key, "contentRescue.enabled 要 true / false");
        continue;
      }
      out[key] = { enabled: v.enabled === void 0 ? true : v.enabled };
    } else if (key === "autoContinue") {
      const v = value && typeof value === "object" && !Array.isArray(value) ? value : null;
      if (!v) {
        bump(key, "要 {enabled, maxContinues, promptText}");
        continue;
      }
      const enabled = v.enabled === void 0 ? true : v.enabled;
      if (typeof enabled !== "boolean") {
        bump(key, "autoContinue.enabled 要 true / false");
        continue;
      }
      const maxContinues = v.maxContinues === void 0 ? 3 : Number(v.maxContinues);
      if (!Number.isFinite(maxContinues) || maxContinues < 0 || maxContinues > 20 || Math.floor(maxContinues) !== maxContinues) {
        bump(key, "autoContinue.maxContinues 要 0–20 的整数");
        continue;
      }
      const promptText = String(v.promptText === void 0 ? '继续' : v.promptText ?? '').trim() || '继续';
      out[key] = { enabled, maxContinues, promptText };
    } else if (key === "latency") {
      const v = value && typeof value === "object" && !Array.isArray(value) ? value : null;
      if (!v) {
        bump(key, "要 {enabled, timeoutMs, mode, intervalMinutes}");
        continue;
      }
      const enabled = v.enabled === void 0 ? false : v.enabled;
      if (typeof enabled !== "boolean") {
        bump(key, "latency.enabled 要 true / false");
        continue;
      }
      const timeoutMs = v.timeoutMs === void 0 ? 8000 : Number(v.timeoutMs);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000 || Math.floor(timeoutMs) !== timeoutMs) {
        bump(key, "latency.timeoutMs 要 1000–60000 的整数（毫秒）");
        continue;
      }
      const mode = v.mode === void 0 ? "call" : v.mode;
      if (!LATENCY_MODES.has(mode)) {
        bump(key, "latency.mode 要 call 或 catalog");
        continue;
      }
      const intervalMinutes = v.intervalMinutes === void 0 ? 0 : Number(v.intervalMinutes);
      if (!Number.isFinite(intervalMinutes) || intervalMinutes < 0 || intervalMinutes > 1440 || Math.floor(intervalMinutes) !== intervalMinutes) {
        bump(key, "latency.intervalMinutes 要 0–1440 的整数（分钟）");
        continue;
      }
      out[key] = { enabled, timeoutMs, mode, intervalMinutes };
    } else if (key === "autoShift") {
      const v = value && typeof value === "object" && !Array.isArray(value) ? value : null;
      if (!v) {
        bump(key, "要 {enabled, cooldownMinutes, maxPerRound}");
        continue;
      }
      const enabled = v.enabled === void 0 ? false : v.enabled;
      if (typeof enabled !== "boolean") {
        bump(key, "autoShift.enabled 要 true / false");
        continue;
      }
      const cooldownMinutes = v.cooldownMinutes === void 0 ? 30 : Number(v.cooldownMinutes);
      if (!Number.isFinite(cooldownMinutes) || cooldownMinutes < 0 || cooldownMinutes > 1440 || Math.floor(cooldownMinutes) !== cooldownMinutes) {
        bump(key, "autoShift.cooldownMinutes 要 0–1440 的整数（分钟）");
        continue;
      }
      const maxPerRound = v.maxPerRound === void 0 ? 3 : Number(v.maxPerRound);
      if (!Number.isFinite(maxPerRound) || maxPerRound < 0 || maxPerRound > 50 || Math.floor(maxPerRound) !== maxPerRound) {
        bump(key, "autoShift.maxPerRound 要 0–50 的整数");
        continue;
      }
      out[key] = { enabled, cooldownMinutes, maxPerRound };
    } else if (key === "throttle") {
      const v = value && typeof value === "object" && !Array.isArray(value) ? value : null;
      if (!v) {
        bump(key, "要 {enabled, rpm, windowMs, maxWaitMs}");
        continue;
      }
      const enabled = v.enabled === void 0 ? false : v.enabled;
      if (typeof enabled !== "boolean") {
        bump(key, "throttle.enabled 要 true / false");
        continue;
      }
      const scope = v.scope === void 0 ? "provider" : v.scope;
      if (scope !== "provider" && scope !== "global") {
        bump(key, "throttle.scope 要 provider 或 global");
        continue;
      }
      const rpm = v.rpm === void 0 ? 40 : Number(v.rpm);
      if (!Number.isFinite(rpm) || rpm < 1 || rpm > 1000 || Math.floor(rpm) !== rpm) {
        bump(key, "throttle.rpm 要 1–1000 的整数");
        continue;
      }
      const windowMs = v.windowMs === void 0 ? 60_000 : Number(v.windowMs);
      if (!Number.isFinite(windowMs) || windowMs < 1000 || windowMs > 600_000 || Math.floor(windowMs) !== windowMs) {
        bump(key, "throttle.windowMs 要 1000–600000 的整数（毫秒）");
        continue;
      }
      const maxWaitMs = v.maxWaitMs === void 0 ? 15_000 : Number(v.maxWaitMs);
      if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 120_000 || Math.floor(maxWaitMs) !== maxWaitMs) {
        bump(key, "throttle.maxWaitMs 要 0–120000 的整数（毫秒）");
        continue;
      }
      out[key] = { enabled, scope, rpm, windowMs, maxWaitMs };
    } else if (key === "providerGroups") {
      if (!Array.isArray(value)) {
        bump(key, "要 [ [\"a\",\"b\"], [\"c\"] ] 或 [ {provider, group} ] 这种分组列表");
        continue;
      }
      /* 0.13.2：同时接受两种形状——补丁写法 [ ["a","b"] ] 与设置页/覆盖层往返的
       * [ {provider:"a", group:"g0"} ]，存出去的配置重读回来不再整组丢失。 */
      const groups = [];
      let malformed = false;
      for (const entry of value) {
        if (Array.isArray(entry)) {
          const ps = entry.filter((p) => typeof p === "string" && p);
          if (ps.length !== entry.length) {
            malformed = true;
            break;
          }
          if (ps.length > 0) groups.push(ps);
        } else if (entry && typeof entry === "object") {
          if (typeof entry.provider !== "string" || !entry.provider || typeof entry.group !== "string" || !entry.group) {
            malformed = true;
            break;
          }
          groups.push({ provider: entry.provider, group: entry.group });
        } else {
          malformed = true;
          break;
        }
      }
      if (malformed) {
        bump(key, "每一项都必须是 provider 名数组或 {provider, group}");
        continue;
      }
      out[key] = groups;
    } else if (key === "chain") {
      if (!Array.isArray(value)) {
        bump(key, "要列表");
        continue;
      }
      out[key] = toChain(value);
    }
    accepted.push(key);
  }
  return { ok: rejected.length === 0, accepted, rejected, overrides: out };
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} rawConfig
 */
export function apply(ctx, rawConfig = {}) {
  const dshHome = resolveDshHome();
  const dataDir = String(rawConfig.dataDir || "").trim() || join(dshHome, ".dsh-model-failover");
  const configFile = join(dataDir, "config.json");

  /* 官方 compaction-image-offload 的同款投影（2026-11-29 收编）：那个插件在本 profile
   * 是 absent（include:image-offload status=absent）——没人注册投影，我们写进会话的
   * image/offload 事件就没有消费者，offloaded 标记永远到不了请求构造，剥图空转
   * （真机实证：01:36/01:52/02:23 三次 422 各写了一条 offload，图却一张没少）。
   * 搬同款投影进来，failover 自洽：事件一写，后续请求里这些图就变占位文本。 */
  /* 官方同款 helper：把消息里指定序号的 image 块标记 offloaded（纯函数，返回新消息）。
   * 2026-12-05 修：搬投影时漏了这个 helper——宿主一投影就 ReferenceError（子代理审查抓的）。 */
  function offloadMessageImages(message, indexes) {
    let imageIndex = 0;
    let selected = 0;
    const visit = (blocks) => {
      let next;
      for (const [index, block] of blocks.entries()) {
        let projected = block;
        if (block.type === "image") {
          if (imageIndex === indexes[selected]) {
            if (block.offloaded === true) throw new Error(`image/offload: image index ${imageIndex} is already offloaded`);
            projected = { ...block, offloaded: true };
            selected += 1;
          }
          imageIndex += 1;
        }
        if (projected !== block) next ??= blocks.slice(0, index);
        next?.push(projected);
      }
      return next ?? blocks;
    };
    const content = visit(message.content);
    if (selected !== indexes.length) throw new Error(`image/offload: image index ${indexes[selected]} does not exist`);
    return { ...message, content };
  }

  const imageOffloadProjection = {
    type: "image/offload",
    project(event, context) {
      const data = event.data;
      if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("image/offload: data must be an object");
      /* 2026-12-09：照官方 compact-image-offload 的四道校验补齐（子代理审查指出搬过来时丢了）：
       * 只许多一个 targets 键、每个 target 只许 seq+imageIndexes、seq 必须是当前 surface 节点、
       * 索引严格递增。脏 target 在 append 时就失败，比事后 try/catch 更早、更可归因。 */
      if (Object.keys(data).length !== 1) throw new Error("image/offload: data must contain only targets");
      const targets = data.targets;
      if (!Array.isArray(targets) || targets.length === 0) throw new Error("image/offload: data must contain a nonempty targets array");
      const nodes = new Set(context.nodes);
      const messages = new Map();
      for (const target of targets) {
        if (typeof target !== "object" || target === null || Array.isArray(target)) throw new Error("image/offload: each target must be an object");
        if (Object.keys(target).length !== 2) throw new Error("image/offload: each target must contain only seq and imageIndexes");
        const seq = target.seq;
        const indexes = target.imageIndexes;
        if (!Number.isSafeInteger(seq) || seq < 0 || !Array.isArray(indexes) || indexes.length === 0) throw new Error("image/offload: each target must contain a seq and nonempty imageIndexes");
        if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`);
        for (let i = 1; i < indexes.length; i += 1) {
          if (!Number.isSafeInteger(indexes[i]) || indexes[i] <= indexes[i - 1]) throw new Error("image/offload: imageIndexes must be strictly increasing integers");
        }
        if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`);
        const source = context.events[seq - context.baseSeq];
        if (source?.type !== "user/message" && source?.type !== "tool/result") throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`);
        const message = context.messages.get(seq) ?? (source.type === "user/message" ? source.data : source.data.message);
        const next = offloadMessageImages(message, indexes);
        /* derived message 必须不可变（宿主契约：deriveEventMessage 原样返回它） */
        messages.set(seq, deepFreeze(next));
      }
      return messages;
    }
  };
  ctx.effect(() => {
    try {
      const sessions = ctx.get?.("sessions") ?? null;
      if (!sessions || typeof sessions.registerMessageProjection !== "function") {
        ctx.logger?.warn?.("[model-failover] 宿主没有 sessions.registerMessageProjection，剥图投影没挂上（剥图救援不生效）");
        return undefined;
      }
      return sessions.registerMessageProjection(imageOffloadProjection);
    } catch (err) {
      /* 重复注册（官方 image-offload 已挂同款）等情况：吞掉——两个等价投影谁被用都对 */
      try { ctx.logger?.warn?.("[model-failover] 剥图投影注册失败（无害）：", err?.message ?? err); } catch { /* ignore */ }
      return undefined;
    }
  }, "dsh-model-failover: image/offload projection");

  const startedAt = Date.now();
  let cachedCfg = null;
  let cachedAt = 0;
  /** 与 cachedCfg 同一拍读出来的覆盖层快照（/status 不再二次读盘） */
  let cachedOverrides = {};

  const logLines = [];
  const pushLog = (level, parts) => {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    logLines.push(`[${hh}:${mm}:${ss}] ${level} ${parts.join(" ")}`);
    if (logLines.length > 80) logLines.splice(0, logLines.length - 80);
  };
  const log = (...parts) => {
    pushLog("info", parts);
    try { ctx.logger?.info?.("[model-failover]", ...parts); } catch {}
  };
  const warn = (...parts) => {
    pushLog("warn", parts);
    try { ctx.logger?.warn?.("[model-failover]", ...parts); } catch {}
  };

  /** agentId -> { turn, baseRoute, currentRoute, override, tried, switches } */
  const agents = new Map();
  /** provider -> { at, ok, ids } 模型目录缓存 */
  /** 最近切换记录（新的在前，最多 30 条） */
  const recent = [];
  let switchesTotal = 0;
  /** 0.15.0：路由健康状态（熔断/限流/账户封锁/被动样本/本机退避）统一搬至
   *  route-health-store.js——index 只通过 health.* 访问，不再直摸 Map。 */
  const health = createRouteHealthStore({
    log: (msg) => log(msg),
    warn: (msg) => warn(msg)
  });

  /* ---------------- 0.16.0 熔断快照持久化（带版本、损坏降级、写盘节流） ----------------
   * 宿主重启不该把阶梯熔断清零——否则立刻重新撞上游的阶梯惩罚。快照只存未过期的
   * 熔断/限流/账户封锁与本机退避；TTFT、日志与短期 UI 状态继续只留内存（重启后样本
   * 从零积累是安全方向，救援计数也从零开始——宁可少救，不可撞墙）。写盘按
   * snapshotVersion 比对节流（心跳 10s + 卸载收尾），绝不在流 chunk 上同步写。 */
  const healthSnapshotFile = join(dataDir, "health-snapshot.json");
  {
    let restored = null;
    try {
      restored = health.restoreSnapshot(readJsonSafe(healthSnapshotFile, null));
    } catch (err) {
      warn(`熔断快照读取失败（${err?.message ?? err}），按无快照启动（原件已备份）`);
    }
    if (restored?.ok) {
      log(
        `熔断快照已恢复：熔断 ${restored.restored.breakers} 条、限流 ${restored.restored.rateLimited} 条、` +
          `账户封锁 ${restored.restored.accountBlocked} 条（已过滤过期条目，阶梯续爬）`
      );
    } else if (restored && !restored.ok && restored.why !== "bad-shape") {
      warn(`熔断快照未恢复（${restored.why}）——按无快照启动，阶梯重新累计`);
    }
  }

  let lastSavedSnapshotVersion = -1;
  /** 0.16.1：写入串行链——写入飞行中再次变更时**排队**补写（而不是被 inFlight 短路
   *  丢掉）。卸载补写靠它：先等飞行写入 settle，链尾那次自然读到最新版本。 */
  let snapshotPersistChain = Promise.resolve();
  function persistHealthSnapshot() {
    const run = snapshotPersistChain.then(async () => {
      const version = health.snapshotVersion();
      if (version === lastSavedSnapshotVersion) return;
      await atomicWriteJson(healthSnapshotFile, health.exportSnapshot());
      lastSavedSnapshotVersion = version;
    });
    /* 链不能断：写盘失败告警后吞掉，让后续补写照常排队（下一周期重试） */
    snapshotPersistChain = run.catch((err) => {
      warn(`熔断快照写盘失败（${err?.message ?? err}），下个周期重试`);
    });
    return run;
  }
  /* 快照写盘心跳建在 getCfg/覆盖层声明之后（见 dispose 区），这里只留读写函数。 */

  /** provider → 额度组键：配了 providerGroups 用组名，否则每个 provider 自成一組。
   *  （请求节流的窗口口径；组内成员枚举在 store 的 recordBreaker 里。） */
  function groupKeyOf(provider, cfg) {
    if (!cfg?.providerGroups || cfg.providerGroups.size === 0) return `p:${provider}`;
    return cfg.providerGroups.get(provider) ?? `p:${provider}`;
  }

  /* 覆盖层读取：解析失败不再让插件崩、也不静默丢用户设置——记下错误、沿用上一次
   * 成功的覆盖层，并把错误暴露到 /status（设置页红字），用户才知道「你的设置没生效」。 */
  let lastGoodOverrides = {};
  let overridesError = null;
  function loadOverrides() {
    try {
      const raw = readJsonSafe(configFile, {});
      const ok = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      lastGoodOverrides = ok;
      overridesError = null;
      return ok;
    } catch (err) {
      overridesError = String(err?.message ?? err);
      warn(`${overridesError}；本次按上一次成功的覆盖层继续（原件没动）`);
      return lastGoodOverrides;
    }
  }
  function getCfg(force = false) {
    const now = Date.now();
    if (!force && cachedCfg && now - cachedAt < CFG_REFRESH_MS) return cachedCfg;
    cachedAt = now;
    const overrides = loadOverrides();
    cachedOverrides = overrides;
    cachedCfg = resolveConfig({ ...rawConfig, ...overrides });
    return cachedCfg;
  }

  function stateFor(id, turn) {
    let st = agents.get(id);
    if (!st) {
      st = { turn, baseRoute: undefined, currentRoute: undefined, override: undefined, tried: new Set(), switches: 0, offloadRetried: false };
      agents.set(id, st);
      if (agents.size > AGENT_CAP) {
        const oldest = agents.keys().next().value;
        if (oldest !== undefined) agents.delete(oldest);
      }
    } else {
      /* 每次访问都移到队尾 = LRU：淘汰的应该是最久没动静的会话，
       * 不是最早创建的（2026-12-09 审查）。 */
      agents.delete(id);
      agents.set(id, st);
    }
    if (st.turn !== turn) {
      st.turn = turn;
      st.tried = new Set();
      st.switches = 0;
      st.offloadRetried = false; // 新回合重新获得一次「剥图后同模型自动重试」的额度
    }
    return st;
  }

  /* 0.15.0：候选选择（knownProviders/providerModels/eligibleRoute/pickCandidate）
   * 已搬至 candidate-selector.js——index 通过 selector.* 调用；latencyRows 由探测
   * 模块写入、selector 只读（声明提前到 health 旁以建立引用）。 */
  const latencyRows = new Map(); // `${provider}\u0000${model ?? ""}` -> { provider, model, mode, ok, ms, error, at }
  const selector = createCandidateSelector({
    store: health,
    llm: ctx.llm,
    latencyRows,
    log: (msg) => log(msg),
    warn: (msg) => warn(msg)
  });

  /* v0.3.1：这个监听只记账，绝不改写提案。新版 agent-loop 要求 waterfall 的
   * 结果与 step 准备时固定的 selection 完全一致，改写一格就拒收整个回合。
   * 这里记下 baseRoute 供 request-error 归因，其余原样放行。 */
  ctx.on("agent/request", async (payload, next) => {
    /* ★ 2026-12-13 主动剥图（猫猫：每次会话清除上下文图片）：proactive 时在每个请求
     * 构造前剥到 maxImages。GLM 视觉路径挂死（裸调实测 text 571ms / 带图 45s 超时），
     * maxImages=0 = 请求永远不带图（text-only 路线保命）；maxImages=N = 只留最新 N 张。
     * 剥图走 image/offload 永久标注（占位符带只读路径，图还在盘上、工具可读）。 */
    try {
      const cfg0 = getCfg()
      if (cfg0.imageOffload?.enabled && cfg0.imageOffload?.proactive) {
        const agent0 = payload?.agent
        const sid0 = agent0?.session?.id ?? agent0?.id
        const n = tryOffloadImagesForAgent(ctx, agent0, cfg0.imageOffload, sid0)
        if (n > 0) log(`主动剥图：剥掉最旧的 ${n} 张（maxImages=${cfg0.imageOffload.maxImages}）`)
      }
    } catch (e) {
      warn(`主动剥图失败（${e?.message ?? e}），按原请求放行`)
    }
    const resolved = await next();
    try {
      const st = stateFor(payload.agent?.id ?? "?", payload.turn ?? 0);
      const route = { provider: resolved.provider, model: resolved.model };
      if (st.baseRoute && routeKey(resolved) !== routeKey(st.baseRoute)) {
        /* 用户手动换了模型：放弃已选的备选，从新路由重新出发 */
        const o2 = st.override;
        const sid0 = payload.agent?.session?.id ?? payload.agent?.id;
        /* 0.14.1：路由变化 = 观察到新的**权威路由**（无论来源——手动选择、uncertain
         * 操作落地、宿主自己换），权威路由与「作废操作」分开处理：终态/无操作也要更新，
         * 补偿目标才追得上最后一次手动选择。 */
        if (!o2 || routeKey(o2) !== routeKey(route)) {
          recovery.observeManualRoute(sid0, route);
          recovery.cancel(sid0, o2 ? "manual-route-change" : "host-route-change", route);
          afterRouteSettle(sid0);
        }
        if (o2 && routeKey(o2) !== routeKey(route)) {
          log(`上游把路由换成 ${routeLabel(route)}，放弃已选备选 ${routeLabel(o2)}`);
          st.override = undefined;
          st.tried = new Set();
          st.switches = 0;
        }
        /* 0.14.0 注：插件切换落地（override === route）的正常重发不在这里——
         * 那种路由变化不该作废自己的状态机记录（0.14.0 曾误伤，0.14.1 修）。 */
      }
      st.baseRoute = route;
      st.currentRoute = route;
      return resolved;
    } catch (error) {
      warn(`agent/request 记账失败，按原配置放行：${error?.message ?? error}`);
      return resolved;
    }
  });

  /* 失败落地策略：
   * - 普通失败（429 / SERVER / AUTH…）：记熔断 → 挑备选 → selectModel 写会话持久选择
   *   → 本回合按原错误结束，用户重发即跑在新路由上（retry 交给 llm-retry 的节奏）。
   * - 内容筛 422：step 内只剥图 + 同模型重发一次；换源交给 turn 级救援（见下）。 */
  ctx.on("agent/request-error", async (payload, next) => {
    const downstream = await next();
    if (downstream) return downstream;
    try {
      const cfg = getCfg();
      if (!cfg.enabled) return downstream;
      const { agent, provider, failure } = payload;
      const sessionId = agent?.session?.id ?? agent?.id;
      const code = String(failure?.code ?? "");
      if (cfg.ignoreCodes.has(code)) return downstream;
      const st = stateFor(agent?.id ?? "?", payload.turn ?? 0);
      const failKind = classifyFailure(failure).kind;
      if (failKind === "local") {
        /* 本机出口故障（死代理/DNS/共享网络）：切到哪个 provider 都撞同一个墙。
         * 不记端点熔断（好端点不该被本机问题拉黑）、不切路由；全局退避指数加长，
         * 任一路由真实成功即复位。用户重发即试（代理恢复后自然通过）。 */
        const outage = health.extendLocalOutage();
        warn(
          `本机出口故障（${code || "TRANSPORT"}：${String(failure?.message ?? "").slice(0, 120)}）——` +
            `不记端点熔断、不切路由（切了也是撞同一个墙）；全局退避到 ` +
            `${new Date(outage.until).toLocaleTimeString()}（${Math.round(outage.wait / 1000)}s，连续第 ${outage.hits} 次）`
        );
        return downstream;
      }
      /* 0.13.2：退避期内**任何**失败都不动作——本机半死时 5xx/429 也多半是代理掐的，
       * 记了熔断就是拿本机问题烧好端点。等退避结束再评估。 */
      if (health.localOutageActive()) {
        warn(
          `本机出口退避期内收到 ${failKind} 失败（${code || "?"}）——不记熔断、不切换（退避到 ` +
            `${new Date(health.localOutageUntilMs()).toLocaleTimeString()}）`
        );
        return downstream;
      }
      /* 0.13.2：非审查类 422（如「reasoning effort is not supported for this model」）
       * 是请求配置问题，换谁都会再坏一次——按 INVALID_REQUEST 语义原样放行：
       * 不剥图、不换源、不代发、不记端点熔断。 */
      if (Number(failure?.status) === 422 && !isContentScreeningFailure(failure)) {
        log(
          `${routeLabel({ provider })} 返回普通 422（${code || "HTTP 422"}：${String(failure?.message ?? "").slice(0, 120)}）——` +
            `不是内容审查，按请求配置问题处理：不救援不切换`
        );
        return downstream;
      }
      const from =
        st.baseRoute && st.baseRoute.provider === provider
          ? st.baseRoute
          : { provider, model: st.baseRoute?.model };
      health.recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes, cfg);
      st.tried.add(routeKey(from));
      /* 2026-12-09 定案（真机全链路取证后改的架构）：
       * 内容筛（422）在 step 内**只做一件事**——剥旧图 + 同模型重发一次。
       * 换源/换模型在这一层不可能生效：loop 的 `continue`（dsh-agent-loop:1162）
       * 会重跑 prepareRequest，而 installModelSelection 取的是本 step 开头
       * system-prompt/assemble 时快照下来的 selection.assembled（dsh-agent:167-191）；
       * 此刻去改 selection.current 只影响下一个 step，重发仍在原路由上白烧一次请求
       * （这正是过去「切了还是 422」的机械原因）。换源统一交给 turn 级救援。 */
      const screening = isContentScreeningFailure(failure);
      /* ★ 2026-12-12 图片挂死救援：超时 + 会话里有图 → 先剥图、同路由重试一次。
       * 背景（真机取证）：nvidia 的 glm 带图请求会挂住——不报错、不返回，等宿主 5 分钟
       * idle 超时才有 failure（pi-ai 的 defaultStreamIdleTimeoutMs=300000）。原逻辑对
       * 超时直接换源，而链上其余 nvidia 账号同样挂在图上 → 逐个烧 5 分钟 → 回合拖成
       * 十几到几十分钟（实测 17:14 回合 729s 中止、17:36 回合 1667s 中止；裸调 API
       * 纯文本 1.7s、带图 120s 超时，与体量无关）。剥图是「请求里换占位」不是删账——
       * 与 422 救援同一条 image/offload 协议，账本一字不动。 */
      /* 上面已分类：local 不会走到这（提前 return），timeout 才试剥图救援 */
      if (!screening && failKind === "timeout" && !st.offloadRetried) {
        if (cfg.contentRescue?.enabled !== false && cfg.imageOffload?.enabled) {
          let removed = 0;
          try {
            removed = tryOffloadImagesForAgent(ctx, agent, cfg.imageOffload, sessionId);
          } catch (imageError) {
            warn(`超时救援剥图失败（${imageError?.message ?? imageError}），跳过自动重试`);
          }
          if (removed > 0) {
            st.offloadRetried = true;
            health.clearBreaker(from.provider, from.model); // 剥图能解的话端点本身没坏
            warn(
              `${routeLabel(from)} 请求超时（${code || "TIMEOUT"}）——先剥掉最旧的 ${removed} 张图` +
                `（请求里换占位，账本不动），同模型重试一遍；不换源`
            );
            return { kind: "retry" };
          }
        }
        // 没图可剥：落到下面的普通换源流程
      }
      /* 注意一处**故意的不对称**：子代理会话在这里照常换源（换路由不会造成错位——
       * 子代理的失败本来就该换条路把它跑完），但 turn 级的「代发继续」对子代理是
       * 关掉的（父代理已消费子代理的结果，续写会错位）。别顺手把两边改成一致。 */
      if (screening) {
        /* 总闸：contentRescue 关掉时，step 内也不许剥图——那会把不可撤销的
         * `image/offload` 永久写进账本投影（2026-12-09 复审的 P1）。 */
        if (cfg.contentRescue?.enabled !== false && cfg.imageOffload?.enabled && !st.offloadRetried) {
          let removed = 0;
          try {
            removed = tryOffloadImagesForAgent(ctx, agent, cfg.imageOffload, sessionId);
          } catch (imageError) {
            warn(`图片剥离失败（${imageError?.message ?? imageError}），跳过自动重试`);
          }
          if (removed > 0) {
            st.offloadRetried = true;
            health.clearBreaker(from.provider, from.model); // 剥图解决了，端点本身没坏，别让它白歇
            warn(
              `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}）——` +
                `按图片上限 ${cfg.imageOffload.maxImages} 张剥掉最旧的 ${removed} 张（账本不动，请求里换占位），` +
                `自动用原模型重试一遍`
            );
            return { kind: "retry" };
          }
        }
        log(
          `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}），step 内没得剥；` +
            `本回合按错误结束，换源与续跑交给 turn 级救援`
        );
        return downstream;
      }
      if (st.switches >= cfg.maxSwitches) {
        log(`${routeLabel(from)} 失败（${code}），本回合已切换 ${st.switches} 次（上限 ${cfg.maxSwitches}），不再切换`);
        return downstream;
      }
      /* 0.17.0：救火**不等**探测——按已知健康数据/链顺序先切，探测放后台补数据
       * （failover 触发的补测照旧不触发巡检，防双切；同目标探测由 latencyRunning 闸住）。
       * 此前这里同步 await 整轮探测：链上多个候选时把救火拖慢 1-3 秒，而探测数据
       * 只是排序加分项，不值得阻塞切换。 */
      const now = Date.now();
      const configuredLatencyTargets = [...cfg.chain, ...(cfg.contentFallback ? [cfg.contentFallback] : [])];
      const needsLatencyRefresh = configuredLatencyTargets.some((entry) => {
        const row = latencyRows.get(`${entry.provider}\u0000${entry.model ?? ""}`);
        return !row || !row.at || now - Date.parse(row.at) > 30 * 60_000;
      });
      if (needsLatencyRefresh && !latencyRunning && configuredLatencyTargets.length) {
        runLatencyProbe("failover", { evaluateAutoShift: false }).catch((probeError) =>
          warn(`后台延迟探测失败（不影响本次切换）：${probeError?.message ?? probeError}`)
        );
      }
      /* 0.17.0：构造能力匹配的请求形状（可选，全空 = 门禁直通）。
       * hasImages：会话里有未剥离的 retained 图片（最硬的能力约束——NIM 422 实测）；
       * reasoningEffort / maxTokens：从落盘的请求头配置透传。上下文窗口没有可靠的
       * 会话 token 输入，第一版不检查（info 字段缺失本就跳过）。 */
      const capabilityNeed = (() => {
        try {
          const headerCfg = typeof agent?.session?.requestHeader === "function" ? agent.session.requestHeader()?.config : undefined;
          const hasImages = sessionHasLiveImages(ctx, agent, sessionId);
          const maxTokens = Number(headerCfg?.maxTokens) > 0 ? Number(headerCfg.maxTokens) : undefined;
          const reasoningEffort = typeof headerCfg?.reasoningEffort === "string" ? headerCfg.reasoningEffort : undefined;
          if (!hasImages && maxTokens === undefined && reasoningEffort === undefined) return null;
          return { hasImages, maxTokens, reasoningEffort };
        } catch {
          return null;
        }
      })();
      /* 0.14.3：宽容期内上次切换仍未决——现在发起新切换会与晚到写入双写竞态。
       * 状态机的拒绝必须拦住**实际动作**（0.14.2 复核：begin 拒绝曾被忽略，selectModel 照发），
       * 所以 begin 提到挑候选之前：被拒就连候选都不挑。 */
      const switchTimeoutMs = cfg.routeSwitchTimeoutMs ?? 2500;
      const recoveryOpId = recovery.nextOpId();
      const begun = recovery.begin(sessionId, payload.turn ?? 0, recoveryOpId);
      if (!begun.ok) {
        warn(
          `会话 ${String(sessionId).slice(0, 14)}… 上次切换仍未决（${begun.why}），本次失败（${code}）不再发起新切换——` +
            `等对账确认或稍后重发`
        );
        return downstream;
      }
      const cand = await selector.pickCandidate(st, from, cfg, { capability: capabilityNeed });
      const chosen = cand && routeKey(cand) === routeKey(from) ? undefined : cand;
      if (!chosen) {
        recovery.markSwitchFailed(sessionId, payload.turn ?? 0, recoveryOpId, "没有可用备选"); // 回收悬挂的 switching
        log(`${routeLabel(from)} 失败（${code}${failure?.status ? `，HTTP ${failure.status}` : ""}），没有可用备选（或挑中的就是它自己），不切换`);
        return downstream;
      }
      st.tried.add(routeKey(chosen));
      /* 2026-12-09：真机通道是 sessionController.selectModel()，宿主没有 agent.model.select
       * （旧写法一直空转——这是几十次 422 一次切换都没落下的根因）。
       * 0.14.0：切换动作走恢复状态机——begin(switching) → markSwitched/failed，
       * operationId 全程携带（不变量 1），只有真正写进宿主才算 switched（不变量 2）。 */
      const switchResult = await selectRoute(sessionId, agent, chosen, switchTimeoutMs, {
        sessionId,
        turn: payload.turn ?? 0,
        operationId: recoveryOpId
      });
      if (switchResult.ok) {
        const actual = switchResult.selected ?? chosen; // 宿主归一化后的真实路由
        recovery.markSwitched(sessionId, payload.turn ?? 0, recoveryOpId, actual);
        st.currentRoute = { provider: actual.provider, model: actual.model };
        st.override = { provider: actual.provider, model: actual.model, since: Date.now() };
        st.switches += 1;
        switchesTotal += 1;
        const whyLabel = chosen.why === "chain" ? "配置链" : "同模型换源";
        const { kind: failKind } = classifyFailure(failure);
        const passiveMs = (() => {
                    return health.medianTtftOf(actual.provider, actual.model);
        })();
        recent.unshift({
          at: new Date().toISOString(),
          from: routeLabel(from),
          to: routeLabel(actual),
          code,
          status: failure?.status ?? null,
          why: whyLabel,
          explain: [
            `失败分类：${failKind}（${code}${failure?.status ? ` / HTTP ${failure.status}` : ""}）`,
            `排除：已试 ${st.tried.size} 条、熔断/限流中的候选跳过`,
            `选中 ${routeLabel(actual)}（${whyLabel}${passiveMs !== null ? `，实测 TTFT 中位 ${passiveMs}ms` : ""}）`
          ]
        });
        if (recent.length > 30) recent.length = 30;
        /* 非内容筛的失败：本回合结束、重发即生效——llm-retry 对那些码自有退避
         * 节奏，不抢它。内容筛不走到这里（已在上面的分支交给 turn 级救援）。 */
        warn(
          `${routeLabel(from)} 失败（${code}${failure?.status ? `，HTTP ${failure.status}` : ""}），` +
            `已把会话切到 ${routeLabel(actual)}（${whyLabel}）；` +
            `当前回合按原错误结束，重发即跑在 ${routeLabel(actual)} 上`
        );
      } else if (/没确认切换|没在 \d+ms 内/.test(String(switchResult.why ?? ""))) {
        /* 0.14.1：超时是「未决」不是失败——宿主可能仍在写入（晚到会覆盖用户的手动
         * 选择）。标 uncertain：本回合不重试、不代发，也**不**建议用户「手动切换」
         * （那会在旧操作未决时制造双写竞态）。 */
        recovery.markUncertain(sessionId, payload.turn ?? 0, recoveryOpId, switchResult.why);
        warn(
          `${routeLabel(from)} 失败（${code}），切到 ${routeLabel(chosen)} 的操作未决（${switchResult.why}）——` +
            `宿主可能仍在写入；等对账确认或稍后重发，本回合不再动作`
        );
      } else {
        recovery.markSwitchFailed(sessionId, payload.turn ?? 0, recoveryOpId, switchResult.why);
        warn(
          `${routeLabel(from)} 失败（${code}），备选 ${routeLabel(chosen)} 没能写进会话（${switchResult.why}）；` +
            `请手动在模型选择里切换`
        );
      }
      afterRouteSettle(sessionId); // 0.14.2：被推迟的晚到对账，在操作 settle 后重新入队
      recovery.cap();
      return downstream;
    } catch (error) {
      warn(`决策失败，按默认处理：${error?.message ?? error}`);
      return downstream;
    }
  });

  /* 2026-12-09：内容筛（422 content safety screening）救援升到 turn 级。
   * 背景（真机全链路取证）：
   *  ① step 内换不了源：loop 的 retry 会重跑 prepareRequest，而 installModelSelection
   *     取的是本 step 开头快照的 selection.assembled（dsh-agent:167-191）——此刻改
   *     selection.current 只影响下一个 step，重发仍在老路由上白烧一次请求；
   *  ② 之前的 agent/error 兜底调 agent.model.select()——宿主根本没有这个属性
   *     （dsh-agent 只导出 installModelSelection，真正的切换走
   *     sessionController.selectModel → selectForNextRequest → append model/selection），
   *     所以那段代码一直是空转：真机上几十次 422 一次切换都没落下。
   * 现在改成：turn/end 落完（会话空闲、agent 可以接受新选择）之后，用宿主公开的
   * sessionController.selectModel() 切路由，再往会话里递一条「继续」把回合接上——
   * 用户看到的就不再是「本轮运行失败」，而是模型自己换了个源接着跑。
   */
  function failureOfError(error) {
    const e = error && typeof error === "object" ? error : {};
    const f = e.failure && typeof e.failure === "object" ? e.failure : e;
    return {
      code: String(f.code ?? ""),
      message: String(f.message ?? ""),
      status: f.status,
      providerRetryAfterMs: f.providerRetryAfterMs
    };
  }

  /* 会话级模型切换：真机通道是 sessionController.selectModel()（宿主公开 API：
   * 校验模型可用 → selectForNextRequest → append model/selection → 装进下一条请求的
   * prompt 装配）。老宿主/测试夹具没有它时退回 agent.model.select()（同一个持久选择语义）。
   *
   * 返回 `{ ok, selected }`：
   *  - ok=false 时 `why` 区分「宿主没这条通道」/「宿主拒收这个模型」——两者排障方向
   *    完全不同（前者要改插件，后者要改配置），日志不能混成一句；
   *  - selected 是宿主归一化后的真实路由（selectModel 内部会过 resolveCallConfig），
   *    记 tried / 展示都用它，别用我们请求时的原值（2026-12-09 子代理审查抓的）。 */
  /** 0.14.2：每会话串行的路由对账 worker。晚到写入/权威路由变化时入队：
   *  写入当前权威路由 → settle 后检查版本 → 版本变了（对账期间用户又换模型/
   *  新操作切换）就用最新权威路由再来一轮（最多 3 轮）→ 最终失败明说
   *  「应选 X，实际可能是 Y」。链式排队保证同会话不并发写。 */
  const reconcileChains = new Map(); // sessionId -> Promise

  function enqueueReconcile(sessionId, reason, staleRoute) {
    if (!sessionId) return;
    const prev = reconcileChains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(() => reconcileAuthority(sessionId, reason, staleRoute))
      .catch((err) => warn(`会话 ${String(sessionId).slice(0, 14)}… 路由对账异常：${err?.message ?? err}`));
    reconcileChains.set(sessionId, next);
    next.then(() => {
      if (reconcileChains.get(sessionId) === next) reconcileChains.delete(sessionId);
    });
  }

  async function reconcileAuthority(sessionId, reason, staleRoute) {
    if (disposed) return;
    let rec = recovery.stateOf(sessionId);
    if (!rec) return;
    /* 活跃未决操作期间不开写：等它 settle（markPendingReconcile 保证会再入队），
     * 否则对账写入会和正在飞的选择互相打架。 */
    if (rec.state === "switching" || rec.state === "uncertain") {
      recovery.markPendingReconcile(sessionId);
      log(`会话 ${String(sessionId).slice(0, 14)}… 路由对账推迟：恢复操作 ${rec.operationId} 仍在 ${rec.state}，settle 后再写权威路由`);
      return;
    }
    for (let round = 1; round <= 3; round += 1) {
      if (disposed) return;
      rec = recovery.stateOf(sessionId);
      const target = rec?.authorityRoute;
      if (!target) return; // 没有权威路由可写（等活跃操作 settle 产生一个）
      const versionAtStart = rec.authorityVersion ?? 0;
      const ok = await writeAuthorityRoute(sessionId, target);
      if (disposed) return;
      if (!ok) {
        warn(
          `会话 ${String(sessionId).slice(0, 14)}… 路由对账失败（第 ${round} 轮，${reason}）——` +
            `请手动确认模型选择：应选 ${routeLabel(target)}${staleRoute ? `，当前实际可能是 ${routeLabel(staleRoute)}` : ""}`
        );
        return;
      }
      const after = recovery.stateOf(sessionId);
      if ((after?.authorityVersion ?? 0) === versionAtStart) {
        log(`会话 ${String(sessionId).slice(0, 14)}… 路由对账完成：会话已恢复到 ${routeLabel(target)}（${reason}）`);
        return;
      }
      log(`会话 ${String(sessionId).slice(0, 14)}… 对账期间权威路由变化（v${versionAtStart} → v${after.authorityVersion}），用最新路由再对账一轮`);
    }
    warn(`会话 ${String(sessionId).slice(0, 14)}… 路由对账连续 3 轮追不上权威路由变化，停止自动对账——请手动确认模型选择`);
  }

  async function writeAuthorityRoute(sessionId, target) {
    const controller = safeGet("sessionController");
    if (!controller || typeof controller.selectModel !== "function") return false;
    let timer;
    try {
      await Promise.race([
        Promise.resolve(controller.selectModel({ sessionId, provider: target.provider, model: target.model })),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("对账写入超时")), 2500);
          if (typeof timer?.unref === "function") timer.unref();
        })
      ]).finally(() => clearTimeout(timer));
      return true;
    } catch {
      return false;
    }
  }

  /** 活跃操作 settle 后检查：若有被推迟的对账（晚到确认到达时操作还在飞），
   *  此刻用最新权威路由重新入队。 */
  function afterRouteSettle(sessionId) {
    if (!sessionId) return;
    const rec = recovery.stateOf(sessionId);
    if (rec?.pendingReconcile && rec.state !== "switching" && rec.state !== "uncertain" && rec.authorityRoute) {
      recovery.takePendingReconcile(sessionId);
      enqueueReconcile(sessionId, "未决操作落定后的对账", null);
    }
  }

  function selectRoute(sessionId, agent, selection, timeoutMs = 2500, opInfo = null) {
    const controller = safeGet("sessionController");
    if (controller && typeof controller.selectModel === "function" && sessionId) {
      /* 宿主 selectModel 内部会 listModels/resolveCallConfig，都没接 signal：
       * 一个挂死的端点能把调用方永久钉住（request-error 里 await 它时连「停止」都解不开，
       * 因为 agent-loop 的 throwIfAborted 在 waterfall 之后才跑）。这里加硬超时：
       * 超时按「没切成功」处理——它只影响下一回合的持久选择，不必在本 step 内完成。
       * 0.14.0：超时放弃后宿主那边**可能仍会完成写入**——work 继续挂着，结果交给
       * recovery.reconcileLate 只做审计（不变量 3：晚到确认不推进、不覆盖新选择）。 */
      const work = (async () => {
        const prevDefault = (() => {
          try {
            return safeGet("agentDefaultModel")?.currentSelection?.() ?? null;
          } catch {
            return null;
          }
        })();
        const result = await controller.selectModel({
          sessionId,
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort })
        });
        /* 宿主 selectModel 会顺手把「全局默认模型」也改掉（saveSelection）——
         * 一次 422 救援不该永久改掉用户新建会话的默认模型，切完改回去。 */
        if (prevDefault?.provider && prevDefault?.model) {
          try {
            const dflt = safeGet("agentDefaultModel");
            if (dflt && typeof dflt.saveSelection === "function") {
              Promise.resolve(dflt.saveSelection(prevDefault)).catch(() => {});
            }
          } catch {
            /* ignore */
          }
        }
        return result;
      })();
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        if (typeof timer?.unref === "function") timer.unref();
      });
      /* 晚到确认的对账通道：race 超时/放弃后 work 仍在跑——它的最终结果（无论成败）
       * 交给 reconcileLate：仍有效则按事实推进；与当前权威路由冲突则入队串行对账
       * （副作用层面的不变量 3：插件撤不回宿主已发生的 select，只能对账纠偏）。 */
      if (opInfo) {
        const ackLate = (outcome) => {
          const ack = recovery.reconcileLate(opInfo.sessionId, opInfo.turn, opInfo.operationId, outcome);
          if (ack.audited && outcome.ok) {
            const rec = recovery.stateOf(opInfo.sessionId);
            if (rec && (rec.state === "switching" || rec.state === "uncertain")) {
              recovery.markPendingReconcile(opInfo.sessionId); // 新操作仍在飞：settle 后再对账
            } else if (ack.authorityRoute) {
              enqueueReconcile(opInfo.sessionId, "晚到的旧切换写入", ack.staleRoute);
            }
          }
        };
        work.then(
          (r) => ackLate({ ok: true, result: { selected: r?.selected ?? r } }),
          (err) => ackLate({ ok: false, error: String(err?.message ?? err) })
        );
      }
      return Promise.race([work.then((r) => ({ ok: true, result: r }), (err) => ({ ok: false, why: `宿主拒收这次切换：${err?.message ?? err}` })), timeout.then(() => ({ ok: false, why: `宿主 ${timeoutMs}ms 内没确认切换（端点可能挂死）` }))])
        .then((outcome) => {
          clearTimeout(timer);
          if (!outcome.ok) return { ok: false, why: outcome.why };
          const sel = outcome.result?.selected;
          const selected =
            sel && typeof sel.provider === "string" && typeof sel.model === "string"
              ? { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }) }
              : { provider: selection.provider, model: selection.model };
          return { ok: true, selected };
        })
        .catch((err) => ({ ok: false, why: `切换失败：${err?.message ?? err}` }));
    }
    const select = agent?.model?.select;
    if (typeof select === "function") {
      try {
        select.call(agent.model, { provider: selection.provider, model: selection.model });
        return { ok: true, selected: { provider: selection.provider, model: selection.model } };
      } catch (err) {
        return { ok: false, why: `agent.model.select 抛错：${err?.message ?? err}` };
      }
    }
    return { ok: false, why: "宿主没有 sessionController.selectModel" };
  }

  // ---------------------------------------------------------------- 输出截断自动续写（2026-12-05 并入）
  /* 模型输出撞到 maxTokens 上限时，turn/end 的 reason.kind === "max-tokens"，
   * GUI 提示「发送“继续”可让模型接着输出」——每次都要人手动打两个字。这里替用户打：
   * 自动往该会话递一条续写消息（sessionController.prompt，与输入框同一条路），
   * 模型接着上次的输出继续，上下文无损。防循环：同一会话连续续写有上限
   * （autoContinue.maxContinues，默认 3），正常完成即清零，递送失败不占额度。 */
  const continuesBySession = new Map(); // sessionId -> { turn, count }
  /** 内容筛 turn 级救援链：sessionId -> { turn, count, tried:Set, offloaded, lastWhy, lastTo } */
  const screeningRescue = new Map();
  /** 0.14.0 恢复状态机：失败→切路由→续跑→成功/终止，per-session 串行（见 createRecoveryCoordinator） */
  const recovery = createRecoveryCoordinator({
    log: (msg) => log(msg),
    warn: (msg) => warn(msg),
    uncertainGraceMs: getCfg().routeSwitchUncertainGraceMs ?? 30_000
  });
  let promptSeq = 0;
  /** 待触发的救援定时器（插件卸载时清掉，别在宿主已经卸载后还去动会话） */
  const pendingRescueTimers = new Set();
  let disposed = false;

  /** 两张会话表都只增不减会长住内存：超过上限就丢最早的那条（下一轮自然重建）。
   *  Map.set 对已存在的键不移动位置 → 必须 delete 再 set 才是真 LRU，否则可能把
   *  正处在救援链上的会话淘汰掉（丢 count/tried，救援从头再来）。 */
  function capMap(map, max) {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /* 0.16.0：熔断快照写盘心跳（interval 建在 getCfg/覆盖层声明之后，避免 TDZ；
   * unref：宿主退出不被它拖住。节流的真正保护是 snapshotVersion 比对——interval
   * 间隔不是保护边界，测试可把它缩到毫秒级）。 */
  const healthSnapshotIntervalMs = Math.max(1, getCfg().healthSnapshotIntervalMs ?? 10_000);
  const snapshotTimer = setInterval(() => {
    if (disposed) return;
    persistHealthSnapshot().catch(() => {});
  }, healthSnapshotIntervalMs);
  if (typeof snapshotTimer?.unref === "function") snapshotTimer.unref();

  /* 插件卸载时把还没跑的救援定时器清掉：宿主已经卸了我们，就别再去动会话状态。 */
  ctx.effect(() => () => {
    disposed = true;
    for (const timer of pendingRescueTimers) clearTimeout(timer);
    pendingRescueTimers.clear();
    /* 0.16.1：定时器本体也要清——disposed 只让回调不干活，不 clear 的话热重载
     * 多次会累积一批每 10s 空转的 interval（闭包也不释放）。 */
    clearInterval(snapshotTimer);
    /* 0.16.1：卸载补写等飞行写入 settle 后再跑一次（串行链保证读到最新版本），
     * 把 Promise 交给 effect 销毁流程——能等待的宿主不会丢最后一批变更。 */
    return persistHealthSnapshot();
  }, "dsh-model-failover: rescue timers");

  /* 0.13.0：普通失败后的自动续跑。request-error 在 step 级已经切好路由（st.override），
   * turn/end 落完后替用户代发「继续」——不再需要手动重发。护栏：
   *  - 只对可恢复失败类型（rpm/tpm/account/concurrency/server/timeout）；
   *  - 没切过（无 override）不代发——没有备选，代发也是原地撞墙；
   *  - 新路由在 429 冷却里不代发；
   *  - 同一会话连续失败救援上限 min(maxContinues, 3)，防循环；
   *  - 子代理会话不代发（父代理已消费结果，续写错位）。 */
  const failoverContinues = new Map(); // sessionId -> { turn, count }

  function scheduleFailureContinue(session, turn, failure, cfg) {
    if (disposed) return;
    if (cfg.autoContinue?.enabled === false) return;
    if (session?.header?.origin === "subagent") return;
    /* 0.13.2：本机出口退避期内不代发——新回合只会撞同一个死代理，还占救援额度 */
    if (health.localOutageActive()) {
      log(`会话 ${String(session?.id ?? "?").slice(0, 14)}… 本机出口退避期内，不自动续跑`);
      return;
    }
    const { kind } = classifyFailure(failure);
    if (!["rpm", "tpm", "account", "concurrency", "server", "timeout"].includes(kind)) return;
    const sessionId = session?.id;
    if (!sessionId) return;
    const agentsSvc = safeGet("agents");
    const agent = agentsSvc && typeof agentsSvc.get === "function" ? agentsSvc.get(sessionId) : null;
    const st = stateFor(agent?.id ?? sessionId, turn);
    /* 0.14.0：续跑资格由恢复状态机裁决——只有本回合**真正完成路由切换**（switched）
     * 才允许进 continuing 代发「继续」（不变量 2）；switching 未决 / failed / cancelled
     * / 旧回合的操作一律不代发。 */
    const op = recovery.stateOf(sessionId);
    if (!op || op.turn !== turn || op.state !== "switched") {
      log(
        `会话 ${String(sessionId).slice(0, 14)}… ${kind} 失败，本回合没有已确认的路由切换` +
          `（${op ? `操作 ${op.operationId} 状态 ${op.state}、turn ${op.turn}` : "无恢复操作"}），不自动续跑`
      );
      return;
    }
    const switchedTo = op.switchedTo ?? st.override;
    if (switchedTo && health.routeRateCooling(switchedTo.provider, switchedTo.model)) {
      log(`会话 ${String(sessionId).slice(0, 14)}… 失败后已切到 ${routeLabel(switchedTo)}，但新路由在 429 冷却里，不自动续跑`);
      return;
    }
    const rec = failoverContinues.get(sessionId) ?? { turn: undefined, count: 0 };
    if (rec.turn === turn) return; // 同一回合重放防护
    const maxContinues = Math.min(cfg.autoContinue?.maxContinues ?? 3, 3);
    if (rec.count >= maxContinues) {
      failoverContinues.set(sessionId, rec);
      warn(`会话 ${String(sessionId).slice(0, 14)}… 连续失败救援已达 ${rec.count} 次（上限 ${maxContinues}），停止自动续跑`);
      return;
    }
    const cont = recovery.beginContinue(sessionId, turn, op.operationId);
    if (!cont.ok) {
      log(`会话 ${String(sessionId).slice(0, 14)}… 恢复状态机拒绝续跑（${cont.why}），不代发`);
      return;
    }
    rec.turn = turn;
    rec.count += 1;
    failoverContinues.set(sessionId, rec);
    capMap(failoverContinues, 200);
    /* turn/end 是在 loop 的 finally 里 append 的：等一拍再代发（与 422 救援同款）。 */
    const timer = setTimeout(() => {
      pendingRescueTimers.delete(timer);
      if (disposed) return;
      /* 代发前再验一次状态：排队这一拍里可能被手动换模型作废（不变量 3） */
      const nowOp = recovery.stateOf(sessionId);
      if (!nowOp || nowOp.operationId !== op.operationId || nowOp.state !== "continuing") {
        log(`会话 ${String(sessionId).slice(0, 14)}… 排队期间恢复操作已失效（${nowOp ? nowOp.state : "无"}），不代发`);
        rec.count = Math.max(0, rec.count - 1); // 没递出去不占额度
        return;
      }
      const text = cfg.autoContinue?.promptText ?? "继续";
      warn(
        `会话 ${String(sessionId).slice(0, 14)}… ${kind} 失败，已切到 ${routeLabel(switchedTo)}，自动代发「继续」接着跑（${rec.count}/${maxContinues}）`
      );
      queueContinue(sessionId, `failover-${turn}-${rec.count}`, text, () => {
        rec.count = Math.max(0, rec.count - 1);
        recovery.finish(sessionId, turn, "failed", "prompt-failed"); // 没递进去：恢复操作按失败收尾
      });
    }, 0);
    pendingRescueTimers.add(timer);
  }

  /** 往会话里递一条「继续」（与输入框同一条路）；返回是否递出。
   *
   * 签名以宿主为准（2026-12-09 复核 `dsh-api-session-controller:3217-3229`）：
   * service 这一层是 `prompt(request, signal)` —— 第一行 `signal.throwIfAborted()`，
   * 消息来源（source）由 facade 自己按 `requestId` + `clientTimeZone` 造，调用方
   * 不许传 source。所以这里必须传真 AbortSignal，不能拿它当 source。
   *
   * 正文只用配置里那句（默认「继续」），不带 `[内容筛救援 1/10]` 前缀：这条是
   * **永久写进账本的 user 消息**，前缀会一直污染上下文、还会让模型谈论故障转移。
   * 可追溯性交给日志/状态卡/requestId。
   */
  function queueContinue(sessionId, tag, requestText, onFail) {
    if (disposed) {
      /* 插件已经卸载：别再往会话里塞消息（宿主会当成本地在世的插件在处理） */
      if (onFail) onFail();
      return false;
    }
    const controller = safeGet("sessionController");
    if (!controller || typeof controller.prompt !== "function") {
      warn("sessionController 不可用，无法自动继续");
      if (onFail) onFail();
      return false;
    }
    promptSeq += 1;
    const requestId = `auto-continue-${sessionId}-${tag}-${promptSeq}`;
    const short = String(sessionId).slice(0, 14);
    let p;
    try {
      p = controller.prompt(
        { requestId, sessionId, mode: "queue", content: [{ type: "text", text: requestText }] },
        AbortSignal.timeout(20000)
      );
    } catch (err) {
      warn(`自动继续递送失败（会话 ${short}…）：${err?.message ?? err}`);
      if (onFail) onFail();
      return false;
    }
    if (p && typeof p.then === "function") {
      Promise.resolve(p).catch((err) => {
        warn(`自动继续递送失败（会话 ${short}…）：${err?.message ?? err}`);
        if (onFail) onFail();
      });
    }
    return true;
  }

  /**
   * turn 级内容筛救援：turn/end 落完（会话空闲）后调用，三段式：
   *  ① 剥旧图（保住原模型，代价最小）→ 递「继续」；
   *  ② 同模型换源（筛按端点，换个 key 有活路）→ selectModel 切路由 + 递「继续」；
   *  ③ 没有可用的同模型备源 → contentFallback 终点兜底 + 递「继续」。
   * 会话级 tried 记住已试过的路由（跨回合不复用），连续救援次数有硬顶，防死循环。
   */
  async function rescueScreeningTurn(session, turn, failure, cfg) {
    if (disposed) return;
    const sessionId = session?.id;
    if (!sessionId) return;
    /* 0.13.2：本机出口退避期内不救援——换源/续写都会撞同一个死代理 */
    if (health.localOutageActive()) {
      log(`会话 ${String(sessionId).slice(0, 14)}… 本机出口退避期内，跳过内容筛救援`);
      return;
    }
    /* 子代理会话排除（2026-12-05 定案）：父代理在子代理 turn 结束时已拿到（失败/截断的）
     * 结果继续往下走，此时给子会话续写/换源都是错位动作。主会话照常救援。 */
    if (session?.header?.origin === "subagent") return;
    const short = String(sessionId).slice(0, 14);
    /* 救援链只在「相邻回合」内延续：隔了很久/中间按过停止/续写过，旧 count 与旧 tried
     * 都不该继续算（否则几小时后同一会话再 422 会一开口就说「已达上限」）。 */
    const prevRec = screeningRescue.get(sessionId);
    const rec =
      prevRec && typeof prevRec.turn === "number" && (prevRec.turn === turn || prevRec.turn === turn - 1)
        ? prevRec
        : { turn, count: 0, tried: new Set(), offloaded: false, offloadTurn: undefined, lastWhy: null, lastTo: null, actedTurn: undefined };
    /* 同一回合只救一次（2026-12-09 子代理审查抓的）：turn/end 可能被重放或双投递，
     * 不设这道闸就会写两次选择、递两条「继续」，白烧一次救援额度。 */
    if (rec.actedTurn === turn) return;
    /* 用 in-flight 锁防重放，而不是入口就写 actedTurn：turn/end 之后 loop 可能在
     * 同一拍被 wakeDriver 拉回 running（dsh-agent-loop:856-871/896-903），我们要靠
     * 状态门重排重试——入口占坑会让这次重排永远回不来，救援直接被吞。 */
    if (rec.inFlight) return;
    rec.inFlight = true;
    rec.turn = turn;
    screeningRescue.delete(sessionId); // delete+set = 真正把这条挪到队尾（LRU）
    screeningRescue.set(sessionId, rec);
    capMap(screeningRescue, 200);
    try {
      await rescueScreeningTurnInner(session, turn, failure, cfg, rec, short);
    } finally {
      rec.inFlight = false;
    }
  }

  async function rescueScreeningTurnInner(session, turn, failure, cfg, rec, short) {
    const sessionId = session?.id;
    const limit = (cfg.maxSwitches ?? 3) <= 0 ? 0 : (cfg.maxSwitches ?? 3) + 2;
    if (limit === 0) {
      rec.lastWhy = "maxSwitches=0（不切换）";
      log(`会话 ${short}… 内容筛失败，但 maxSwitches=0 表示不切换，跳过救援`);
      return;
    }
    if (rec.count >= limit) {
      rec.lastWhy = `达上限（${rec.count}/${limit}）停手`;
      warn(`会话 ${short}… 的内容筛救援已连续 ${rec.count} 次（上限 ${limit}），停止自动救援`);
      return;
    }
    const agentsSvc = safeGet("agents");
    const agent = agentsSvc && typeof agentsSvc.get === "function" ? agentsSvc.get(sessionId) : null;
    /* agent 若还在跑别的回合（并发/竞态），此刻写选择会在回合中途改持久选择：
     * 只认 idle 的 agent。agent.status 只有 "idle"/"running" 两种取值
     * （dsh-agent-loop:793），所以「running」是暂态——重排一次再试，别直接放弃
     * （0ms 定时器偶尔会抢在 loop 置 idle 之前，放弃就等于这条 422 不救了）。 */
    const agentStatus = agent?.status;
    if (typeof agentStatus === "string" && agentStatus !== "idle") {
      const retries = (rec.statusRetries ?? 0) + 1;
      rec.statusRetries = retries;
      /* running 是暂态：0ms 定时器偶尔抢在 loop 置 idle 之前，之后 wakeDriver 又可能
       * 把它拉回 running。给足重试窗口（250ms × 12 ≈ 3s），别一次判死。 */
      if (retries <= 12) {
        const timer = setTimeout(() => {
          pendingRescueTimers.delete(timer);
          if (disposed) return;
          rescueScreeningTurn(session, turn, failure, cfg).catch((err) =>
            warn(`内容筛救援失败，按默认放行：${err?.message ?? err}`)
          );
        }, 250);
        pendingRescueTimers.add(timer);
        return;
      }
      rec.lastWhy = `agent 一直不是 idle（${agentStatus}），跳过`;
      warn(`会话 ${short}… 内容筛救援时 agent 状态一直是 ${agentStatus}，跳过自动救援`);
      return;
    }
    const st = stateFor(agent?.id ?? sessionId, turn);
    const header = typeof session?.requestHeader === "function" ? session.requestHeader()?.config : undefined;
    /* 归因以「真的发出去的那次请求」为准（request/header 是落盘的），内存里的
     * currentRoute 只是个意图；两者不一致时信 header（2026-12-09 审查）。 */
    const from = header?.provider
      ? { provider: header.provider, model: header.model }
      : (st.currentRoute ?? st.baseRoute);
    if (!from?.provider) {
      warn(`会话 ${short}… 的内容筛救援拿不到当前路由，跳过`);
      return;
    }
    const code = failure.code || "PI_AI_ERROR";
    /* ① 剥图（每回合一次；剥过的图不会重复剥——投影里已带的 offloaded 块会被跳过）。
     * 直接用本次的 sessionId 找会话：冷会话时 agents.get 可能拿不到 live agent。 */
    if (rec.offloadTurn !== turn) {
      rec.offloadTurn = turn;
      rec.offloaded = false; // 新回合可能又贴了新图，剥图额度按回合给
      st.offloadRetried = false;
    }
    if (cfg.imageOffload?.enabled && !rec.offloaded) {
      let removed = 0;
      try {
        removed = tryOffloadImagesForAgent(ctx, agent, cfg.imageOffload, sessionId);
      } catch (imageError) {
        warn(`图片剥离失败（${imageError?.message ?? imageError}），跳过这一档`);
      }
      if (removed > 0) {
        rec.offloaded = true;
        rec.actedTurn = turn;
        st.offloadRetried = true;
        rec.lastWhy = `剥旧图（${removed} 张）`;
        rec.lastTo = routeLabel(from);
        health.clearBreaker(from.provider, from.model); // 剥图就能过，端点本身没坏
        if (health.routeRateCooling(from.provider, from.model)) {
          /* 图剥了但这条路由还在 429 冷却里：在原模型上重发只会给上游阶梯 +1 命中，
           * 改走 ② 同模型换源（换别的 key 的同一个模型）。 */
          log(`${routeLabel(from)} 剥了图但仍在 429 冷却里，改走同模型换源`);
        } else {
          rec.count += 1;
          const text = cfg.autoContinue?.promptText ?? "继续";
          warn(
            `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}）——` +
              `剥掉最旧的 ${removed} 张图（账本不动，请求里换占位），自动在原模型上接着跑`
          );
          queueContinue(sessionId, `screen-offload-${turn}-${rec.count}`, text, () => {
            rec.count = Math.max(0, rec.count - 1);
          });
          return;
        }
      }
    }
    /* ② 同模型换源（跨回合去重：rec.tried）；③ 都不行走兜底。
     * 注意：`contentFallback === null`（用户显式关闭兜底）**只挡 ③**，不能把 ② 一起关掉——
     * 换同模型的另一个源是主力救援路径（2026-12-09 复审抓的 P0）。
     * 候选循环：链首写错 provider / 模型下架 / reasoningEffort 不支持时宿主会拒收，
     * 那就试下一个，不要白瞎这一回合；兜底整轮只试一次（fallbackTried）。 */
    const attempts = [];
    let fallbackTried = false;
    let switchResult = { ok: false, why: "没有候选" };
    let cand = null;
    for (let i = 0; i < 4; i += 1) {
      const tried = new Set([...(st.tried ?? []), ...rec.tried, ...attempts.map(routeKey)]);
      const alt = await selector.pickCandidate({ ...st, tried }, from, cfg, { sameModelOnly: true });
      let next = alt ? { ...alt, why: "content-rescue-same-model" } : null;
      if (!next && !fallbackTried && cfg.contentFallback) {
        fallbackTried = true;
        /* 0.13.2：兜底不再旁路护栏——被 excludeProviders 排除、熔断/限流/账户冷却中的
         * contentFallback 一律不切（用户说不要的就是不要，冷却中的切过去也是白撞）。 */
        const gate = selector.eligibleRoute(cfg.contentFallback, cfg, tried);
        if (gate.ok) next = { ...cfg.contentFallback, why: "content-rescue-fallback" };
        else log(`内容兜底 ${routeLabel(cfg.contentFallback)} 当前不可用（${gate.why}），不切`);
      }
      if (!next) break;
      if (routeKey(next) === routeKey(from)) {
        /* 挑中的就是当前这条（例如兜底就是自己）：这一档没意义，若还有下一档就继续 */
        if (next.why === "content-rescue-fallback") break;
        continue;
      }
      if (attempts.some((a) => routeKey(a) === routeKey(next))) break;
      attempts.push(next);
      /* 0.14.0：每次尝试一个新恢复操作（begin 自动作废上一个未决/失败操作）。
       * 0.14.3：宽容期内上次切换仍未决 → 停手（不检查返回值就会照发 selectModel，
       * 与晚到写入双写竞态——0.14.2 复核抓的接线阻断）。 */
      const rescueOpId = recovery.nextOpId();
      const begun = recovery.begin(sessionId, turn, rescueOpId);
      if (!begun.ok) {
        rec.actedTurn = turn;
        rec.lastWhy = `上次切换仍未决（${begun.why}），停手等对账`;
        warn(`会话 ${short}… 内容筛救援：${rec.lastWhy}`);
        return;
      }
      switchResult = await selectRoute(sessionId, agent, next, cfg.routeSwitchTimeoutMs ?? 2500, {
        sessionId,
        turn,
        operationId: rescueOpId
      });
      if (disposed) return; // 飞行中卸载：别再往下写
      if (switchResult.ok) {
        recovery.markSwitched(sessionId, turn, rescueOpId, switchResult.selected ?? next);
        cand = next;
        break;
      }
      if (/没确认切换|没在 \d+ms 内/.test(String(switchResult.why ?? ""))) {
        /* 0.14.1：超时未决——下面的「停手」分支照走，但状态记 uncertain 不记 failed */
        recovery.markUncertain(sessionId, turn, rescueOpId, switchResult.why);
      } else {
        recovery.markSwitchFailed(sessionId, turn, rescueOpId, switchResult.why);
      }
      /* 超时 = 未决：宿主那边可能还在按序写 selection（按 agent 串行），
       * 再试下一个会写出第二条互相打架的选择，宁可停手等下一回合。 */
      if (/没确认切换|没在 \d+ms 内/.test(String(switchResult.why ?? ""))) {
        afterRouteSettle(sessionId);
        break;
      }
      afterRouteSettle(sessionId);
      rec.tried.add(routeKey(next)); // 宿主拒收这个源，别在同一回合再选它
      warn(`没能切到 ${routeLabel(next)}（${switchResult.why}），试下一个候选`);
    }
    if (!cand || !switchResult.ok) {
      rec.actedTurn = turn;
      rec.lastWhy = switchResult.why ?? "没有可用的候选路由";
      warn(
        `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}），没有能切成功的候选（${rec.lastWhy}）；` +
          `请手动在模型选择里切换`
      );
      return;
    }
    const actual = switchResult.selected ?? cand; // 宿主归一化后的真实路由
    rec.tried.add(routeKey(actual));
    rec.actedTurn = turn;
    health.recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes, cfg);
    st.tried.add(routeKey(actual));
    st.currentRoute = { provider: actual.provider, model: actual.model };
    st.override = { provider: actual.provider, model: actual.model, since: Date.now() };
    switchesTotal += 1;
    const whyLabel = cand.why === "content-rescue-same-model" ? "同模型换源" : "内容审查兜底";
    recent.unshift({
      at: new Date().toISOString(),
      from: routeLabel(from),
      to: routeLabel(actual),
      code,
      status: failure.status ?? null,
      why: `内容筛·${whyLabel}`
    });
    if (recent.length > 30) recent.length = 30;
    rec.count += 1;
    rec.lastWhy = `切到 ${routeLabel(actual)}（${whyLabel}）`;
    rec.lastTo = routeLabel(actual);
    const text = cfg.autoContinue?.promptText ?? "继续";
    warn(
      `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}${failure.status ? `，HTTP ${failure.status}` : ""}）——` +
        `已把会话切到 ${routeLabel(actual)}（${whyLabel}），接着自动往下跑`
    );
    queueContinue(sessionId, `screen-${turn}-${rec.count}`, text, () => {
      rec.count = Math.max(0, rec.count - 1);
    });
  }

  ctx.on("session/event", (session, event) => {
    try {
      if (event.type !== "turn/end") return;
      const cfg = getCfg();
      if (!cfg.enabled) return;
      const reason = event.data?.reason ?? {};
      const sessionId = session?.id;
      if (!sessionId) return;
      if (reason.kind === "completed") {
        continuesBySession.delete(sessionId); // 正常完成 → 连续续写计数清零
        screeningRescue.delete(sessionId); // 救援链收敛（下一条 422 重新计数）
        failoverContinues.delete(sessionId); // 0.13.1：成功收尾归还失败救援额度（否则一个会话一生只配 3 次）
        recovery.finish(sessionId, event.data?.turn ?? 0, "succeeded", "turn-completed"); // 0.14.0：状态机收尾（turn 不匹配自动拒绝）
        recovery.cap();
        return;
      }
      if (reason.kind === "aborted") {
        continuesBySession.delete(sessionId);
        screeningRescue.delete(sessionId); // 用户按了停止 = 救援链到此为止，别让旧计数活在几小时后
        failoverContinues.delete(sessionId); // 用户主动中止同理：下一条消息从零计数（中止是用户意志，不是救援预算的消耗）
        recovery.cancel(sessionId, "user-aborted"); // 0.14.0：活跃恢复操作一并作废（不变量 3：中止后的推进全部被拒）
        return;
      }
      if (reason.kind === "error") {
        continuesBySession.delete(sessionId);
        /* 上一轮恢复操作若在 continuing（代发过「继续」），这一轮又报错 = 续跑失败收尾 */
        const prevRec = recovery.stateOf(sessionId);
        if (prevRec && prevRec.state === "continuing") {
          recovery.finish(sessionId, event.data?.turn ?? 0, "failed", "continue-turn-errored");
        }
        const failure = failureOfError(reason.error);
        if (!isContentScreeningFailure(failure)) {
          screeningRescue.delete(sessionId);
          /* 0.13.0：普通失败（429/超时/账户额度…）——本回合插件已切过路由的话，
           * 替用户代发「继续」把回合接上，而不是让用户手动重发。 */
          scheduleFailureContinue(session, event.data?.turn ?? 0, failure, cfg);
          return;
        }
        if (cfg.contentRescue?.enabled === false) {
          log(`会话 ${String(sessionId).slice(0, 14)}… 内容筛失败，但自动救援关着（contentRescue.enabled=false），不动`);
          return;
        }
        /* 422：等这一回合真正落完（会话空闲、agent 可接受新选择）再动手——
         * turn/end 是在 loop 的 finally 里 append 的，同步回调时回合还没收尾。 */
        const turn = event.data?.turn ?? 0;
        const timer = setTimeout(() => {
          pendingRescueTimers.delete(timer);
          if (disposed) return;
          rescueScreeningTurn(session, turn, failure, cfg).catch((err) =>
            warn(`内容筛救援失败，按默认放行：${err?.message ?? err}`)
          );
        }, 0);
        pendingRescueTimers.add(timer);
        return;
      }
      if (reason.kind !== "max-tokens") return;
      screeningRescue.delete(sessionId); // 截断续写是新的一段，旧救援计数不该继承
      if (!cfg.autoContinue?.enabled) return;
      /* 0.13.2：本机出口退避期内不代发——续写的新请求只会撞同一个死代理 */
      if (health.localOutageActive()) {
        log(`会话 ${String(sessionId).slice(0, 14)}… 本机出口退避期内，不自动续写`);
        return;
      }
      /* 子代理（subagent）会话排除（2026-12-05）：父代理在子代理 turn 结束时已经
       * 拿到截断的部分结果继续往下走了——此时递「继续」给子会话，续写内容无人
       * 接收（错位）。子代理的截断由派发侧控制（任务说明里要求精炼输出）。 */
      if (session?.header?.origin === "subagent") return;
      /* 当前路由在 429 冷却里：不代发「继续」——那一发就是给上游阶梯 +1 命中，
       * 让冷却更久（这就是过去「越续写越 429」的放大器）。 */
      const headerCfg = (() => {
        try {
          return typeof session?.requestHeader === "function" ? session.requestHeader()?.config : undefined;
        } catch {
          return undefined;
        }
      })();
      if (headerCfg?.provider && health.routeRateCooling(headerCfg.provider, headerCfg.model)) {
        log(
          `会话 ${String(sessionId).slice(0, 14)}… 输出被截断，但当前路由 ${headerCfg.provider}/${headerCfg.model} 在 429 冷却里，不自动续写`
        );
        return;
      }
      const turn = event.data?.turn;

      const rec = continuesBySession.get(sessionId) ?? { turn: undefined, count: 0 };
      if (rec.turn === turn) return; // 同一回合的重复投递（事件重放防护）不重复递
      const maxContinues = cfg.autoContinue.maxContinues ?? 3; // 兜底：配置形状漂移时别退化成无上限续写
      if (rec.count >= maxContinues) {
        continuesBySession.set(sessionId, rec);
        warn(`会话 ${String(sessionId).slice(0, 14)}… 第 ${turn} 轮输出再次截断，已连续自动续写 ${rec.count} 次（上限 ${maxContinues}），停止续写`);
        return;
      }
      rec.turn = turn;
      rec.count += 1;
      continuesBySession.set(sessionId, rec);
      capMap(continuesBySession, 200);
      const text = cfg.autoContinue.promptText;
      log(`会话 ${String(sessionId).slice(0, 14)}… 第 ${turn} 轮输出被 maxTokens 截断，自动续写（${rec.count}/${maxContinues}）`);
      queueContinue(sessionId, `continue-${turn}-${rec.count}`, text, () => {
        rec.count = Math.max(0, rec.count - 1); // 没递进去不占额度
      });
    } catch (err) {
      warn(`处理会话事件失败，按默认放行：${err?.message ?? err}`);
    }
  });

  // ---------------------------------------------------------------- 设置页数据接口

  function safeGet(key) {
    try {
      return ctx.get?.(key) ?? null;
    } catch {
      return null;
    }
  }

  function send(res, code, obj, extraHeaders) {
    if (res.writableEnded || res.headersSent) return;
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(extraHeaders ?? {})
    });
    res.end(JSON.stringify(obj, null, 2));
  }

  /** 读请求体：收 Buffer 再一次性解码，汉字不会被 chunk 切断成替换符。
   *  超限不掐连接（掐了浏览器只会看到 Failed to fetch）：排空剩余数据再回 413。 */
  function readBody(req, maxBytes = 1_000_000) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        try { req.removeAllListeners("data"); } catch { /* ignore */ }
        try { req.resume(); } catch { /* ignore */ }
        reject(err);
      };
      req.on("data", (c) => {
        if (done) return;
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        size += b.length;
        if (size > maxBytes) {
          const err = new Error(`请求体超过 ${maxBytes} 字节`);
          err.statusCode = 413;
          fail(err);
          return;
        }
        chunks.push(b);
      });
      req.on("end", () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      req.on("error", (err) => fail(err));
      req.on("close", () => {
        if (done) return;
        const err = new Error("客户端提前断开");
        err.statusCode = 499;
        fail(err);
      });
    });
  }

  function guarded(handler) {
    return async (req, res) => {
      const conn = safeGet("connection");
      if (!conn) return send(res, 503, { ok: false, error: "connection 服务还没就绪" });
      /* 来源校验（2026-12-09 修）：conn.requestRejection 返回的是**状态码数字**，
       * 不是 {status,message}；方法缺失时必须关死（503），不能静默放行。 */
      let rejection;
      try {
        rejection = typeof conn.requestRejection === "function" ? conn.requestRejection(req) : 503;
      } catch {
        return send(res, 503, { ok: false, error: "信任检查失败" });
      }
      if (rejection) {
        const code = typeof rejection === "number" ? rejection : (rejection.status ?? 403);
        const message =
          typeof rejection === "object" && rejection.message
            ? rejection.message
            : code === 401
              ? "需要宿主会话（请从 GUI 打开设置页）"
              : "这个来源不允许访问";
        return send(res, code, { ok: false, error: message });
      }
      try {
        await handler(req, res);
      } catch (err) {
        send(res, err?.statusCode ?? 500, { ok: false, error: String(err?.message ?? err) });
      }
    };
  }

  function agentRows() {
    const rows = [];
    /* agents 是 LRU：delete+set 把最近活跃的挪到队尾。原来从头遍历 + 截 20，展示的
     * 是「最久没动静」的 20 条——状态页「走着的会话」要的恰恰是反过来的那批
     * （2026-12-09 全量审查抓的：活跃会话一多就被挤出展示窗）。 */
    const latest = [...agents].slice(-20);
    for (const [id, st] of latest.reverse()) {
      rows.push({
        id,
        sessionId: id,
        turn: st.turn,
        base: st.baseRoute ? routeLabel(st.baseRoute) : null,
        current: st.currentRoute ? routeLabel(st.currentRoute) : null,
        override: st.override ? `已选备选 ${routeLabel(st.override)}（重发即生效）` : null,
        switches: st.switches
      });
    }
    return rows;
  }

  /* breakerRows 已搬至 route-health-store.js（0.15.0） */

  // ---------------------------------------------------------------- 延迟探测（0.7.0）
  /* 对「已配置的模型」逐条测延迟，给「该把哪条备选放在链前面」提供数据：
   *  - 目标 = 配置链 + 内容筛兜底（去重）；两者都空且 autoChain 开着时，
   *    退而求其次测每个认识的 provider 的目录（catalog 目标，无模型粒度）。
   *  - call 模式（默认）发 maxTokens=1 的最小真实请求，取首个正文 chunk 的耗时
   *    （TTFT）为延迟、以流终局定成败：整条链路（认证 → 模型校验 → 上游推理起流）
   *    都走了一遍，链路任何一环坏了都直接反映为探测失败——这正是故障转移要的信号。
   *    每条目标成本约 1 个 token。
   *  - catalog 模式只测 listModels 的 RTT：零 token 成本，但只有 provider 粒度，
   *    且可能撞上适配器自己的目录缓存而偏小（仅供「这条线还通着」参考）。
   *  - 探测结果参与失败后的候选排序：30 分钟内健康结果按 TTFB 从低到高优先；
   *    没有新鲜数据时保留用户配置顺序。主动巡检仍只切当前路线探测不通的会话。 */
  let latencyRunning = false;
  let latencyLastRun = null;
  let latencyLastAutoAt = 0;
  /* 巡检自动切换（0.8.0）：每会话冷却 + 上一轮巡检时间（/status 展示用） */
  const shiftCooldowns = new Map(); // sessionId -> { at, to }
  let lastAutoShiftAt = null;

  /** 探测目标列表：链在前（按配置顺序）、兜底垫底，按 provider+model 去重。 */
  function latencyTargets(cfg) {
    const out = [];
    const seen = new Set();
    const push = (provider, model) => {
      if (typeof provider !== "string" || !provider) return;
      const key = `${provider}\u0000${model ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ provider, model: typeof model === "string" && model ? model : null });
    };
    for (const c of cfg.chain) push(c.provider, c.model);
    if (cfg.contentFallback) push(cfg.contentFallback.provider, cfg.contentFallback.model);
    if (out.length === 0 && cfg.autoChain) {
      for (const p of selector.knownProviders()) push(p, null);
    }
    /* 巡检自动切换（0.8.0）开着时，把在册会话的当前路线也纳入探测——会话可能踩在
     * 一条既不在链里也不是兜底的路线上（用户手动选的/历史遗留），不测它就永远发现
     * 不了「正踩在死路上」这个核心场景。 */
    if (cfg.autoShift?.enabled) {
      for (const st of agents.values()) {
        const r = st.currentRoute ?? st.baseRoute;
        if (r?.provider && r?.model) push(r.provider, r.model);
      }
    }
    return out;
  }

  /** call 模式：maxTokens=1 的最小真实请求。首个正文 chunk 记 TTFT，**终局**（finish
   *  chunk）定成败：stop/max-tokens/tool-calls 算通，error/aborted 算失败。
   *  任何一步失败（认证/模型不存在/上游报错/超时）都算探测失败，把原因带回去。 */
  async function probeCallTarget(target, timeoutMs) {
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { ac.abort(); } catch { /* ignore */ }
    }, timeoutMs);
    /* 请求级超时必须保持事件循环存活，直到 abort 让迭代器收敛；unref 会导致
     * CLI/测试进程在 Promise 仍 pending 时提前退出，外层硬顶也无法补救。 */
    try {
      const stream = ctx.llm.stream({
        provider: target.provider,
        model: target.model,
        messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
        maxTokens: 1,
        signal: ac.signal,
        /* 0.13.1：标记这是探测——llm/stream 包装器只对它计节流，不进被动样本、
         * 不清真实故障状态（1 token 的 ping 会把真实 TTFT 中位数和成功清零带歪）。
         * 0.13.3：purpose 是正式字段名，xFailoverProbe 保留给旧覆盖层/兼容读法。 */
        purpose: "failover-probe",
        xFailoverProbe: true,
      });
      const t0 = Date.now();
      let ttft = null;
      for await (const chunk of stream) {
        if (chunk?.type === "finish") {
          const kind = chunk.reason?.kind;
          if (kind === "error") {
            const f = chunk.reason.failure;
            return { ok: false, error: `上游报错（${f?.code ?? "?"}）：${String(f?.message ?? "unknown").slice(0, 200)}` };
          }
          if (kind === "aborted") return { ok: false, error: "请求被中止" };
          if (kind === "stop" || kind === "max-tokens" || kind === "tool-calls") {
            return { ok: true, ms: ttft ?? Date.now() - t0 };
          }
          return { ok: false, error: `未知终局（${String(kind ?? "?")}）` };
        }
        /* 首个正文 chunk 只记 TTFT（usage 等元数据不算正文），**必须继续读到终局**——
         * 真实流形状存在「usage → finish(error)」：先到的 chunk 不代表这条路线赢了。 */
        if (ttft === null && !isMetaChunk(chunk)) ttft = Date.now() - t0;
      }
      /* 流结束也没有终局 chunk：不能当成功——没等到终局就是没测通（与上面同理） */
      return { ok: false, error: "流意外结束（未收到终局 chunk）" };
    } catch (err) {
      if (timedOut || ac.signal.aborted) return { ok: false, error: `超时（>${timeoutMs}ms 没等到首响应）` };
      return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
    } finally {
      clearTimeout(timer);
      /* 停表成功后也不让这条流继续挂着：1 token 的请求本就该立刻收尾，
       * 兜底 abort 只影响已被我们丢弃的迭代器（正常路径 return 时迭代器已关闭）。 */
      try { ac.abort(); } catch { /* ignore */ }
    }
  }

  /** catalog 模式：直调宿主 listModels（绕开插件自己的目录缓存，也不污染它），
   *  测的就是「现在问一遍这个 provider 的目录要多久」。 */
  async function probeCatalogTarget(provider) {
    const t0 = Date.now();
    try {
      await ctx.llm.listModels(provider);
      return { ok: true, ms: Date.now() - t0 };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
    }
  }

  /** 单目标探测 + 外层硬超时兜底：适配器/中间件不接 signal 时（宿主 selectModel 有过
   *  这种先例）也不能把整轮探测钉死。 */
  async function probeOne(target, latencyCfg) {
    const timeoutMs = latencyCfg.timeoutMs;
    const work = target.model
      ? latencyCfg.mode === "catalog"
        ? probeCatalogTarget(target.provider)
        : probeCallTarget(target, timeoutMs)
      : probeCatalogTarget(target.provider); // 没有模型粒度的目标（autoChain 兜底目录）只能测 catalog
    let timer;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: `超时（>${timeoutMs}ms 没返回，硬顶兜底）` }), timeoutMs + 1500);
      /* 同上：这是完成当前探测 Promise 的兜底定时器，不能 unref。 */
    });
    const result = await Promise.race([work, guard]);
    clearTimeout(timer);
    return result;
  }

  /**
   * 延迟巡检自动切换（0.8.0）：探测一轮落地后评估每个在册会话。
   * 铁律（缺一不可，这是「自动巡检」不变成「乒乓机」的护栏）：
   *  - 只动**当前路线探测不通**的会话；健康的路线延迟再高也不碰（那是用户手勾链
   *    顺序的职权，延迟抖动更不该成为切换理由）；
   *  - 目的地只从「本轮实测健康」的候选里挑最快的（excludeProviders / 熔断照旧生效，
   *    没有模型粒度的 catalog 目标不进目的地）；没有健康候选就留给失败驱动的老路；
   *  - 同一会话两次自动切换最少隔 cooldownMinutes 分钟；agent 非空闲（回合在跑）跳过
   *    ——回合中途写持久选择会和 llm-retry/救援链打架；
   *  - 一轮最多切 maxPerRound 个会话（上游大面积故障时不搞雪崩式连切）；
   *  - 目的地实测快是「事后可解释」的：切了谁、为什么、多快，全进日志与 recent。
   */
  async function maybeAutoShift(rows) {
    const cfg = getCfg();
    if (disposed || cfg.autoShift?.enabled !== true) return;
    /* 0.13.3：本机出口退避期内不巡检——手动 /probe 也会走到这里，后台心跳拦不住它 */
    if (health.localOutageActive()) {
      log("本机出口退避期内，延迟巡检不评估、不切换");
      return;
    }
    const byKey = new Map(rows.map((r) => [`${r.provider}\u0000${r.model ?? ""}`, r]));
    const agentsSvc = safeGet("agents");
    const sessionsSvc = safeGet("sessions");
    const now = Date.now();
    let shifted = 0;
    const skipped = { healthy: 0, running: 0, cooldown: 0, unmeasured: 0 };
    /* agents 是 LRU（队尾最活跃）：倒序遍历 = 先照顾用户正在用的会话 */
    for (const [id, st] of [...agents].reverse()) {
      if (shifted >= (cfg.autoShift.maxPerRound ?? 3)) break;
      const cd = shiftCooldowns.get(id);
      if (cd && now - cd.at < (cfg.autoShift.cooldownMinutes ?? 30) * 60_000) {
        skipped.cooldown += 1;
        continue;
      }
      const agent = agentsSvc && typeof agentsSvc.get === "function" ? agentsSvc.get(id) : null;
      const agentStatus = agent?.status;
      if (typeof agentStatus === "string" && agentStatus !== "idle") {
        skipped.running += 1;
        continue;
      }
      /* 归因以「真的发出去的那次请求」为准（request/header 落过盘），内存意图做兜底 */
      const headerCfg = (() => {
        try {
          const s = sessionsSvc && typeof sessionsSvc.get === "function" ? sessionsSvc.get(id) : null;
          return typeof s?.requestHeader === "function" ? s.requestHeader()?.config : undefined;
        } catch {
          return undefined;
        }
      })();
      const from = headerCfg?.provider
        ? { provider: headerCfg.provider, model: headerCfg.model }
        : (st.currentRoute ?? st.baseRoute);
      if (!from?.provider || !from?.model) {
        skipped.unmeasured += 1;
        continue;
      }
      const cur = byKey.get(`${from.provider}\u0000${from.model}`);
      if (!cur) {
        skipped.unmeasured += 1;
        continue;
      }
      /* 探测通但该路由正在 429 冷却里（探测撞不到分钟窗口，真实请求刚撞过墙）——
       * 也算「坏路线」，让巡检把它切走；否则新会话踩在限流 key 上只能等用户手动切。 */
      const cooling = health.routeRateCooling(from.provider, from.model);
      if (cur.ok && !cooling) {
        skipped.healthy += 1;
        continue;
      }
      const chosen = rows
        .filter((r) => r.ok && r.model && !(r.provider === from.provider && r.model === from.model))
        /* 0.13.3：目的地与失败切换同走 eligibleRoute 统一护栏（排除/账户封锁/熔断/
         * 限流一个不漏——此前自写过滤漏了 accountBlockedUntil，巡检会把会话切进
         * 账户额度封锁中的 provider）。 */
        .filter((r) => selector.eligibleRoute({ provider: r.provider, model: r.model }, cfg).ok)
        .sort((a, b) => (a.ms ?? Number.MAX_SAFE_INTEGER) - (b.ms ?? Number.MAX_SAFE_INTEGER))[0];
      if (!chosen) {
        skipped.healthy += 1;
        continue;
      }
      const result = await selectRoute(id, agent, { provider: chosen.provider, model: chosen.model });
      if (disposed) return;
      if (!result.ok) {
        warn(`延迟巡检：会话 ${String(id).slice(-8)}… 想切 ${routeLabel(chosen)} 没切成（${result.why}）`);
        continue;
      }
      const actual = result.selected ?? chosen;
      st.tried = new Set([routeKey(from)]);
      st.currentRoute = { provider: actual.provider, model: actual.model };
      st.override = { provider: actual.provider, model: actual.model, since: Date.now() };
      shiftCooldowns.set(id, { at: now, to: routeLabel(actual) });
      if (shiftCooldowns.size > 400) {
        const oldest = shiftCooldowns.keys().next().value;
        if (oldest !== undefined) shiftCooldowns.delete(oldest);
      }
      shifted += 1;
      switchesTotal += 1;
      recent.unshift({
        at: latencyLastRun ?? new Date().toISOString(),
        from: routeLabel(from),
        to: routeLabel(actual),
        code: "LATENCY_PROBE",
        status: null,
        why: `延迟巡检（${routeLabel(chosen)} ${chosen.ms ?? "?"}ms）`,
        explain: [
          `探测不通：${cur.error ?? "失败"}`,
          `排除：熔断/限流中的候选（健康不动 ${skipped.healthy} 条）`,
          `选中 ${routeLabel(actual)}（${chosen.ms ?? "?"}ms，本轮实测最快）`
        ]
      });
      if (recent.length > 30) recent.length = 30;
      warn(
        `延迟巡检：会话 ${String(id).slice(-8)}… 的 ${routeLabel(from)} 探测不通（${cur.error ?? "?"}），` +
          `已自动切到实测最快的 ${routeLabel(actual)}（${chosen.ms ?? "?"}ms；冷却 ${cfg.autoShift.cooldownMinutes ?? 30} 分钟）`
      );
    }
    lastAutoShiftAt = new Date().toISOString();
    if (shifted > 0 || skipped.cooldown > 0 || skipped.running > 0) {
      log(
        `延迟巡检评估：切了 ${shifted} 个会话（健康不动 ${skipped.healthy}、回合中跳过 ${skipped.running}、` +
          `冷却中 ${skipped.cooldown}、测不到 ${skipped.unmeasured}）`
      );
    }
  }

  /** 跑一轮：全部目标并发探测，结果写进 latencyRows（ok 的在前按 ms 排，见 latencyStatus）。
   *  返回是否真的跑了一轮（上一轮还在跑时返回 false，按钮上能看到提示）。 */
  async function runLatencyProbe(trigger = "manual", opts = {}) {
    if (latencyRunning) return false;
    const cfg = getCfg();
    const targets = latencyTargets(cfg);
    latencyRunning = true;
    latencyLastRun = new Date().toISOString();
    try {
      await Promise.all(
        targets.map(async (target) => {
          const r = await probeOne(target, cfg.latency);
          latencyRows.set(`${target.provider}\u0000${target.model ?? ""}`, {
            provider: target.provider,
            model: target.model,
            mode: target.model ? cfg.latency.mode : "catalog",
            ok: r.ok === true,
            ms: r.ok === true ? r.ms : null,
            error: r.ok === true ? null : String(r.error ?? "失败"),
            at: latencyLastRun
          });
        })
      );
    } finally {
      latencyRunning = false;
    }
    let rows = latencyStatus().rows;
    /* 探测数据刚落地、最新鲜的时刻做一次巡检评估（autoShift 开着才真正动手）。
     * `evaluateAutoShift:false` = 只刷新数据、不触发巡检——request-error 的补数据
     * 必须用它：否则同一次失败会被巡检和主流程各切一次（0.9.0 实测同毫秒双切，
     * 第二次覆盖第一次、switchesTotal +2）。 */
    if (opts.evaluateAutoShift !== false) {
      try {
        await maybeAutoShift(rows);
      } catch (err) {
        warn(`延迟巡检自动切换失败：${err?.message ?? err}`);
      }
    }
    rows = latencyStatus().rows;
    const fastest = rows.find((r) => r.ok);
    const failed = rows.filter((r) => !r.ok).length;
    log(
      `延迟探测完成（${trigger === "auto" ? "自动轮测" : "手动"}，${rows.length} 条目标，${failed} 条失败）` +
        (fastest ? `；最快 ${fastest.ms}ms（${routeLabel(fastest)}）` : "")
    );
    return true;
  }

  /** 给 buildStatus / 接口用的状态视图：ok 的按 ms 升序在前，失败的按名字排后面。 */
  function latencyStatus() {
    const rows = [...latencyRows.values()].sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? -1 : 1;
      const av = a.ms ?? Number.MAX_SAFE_INTEGER;
      const bv = b.ms ?? Number.MAX_SAFE_INTEGER;
      return av - bv || String(a.provider).localeCompare(String(b.provider)) || String(a.model ?? "").localeCompare(String(b.model ?? ""));
    });
    return { running: latencyRunning, lastRun: latencyLastRun, rows };
  }

  /* 自动轮测：60s 心跳检查（intervalMinutes 改动无需重装定时器，下一拍自然按新值算）；
   * latency.enabled 与 autoShift.enabled 任一开着、且 intervalMinutes>0 才跑——巡检
   * 自动切换跟着同一套探测节奏走（要每 5 分钟巡检就把 intervalMinutes 设 5）。
   * unref：宿主退出时不被它拖住。 */
  const latencyHeartbeat = setInterval(() => {
    if (disposed) return;
    let cfg;
    try {
      cfg = getCfg();
    } catch {
      return; // 覆盖层损坏时按上一次成功的走都拿不到就跳过这一拍
    }
    if ((!cfg.latency.enabled && cfg.autoShift?.enabled !== true) || !cfg.latency.intervalMinutes) return;
    /* 0.13.2：本机出口退避期内探测注定全失败——白烧一轮还把 latencyRows 刷成全红 */
    if (health.localOutageActive()) return;
    if (Date.now() - latencyLastAutoAt < cfg.latency.intervalMinutes * 60_000) return;
    latencyLastAutoAt = Date.now();
    runLatencyProbe("auto").catch((err) => warn(`延迟探测失败：${err?.message ?? err}`));
  }, 60_000);
  if (typeof latencyHeartbeat?.unref === "function") latencyHeartbeat.unref();
  ctx.effect(() => () => clearInterval(latencyHeartbeat), "dsh-model-failover: latency heartbeat");

  // ---------------------------------------------------------------- 请求节流（0.10.0）
  /* 免费层按「每分钟调用次数」限流（NVIDIA 免费层 40 RPM 是典型值），探测是 20 tokens
   * 的稀发小请求，永远撞不到这个墙——429 只会在真实使用叠起来时出现。这里挂在
   * llm/stream 入口（每次模型调用的必经 waterfall）：按 provider 做滑动窗口计数，
   * 窗口满就排队等最早的那次滑出窗口再发。从源头把「每分钟 40 次」压住，
   * 429 就不再是配额战争的随机结果，而是排队换来的确定性等待。 */
  const throttleWindows = new Map(); // provider -> 请求时间戳[]
  const throttleWaiters = new Map(); // provider -> 排队中的请求数

  /** 可被 signal 打断的 sleep：停止按钮不该被排队拖住（0.13.1）。 */
  function sleepMs(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted while waiting for throttle slot"));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("aborted while waiting for throttle slot"));
      };
      const timer = setTimeout(() => {
        if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 申请一个发送许可：窗口内已有 rpm 次就等窗口滑出。maxWaitMs 是**总预算**——
   *  进门先定 deadline，每轮按剩余预算等待（0.13.1 修复：以前每轮都重算
   *  min(滑出时间, maxWaitMs)，慢窗口能把请求拖到任意久）。
   *  等满仍超限：放行（上游若 429，failure 记账与切换逻辑照常兜着）。
   *  signal 中止：立即放行（排队是节流的好意，停止请求优先于排队）。 */
  async function acquireThrottleSlot(provider, signal) {
    const cfg = getCfg().throttle;
    if (!cfg.enabled) return;
    const { rpm, windowMs, maxWaitMs } = cfg;
    /* 0.12.0：窗口按「额度组」算——配了 providerGroups 时组内共享一个窗口
     *（同账户多 key 才不会被误当成多份 40 RPM）；默认每个 provider 独立。 */
    const slotKey = cfg.scope === "global" ? "__all__" : groupKeyOf(provider, getCfg());
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const now = Date.now();
      const times = (throttleWindows.get(slotKey) ?? []).filter((t) => now - t < windowMs);
      throttleWindows.set(slotKey, times);
      if (times.length < rpm) {
        times.push(now);
        return;
      }
      const wait = Math.min(times[0] + windowMs - now + 50, deadline - now);
      if (wait <= 0) {
        /* 等满 maxWaitMs 还超限：放行（上游若 429，failure 记账与切换逻辑照常兜着） */
        times.push(Date.now());
        return;
      }
      throttleWaiters.set(slotKey, (throttleWaiters.get(slotKey) ?? 0) + 1);
      try {
        await sleepMs(wait, signal);
      } catch {
        /* 中止不打断请求本身：放行，让下游流自己处理 signal */
        return;
      } finally {
        throttleWaiters.set(slotKey, Math.max(0, (throttleWaiters.get(slotKey) ?? 1) - 1));
      }
    }
  }

  ctx.on("llm/stream", (options, next) => {
    const provider = String(options?.provider ?? "");
    const model = String(options?.model ?? "");
    /* waterfall 标准形状：返回包装后的 AsyncIterable，等许可再进入下游流。
     * llm-retry 在外层，它的每次重试都会再次进入这里——重试也计入窗口，正确。
     * 顺带在流正常结束（stop / max-tokens / tool-calls）时清零该端点的阶梯命中：
     * 「一次成功请求清零阶梯」——和上游的惩罚语义对齐。 */
    const isProbe = options?.purpose === "failover-probe" || options?.xFailoverProbe === true;
    return (async function* throttleStream() {
      try {
        await acquireThrottleSlot(provider, options?.signal);
      } catch {
        /* 节流自身出错绝不拦请求：放行，让失败逻辑照常处理 */
      }
      /* 0.12.0 被动记账：真实请求的 TTFT 与成败都进样本（零额外请求成本）。
       * 0.13.1：探测请求（xFailoverProbe）只计入节流——不进样本、不清阶梯、
       * 不复位本机退避，免得三次 ping 就冒充「真实 TTFT 中位数」或宣布网络恢复。 */
      const t0 = Date.now();
      let firstAt = null;
      let succeeded = false;
      let settled = false; // 是否该记样本：aborted（用户主动中止）不计成败
      try {
        for await (const chunk of next()) {
          if (firstAt === null && !isMetaChunk(chunk)) firstAt = Date.now();
          if (chunk?.type === "finish") {
            const kind = chunk.reason?.kind;
            /* tool-calls 是 DSH 里最常见的成功终局（agent 每一步工具调用都以它收尾），
             * 漏了它会把正常工作流全记成失败、污染成功率与 degraded 判定。 */
            succeeded = kind === "stop" || kind === "max-tokens" || kind === "tool-calls";
            settled = kind !== "aborted";
          }
          yield chunk;
        }
      } catch (err) {
        if (!isProbe && !isAbortLike(err)) {
          health.recordSample(provider, model, { ok: false, ttftMs: firstAt ? firstAt - t0 : null });
        }
        throw err;
      }
      if (!isProbe && settled) {
        health.recordSample(provider, model, { ok: succeeded, ttftMs: firstAt ? firstAt - t0 : null });
      }
      if (!isProbe && succeeded && provider && model) {
        /* 0.15.0：成功三重对齐（清阶梯/解账户封锁/复位本机退避）统一在 store.recordSuccess */
        health.recordSuccess(provider, model);
      }
    })();
  });

  /* routeRateCooling 已搬至 route-health-store.js（0.15.0） */

  function throttleStatus() {
    const cfg = getCfg().throttle;
    const now = Date.now();
    const rows = [];
    for (const [slotKey, times] of throttleWindows) {
      const alive = times.filter((t) => now - t < cfg.windowMs);
      const waiting = throttleWaiters.get(slotKey) ?? 0;
      if (alive.length === 0 && waiting === 0) {
        throttleWindows.delete(slotKey);
        continue;
      }
      throttleWindows.set(slotKey, alive);
      rows.push({ provider: slotKey, used: alive.length, limit: cfg.rpm, waiting });
    }
    rows.sort((a, b) => b.used - a.used);
    return { enabled: cfg.enabled === true, scope: cfg.scope, rpm: cfg.rpm, windowMs: cfg.windowMs, rows };
  }

  function buildStatus() {
    const cfg = getCfg(false); // 5 秒轮询的展示读：走 2 秒 TTL 缓存，别每拍读两次盘
    return {
      ok: true,
      plugin: { name, version: VERSION, uptimeMs: Date.now() - startedAt },
      config: { effective: configToJson(cfg), overrides: cachedOverrides, overridesError },
      counters: { switchesTotal, agentsTracked: agents.size },
      agents: agentRows(),
      recent,
      breakers: health.breakerRows(),
      autoContinue: {
        enabled: cfg.autoContinue?.enabled === true,
        maxContinues: cfg.autoContinue?.maxContinues ?? 3,
        promptText: cfg.autoContinue?.promptText ?? "继续",
        actives: [...continuesBySession.entries()].map(([sessionId, rec]) => ({ sessionId, count: rec.count }))
      },
      /* 0.14.0：恢复状态机视图（活跃/最近操作，per-session 串行审计） */
      recovery: { active: recovery.activeCount(), rows: recovery.rows() },
      contentRescue: {
        enabled: cfg.contentRescue?.enabled !== false,
        actives: [...screeningRescue.entries()].map(([sessionId, rec]) => ({
          sessionId,
          turn: rec.turn,
          count: rec.count,
          tried: [...rec.tried],
          offloaded: rec.offloaded === true,
          lastWhy: rec.lastWhy ?? null,
          lastTo: rec.lastTo ?? null
        }))
      },
      providers: selector.knownProviders(),
      latency: latencyStatus(),
      autoShift: {
        enabled: cfg.autoShift?.enabled === true,
        cooldownMinutes: cfg.autoShift?.cooldownMinutes ?? 30,
        maxPerRound: cfg.autoShift?.maxPerRound ?? 3,
        lastRun: lastAutoShiftAt,
        cooldowns: [...shiftCooldowns.entries()].map(([sessionId, rec]) => ({ sessionId, at: rec.at, to: rec.to }))
      },
      throttle: throttleStatus(),
      /* 0.12.0：统一状态视图 + 被动样本（设置页展示「实测 TTFT / 成功率」） */
      states: (() => {
        const keys = health.trackedKeys();
        const rows = [];
        for (const key of keys) {
          const i = key.indexOf("\u0000");
          const provider = key.slice(0, i);
          const model = key.slice(i + 1);
          const st = health.stateOf(provider, model);
          if (st.state === "unknown") continue;
          rows.push({ provider, model, ...st });
        }
        rows.sort((a, b) => String(a.state).localeCompare(String(b.state)) || String(a.provider).localeCompare(String(b.provider)));
        return rows.slice(0, 40);
      })(),
      samples: health.samplesSnapshot().slice(0, 40).map(([key, s]) => {
        const i = key.indexOf("\u0000");
        return {
          provider: key.slice(0, i),
          model: key.slice(i + 1),
          medianTtftMs: health.medianOf(s.ttft),
          ok: s.ok,
          fail: s.fail,
          fails: s.fails,
          lastAt: s.lastAt
        };
      }),
      paths: { dataDir, configFile },
      logs: logLines.slice(-12)
    };
  }

  function registerRoutes() {
    const webServer = safeGet("webServer");
    if (!webServer || typeof webServer.register !== "function") {
      log("宿主没有 webServer.register，设置页的数据接口没挂上（插件本身照常跑）");
      return;
    }

    const routes = [
      [
        "/status",
        async (req, res) => {
          if (req.method !== "GET") return send(res, 405, { ok: false, error: "只接受 GET" });
          return send(res, 200, buildStatus());
        },
      ],
      [
        "/models",
        async (req, res) => {
          if (req.method !== "GET") return send(res, 405, { ok: false, error: "只接受 GET" });
          const rows = await Promise.all(
            selector.knownProviders().map(async (provider) => {
              const { ok, ids } = await selector.providerModels(provider);
              return { provider, ok, models: ids };
            })
          );
          return send(res, 200, { ok: true, providers: rows });
        },
      ],
      [
        "/latency",
        async (req, res) => {
          if (req.method !== "GET") return send(res, 405, { ok: false, error: "只接受 GET" });
          return send(res, 200, { ok: true, latency: latencyStatus(), config: configToJson(getCfg()).latency });
        },
      ],
      [
        "/probe",
        async (req, res) => {
          if (req.method !== "POST") return send(res, 405, { ok: false, error: "只接受 POST" }, { allow: "POST" });
          let started;
          try {
            started = await runLatencyProbe("manual");
          } catch (err) {
            warn(`手动延迟探测失败：${err?.message ?? err}`);
            return send(res, 200, { ok: false, error: String(err?.message ?? err), latency: latencyStatus() });
          }
          return send(res, 200, {
            ok: true,
            started,
            note: started ? null : "上一轮探测还在跑，先等它出结果（卡片状态是「测着呢…」）",
            latency: latencyStatus(),
            config: configToJson(getCfg()).latency,
          });
        },
      ],
      [
        "/config",
        async (req, res) => {
          if (req.method === "GET") {
            return send(res, 200, { ok: true, effective: configToJson(getCfg(true)), overrides: loadOverrides() });
          }
          if (req.method !== "POST") {
            return send(res, 405, { ok: false, error: "只接受 GET / POST" }, { allow: "GET, POST" });
          }
          let patch = {};
          let rawBody = "";
          try {
            rawBody = await readBody(req);
            patch = JSON.parse(rawBody || "{}");
          } catch (err) {
            const wrapped = new Error(err?.statusCode === 413 ? err.message : "正文不是 JSON");
            wrapped.statusCode = err?.statusCode ?? 400;
            throw wrapped;
          }
          if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
            const err = new Error("正文要是一个对象");
            err.statusCode = 400;
            throw err;
          }
          /* 回到补丁默认（设置页「全部还原」）：清空覆盖层文件内容，而不是逐键发 null
           * ——逐键发 null 时 contentFallback 的 null 语义是「关闭兜底」，两种意图会打架。 */
          /* 2026-12-09 审查：空补丁 = 什么都没改——原实现会照写一遍覆盖层文件并记一条
           * 「设置页改了配置」的误导日志。直接原样回当前状态，不碰盘。 */
          if (Object.keys(patch).length === 0) {
            return send(res, 200, {
              ok: true,
              accepted: [],
              rejected: [],
              effective: configToJson(getCfg(true)),
              overrides: loadOverrides()
            });
          }
          if (patch.reset === true) {
            await atomicWriteJson(configFile, {});
            getCfg(true);
            log("设置页清空了覆盖层（全部回落补丁默认）");
            return send(res, 200, { ok: true, accepted: ["reset"], rejected: [], effective: configToJson(getCfg(true)), overrides: {} });
          }
          const result = applyConfigPatch(loadOverrides(), patch);
          if (result.ok) {
            await atomicWriteJson(configFile, result.overrides);
            getCfg(true); // 改完立刻重读，最多 2 秒缓存不算事
            log(`设置页改了配置：${result.accepted.join("、") || "（清了覆盖层）"}`);
          }
          return send(res, result.ok ? 200 : 400, {
            ok: result.ok,
            accepted: result.accepted,
            rejected: result.rejected,
            effective: configToJson(getCfg(true)),
            overrides: result.overrides
          });
        },
      ],
    ];

    ctx.effect(() => {
      const disposers = [];
      for (const [path, handler] of routes) {
        try {
          const d = webServer.register({ kind: "prefix", path: `/dsh-model-failover${path}`, handler: guarded(handler) });
          if (typeof d === "function") disposers.push(d);
          else if (d && typeof d.dispose === "function") disposers.push(() => d.dispose());
        } catch (err) {
          log(`路由注册失败 ${path}：${String(err?.message ?? err).slice(0, 160)}`);
        }
      }
      log(
        disposers.length
          ? `设置页数据接口已挂上：${routes.map(([p]) => `/dsh-model-failover${p}`).join("、")}（${disposers.length} 条）`
          : "设置页数据接口一条都没挂上"
      );
      return () => {
        for (const d of disposers) {
          try {
            d();
          } catch {
            /* ignore */
          }
        }
      };
    }, "dsh-model-failover: routes");
  }

  registerRoutes();

  const cfg0 = getCfg(true);
  log(
    `挂上了：v${VERSION}；数据目录=${dataDir}；ignore=[${[...cfg0.ignoreCodes].join(",")}] ` +
      `maxSwitches=${cfg0.maxSwitches} cooldown=${cfg0.cooldownMinutes}min breaker=${cfg0.breakerMinutes}min ` +
      `autoChain=${cfg0.autoChain} chain=${cfg0.chain.length} 条 ` +
      `contentFallback=${cfg0.contentFallback ? routeLabel(cfg0.contentFallback) : "off"}；` +
      `覆盖层=${Object.keys(loadOverrides()).length} 键`
  );
}
