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

export const name = "dsh-model-failover";
export const inject = ["llm", "webServer", "connection", "sessions", "sessionController", "agents"];

const VERSION = "0.13.0"; /* 0.11.0：阶梯熔断（2min→10min→1h→1天，成功一次清零）+ 429 冷却中不代发「继续」+ 巡检把限流中的路由也当坏路线。0.10.0：请求节流——llm/stream 入口滑动窗口 RPM 限流（默认 40 次/60 秒），窗口满排队等滑出再发；0.9.1：429 限流感知 + 双切修复。0.9.0：延迟优先候选。0.8.0：延迟巡检自动切换。0.7.0：延迟探测。0.6.2：async 原子写 / 会话表 20 条 / 空 POST 不落盘 */

/** 失败分类 → 冷却矩阵（0.12.0）。不同 kind 的可操作语义完全不同：
 *  - rpm：分钟窗口调用数超限，短冷却，切到别的 key 有活路；
 *  - tpm：token 预算超限，中冷却（大上下文会话常见）；
 *  - account：402/余额/quota 类账户级问题，长冷却，**整组 provider 一起标**；
 *  - concurrency：并发超限，中冷却；
 *  - server/timeout：端点不稳，短冷却；
 *  - auth：key 失效，长冷却并提示人工处理。 */
const FAILURE_COOLDOWN_MINUTES = Object.freeze({
  rpm: 2,
  tpm: 10,
  account: 30,
  concurrency: 10,
  server: 2,
  timeout: 2,
  auth: 60,
  other: 2
});

/**
 * 把一次失败拆成可操作的 kind（不只看 429 字面量）。
 * @param {Record<string, unknown>} failure
 * @returns {{ kind: string, retryAfterMs: number }}
 */
export function classifyFailure(failure) {
  const status = Number(failure?.status);
  const code = String(failure?.code ?? "").toUpperCase();
  const msg = String(failure?.message ?? "");
  const retryAfterMs = Number(failure?.providerRetryAfterMs) > 0 ? Number(failure.providerRetryAfterMs) : 0;
  if (status === 402 || /ACCOUNT_QUOTA|INSUFFICIENT_BALANCE|BALANCE|余额/i.test(`${code} ${msg}`)) {
    return { kind: "account", retryAfterMs };
  }
  const isRate = status === 429 || /RATE_LIMIT|TOO_MANY/i.test(code) || /too many requests|rate.?limit|429/i.test(msg);
  if (isRate) {
    if (/tpm|token/i.test(`${code} ${msg}`) && /per.?minute|tokens per|TPM/i.test(msg)) return { kind: "tpm", retryAfterMs };
    if (/concurren|parallel|simultaneous/i.test(msg)) return { kind: "concurrency", retryAfterMs };
    return { kind: "rpm", retryAfterMs };
  }
  if (status === 401 || status === 403 || /AUTH|CREDENTIAL|PERMISSION|FORBIDDEN/i.test(code)) return { kind: "auth", retryAfterMs };
  if (status >= 500 || /SERVER|INTERNAL|BAD_GATEWAY|UNAVAILABLE/i.test(code)) return { kind: "server", retryAfterMs };
  if (status === 408 || /TIMEOUT|ETIMEDOUT|ECONNRESET/i.test(`${code} ${msg}`)) return { kind: "timeout", retryAfterMs };
  return { kind: "other", retryAfterMs };
}

/** 永不切换的失败码：这些失败换模型救不了，或者不该由我们替用户做主。 */
const DEFAULT_IGNORE_CODES = Object.freeze([
  "ABORTED" /* 用户主动中止，绝不能替他重试 */,
  "CONTEXT_WINDOW_EXCEEDED" /* 上下文超限，换同量级模型救不了 */,
  "INVALID_REQUEST" /* 请求本身坏了，换谁都会再坏一次 */,
  "IMAGE_OFFLOAD_REQUIRED" /* 需要图片卸载，不是 provider 的错 */
]);

const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 60_000;
/** 覆盖层重读间隔：设置页改完最多等这么久生效 */
const CFG_REFRESH_MS = 2_000;
/** 最多记着的 agent 状态条数（内存防涨） */
const AGENT_CAP = 120;
/** providerRetryAfterMs 扩延熔断的封顶（防一个离谱值把候选钉死几小时） */
const BREAKER_EXTEND_CAP_MS = 30 * 60_000;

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
/**
 * 内容审查类失败（422 / content safety screening）：这类失败是"这段内容在
 * 这个端点上不让过"，换同批免费中转多半还是不让过，链里一个个试纯属浪费
 * 回合。识别出来后直接走 contentFallback（默认官方 deepseek-account）。
 * @param {Record<string, unknown>} failure
 * @returns {boolean}
 */
export function isContentScreeningFailure(failure) {
  const msg = String(failure?.message ?? "");
  const code = String(failure?.code ?? "");
  if (code === "PI_AI_ERROR" && /content.?safety|screening/i.test(msg)) return true;
  /* 2026-12-09 放宽：HTTP 422 在语义上就是「请求内容不被接受」，NIM 各家换了文案
   * （中文/纯 JSON/带 request id）时不能因为措辞变了就放弃救援。status 由 pi-ai 的
   * 失败对象带出来，比猜文案可靠。 */
  if (Number(failure?.status) === 422) return true;
  if (/\b(?:status(?:Code)?|HTTP)\D{0,4}422\b/i.test(msg)) return true;
  return /^\s*422\b/.test(msg) || /\b422\b[\s\S]{0,20}(?:rejected|safety|screening)/i.test(msg);
}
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
     * 独立账户」）。写法：providerGroups: [["nvidia","nvida"],["nvidia3"]] */
    providerGroups: (() => {
      const groupOf = new Map();
      asArray(raw.providerGroups).filter(Array.isArray).forEach((arr, i) => {
        for (const p of arr) if (typeof p === "string" && p) groupOf.set(p, `g${i}`);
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
        bump(key, "要 [ [\"a\",\"b\"], [\"c\"] ] 这种分组列表");
        continue;
      }
      const groups = value.filter(Array.isArray).map((arr) => arr.filter((p) => typeof p === "string" && p));
      if (value.filter(Array.isArray).length !== value.length) {
        bump(key, "每一项都必须是 provider 名数组");
        continue;
      }
      out[key] = groups.filter((arr) => arr.length > 0);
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
  const modelCache = new Map();
  /** 最近切换记录（新的在前，最多 30 条） */
  const recent = [];
  let switchesTotal = 0;
  /** `${provider}\u0000${model}` -> { until, code, at } 跨回合熔断：歇着的候选不进轮 */
  const breakers = new Map();
  const pairKey = (provider, model) => `${provider}\u0000${model}`;
  /** 最近真实请求撞过限流（429/RATE_LIMIT/QUOTA）的端点 -> until(ms)。与熔断分开记：
   *  延迟探测是 1 token 的小请求，永远撞不到真实请求的配额墙——探测再绿的端点，
   *  只要刚被 429 过就不该再被延迟排序推上来（0.9.1 实测教训：nvidia6 探测 409ms
   *  健康、真实请求连续 429，插件按延迟优先把它切成了首选）。 */
  const rateLimitedUntil = new Map();
  /** 0.12.0 被动样本：每个端点最近 20 次真实请求的 TTFT（毫秒）。探测是 20 tokens 的
   *  小请求，真实 TTFT 才是用户体感的延迟——调度排序优先用它，探测数据兜底。 */
  const routeSamples = new Map(); // key -> { ttft: number[], ok, fail, fails, lastAt }
  const SAMPLE_WINDOW = 20;

  function sampleOf(provider, model) {
    const key = pairKey(provider, model);
    let s = routeSamples.get(key);
    if (!s) {
      s = { ttft: [], ok: 0, fail: 0, fails: 0, lastAt: 0 };
      routeSamples.set(key, s);
      if (routeSamples.size > 400) {
        const oldest = routeSamples.keys().next().value;
        if (oldest !== undefined) routeSamples.delete(oldest);
      }
    }
    return s;
  }

  function recordSample(provider, model, { ok, ttftMs }) {
    if (!provider || !model) return;
    const s = sampleOf(provider, model);
    if (ok) {
      s.ok += 1;
      s.fails = 0;
      if (Number.isFinite(ttftMs) && ttftMs >= 0) {
        s.ttft.push(ttftMs);
        if (s.ttft.length > SAMPLE_WINDOW) s.ttft.shift();
      }
    } else {
      s.fail += 1;
      s.fails += 1;
    }
    s.lastAt = Date.now();
  }

  function medianOf(arr) {
    if (!arr.length) return null;
    const x = [...arr].sort((a, b) => a - b);
    const m = Math.floor(x.length / 2);
    return x.length % 2 ? x[m] : Math.round((x[m - 1] + x[m]) / 2);
  }

  /** 0.12.0 统一状态视图（实时计算，不改存储）：调度与设置页共用一套状态词。
   *  open：熔断未到期；rate_limited：429 窗口内；half_open：熔断过期、等一次成功确认；
   *  degraded：连续失败 ≥2 但还有成功样本；healthy：有样本且未见异常；unknown：零样本。 */
  function stateOf(provider, model) {
    const key = pairKey(provider, model);
    const now = Date.now();
    const bk = breakers.get(key);
    const rl = rateLimitedUntil.get(key);
    if (bk && now < bk.until) {
      return { state: rl && now < rl ? "rate_limited" : "open", until: bk.until, hits: bk.hits ?? 0, kind: bk.kind ?? null };
    }
    if (rl && now < rl) return { state: "rate_limited", until: rl, hits: bk?.hits ?? 0, kind: bk?.kind ?? "rpm" };
    if (bk && (bk.hits ?? 0) > 0) return { state: "half_open", until: 0, hits: bk.hits, kind: bk.kind ?? null };
    const s = routeSamples.get(key);
    if (s && s.fails >= 2) return { state: "degraded", until: 0, hits: 0, kind: null };
    if (s && (s.ok > 0 || s.fail > 0)) return { state: "healthy", until: 0, hits: 0, kind: null };
    return { state: "unknown", until: 0, hits: 0, kind: null };
  }

  /* NVIDIA 免费层的惩罚是阶梯式的：分钟窗口内的 429 约 90s 恢复，但连续命中会在
   * 滚动 24 小时窗口上累计升级（2min → 10min → 1h → 1 天），一次成功请求才清零。
   * 固定 5 分钟熔断等于每 5 分钟回去撞一次、把上游阶梯越撞越高——这里跟它对齐：
   * 同一端点连续失败递增冷却（以 breakerMinutes 为下限），成功一次清零。 */
  const BREAKER_LADDER_MINUTES = Object.freeze([2, 10, 60, 1440]);

  /** provider → 额度组键：配了 providerGroups 用组名，否则每个 provider 自成一組。 */
  function groupKeyOf(provider, cfg) {
    if (!cfg?.providerGroups || cfg.providerGroups.size === 0) return `p:${provider}`;
    return cfg.providerGroups.get(provider) ?? `p:${provider}`;
  }
  /** 组内全部 provider（account 级失败要整组标记）。 */
  function groupMembersOf(provider, cfg) {
    if (!cfg?.providerGroups || cfg.providerGroups.size === 0) return [provider];
    const g = cfg.providerGroups.get(provider);
    if (!g) return [provider];
    return [...cfg.providerGroups].filter(([, gg]) => gg === g).map(([p]) => p);
  }

  /** 记一笔熔断：失败先分类（0.12.0），冷却 = max(breakerMinutes, kind 基线, 阶梯)；
   *  account 级失败整组标记（同账户的兄弟 provider 一起歇）；provider 带 retryAfter 就按它扩延。 */
  function recordBreaker(provider, model, code, failure, breakerMinutes, cfg) {
    if (!provider || !model) return;
    const now = Date.now();
    const wait = Number(failure?.providerRetryAfterMs ?? 0);
    const extend = Number.isFinite(wait) && wait > 0 ? Math.min(wait, BREAKER_EXTEND_CAP_MS) : 0;
    const { kind } = classifyFailure({ code, status: failure?.status, message: failure?.message });
    const kindBaseMs = (FAILURE_COOLDOWN_MINUTES[kind] ?? 2) * 60_000;
    const targets = kind === "account" ? groupMembersOf(provider, cfg) : [provider];
    for (const p of targets) {
      const key = pairKey(p, model);
      const prev = breakers.get(key);
      const hits = (prev?.hits ?? 0) + 1;
      const ladder = BREAKER_LADDER_MINUTES[Math.min(hits - 1, BREAKER_LADDER_MINUTES.length - 1)];
      const floorMs = breakerMinutes > 0 ? breakerMinutes * 60_000 : 0;
      const until = Math.max(now + floorMs, now + kindBaseMs, now + ladder * 60_000, now + extend);
      breakers.set(key, {
        at: new Date().toISOString(),
        code: String(code ?? ""),
        kind,
        until,
        hits
      });
      if (breakers.size > 400) {
        const oldest = breakers.keys().next().value;
        if (oldest !== undefined) breakers.delete(oldest);
      }
      /* 限流单独记一笔（窗口至少 5 分钟）：熔断只管「别赌这个端点」，限流还要管
       * 「延迟探测结果不可信」——两个语义不能混。分类后限流类一并覆盖。 */
      if (kind === "rpm" || kind === "tpm" || kind === "account" || kind === "concurrency" ||
          /RATE_LIMIT|QUOTA|TOO_MANY|429/i.test(String(code ?? ""))) {
        rateLimitedUntil.set(key, Math.max(until, now + 5 * 60_000));
        if (rateLimitedUntil.size > 400) {
          const oldest = rateLimitedUntil.keys().next().value;
          if (oldest !== undefined) rateLimitedUntil.delete(oldest);
        }
      }
    }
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

  function knownProviders() {
    try {
      const list = ctx.llm.listProviders();
      return (Array.isArray(list) ? list : [])
        .map((p) => p?.id ?? p?.provider ?? p?.name)
        .filter((id) => typeof id === "string" && id);
    } catch {
      return [];
    }
  }

  async function providerModels(provider) {
    const now = Date.now();
    const hit = modelCache.get(provider);
    if (hit && now - hit.at < (hit.ok ? MODEL_CACHE_OK_MS : MODEL_CACHE_FAIL_MS)) return hit;
    let out = { at: now, ok: false, ids: [] };
    try {
      /* 3 秒超时（2026-12-05 审查建议）：一个挂死的 provider 目录请求会把
       * request-error 救援瀑布和 /models 设置页一起拖住——宁可当它没模型。 */
      let timer;
      const models = await Promise.race([
        ctx.llm.listModels(provider),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("listModels 超时")), 3000);
        }),
      ]).finally(() => clearTimeout(timer));
      out = {
        at: now,
        ok: true,
        ids: (Array.isArray(models) ? models : []).map((m) => m?.id).filter((id) => typeof id === "string")
      };
    } catch {
      /* 目录拿不到就当这个 provider 不参与 autoChain */
    }
    modelCache.set(provider, out);
    return out;
  }

  /**
   * 挑下一个候选：链优先，autoChain 兜底。跳过本回合已试败的（tried）、
   * 整组排除的、当前这条；熔断没到期的也跳过——但全都歇着时挑第一个歇着的
   * 赌一把（留端点恢复机会），总好过直接放弃。
   */
  async function pickCandidate(st, from, cfg, opts = {}) {
    const sameModelOnly = opts.sameModelOnly === true; // 内容筛救援用：只挑「同一个模型换 provider」——换 key 后剥了图的请求有活路，换模型就不教而诛
    const now = Date.now();
    /** 熔断/限流中的候选：全都歇着时从这里挑「最早解除」的赌一把（0.9.1：原来只挑
     *  第一个进熔断的 = 永远赌链首，链首在 429 风暴里是最先被烧穿的那个）。 */
    const breakerFallbacks = [];
    const eligible = (cand, why) => {
      if (st.tried.has(routeKey(cand))) return false;
      if (cfg.excludeProviders.has(cand.provider)) return false;
      const bk = breakers.get(pairKey(cand.provider, cand.model));
      if (bk && now < bk.until) {
        breakerFallbacks.push({ ...cand, why, breakerUntil: bk.until, breakerCode: bk.code });
        return false;
      }
      const rl = rateLimitedUntil.get(pairKey(cand.provider, cand.model));
      if (rl && now < rl) {
        breakerFallbacks.push({ ...cand, why, breakerUntil: rl, breakerCode: "RATE_LIMIT" });
        return false;
      }
      return true;
    };
    /* 有近期探测数据时，失败切换优先选择实测健康且 TTFB 最低的路线；
     * 没测过/数据过期时保留用户手动配置的链顺序。失败探测结果排在未知项后，
     * 但不永久封杀（真实请求仍可验证恢复）。 */
    const freshnessMs = 30 * 60_000;
    const latencyRank = (cand) => {
      const cellKey = `${cand.provider}\u0000${cand.model ?? ""}`;
      /* 最近真实请求撞过 429 的端点：探测再绿也不可信——探测是 1 token 的小请求，
       * 撞不到真实请求的配额墙。排到 rank 2，与探测失败同等对待。 */
      const rl = rateLimitedUntil.get(cellKey);
      if (rl && Date.now() < rl) return { rank: 2, ms: Number.MAX_SAFE_INTEGER };
      /* 0.12.0：真实请求的 TTFT 中位数优先（样本 ≥3），探测数据兜底——体感延迟
       * 以真实调用为准，探测只补「没跑过的新端点」。 */
      const sample = routeSamples.get(cellKey);
      const passive = sample && sample.ttft.length >= 3 ? medianOf(sample.ttft) : null;
      if (passive !== null) return { rank: 0, ms: passive };
      const row = latencyRows?.get(cellKey);
      if (!row || !row.at || Date.now() - Date.parse(row.at) > freshnessMs) return { rank: 1, ms: Number.MAX_SAFE_INTEGER };
      if (row.ok === true && Number.isFinite(row.ms)) return { rank: 0, ms: row.ms };
      return { rank: 2, ms: Number.MAX_SAFE_INTEGER };
    };
    const chainCandidates = [];
    for (let i = 0; i < cfg.chain.length; i += 1) {
      const cand = cfg.chain[i];
      if (cand.provider === from.provider && cand.model === from.model) continue;
      if (sameModelOnly && cand.model !== from.model) continue;
      if (!eligible(cand, "chain")) continue;
      const latency = latencyRank(cand);
      chainCandidates.push({ ...cand, why: "chain", _latencyRank: latency.rank, _latencyMs: latency.ms, _order: i });
    }
    chainCandidates.sort((a, b) => a._latencyRank - b._latencyRank || a._latencyMs - b._latencyMs || a._order - b._order);
    if (chainCandidates.length) {
      const { _latencyRank, _latencyMs, _order, ...chosen } = chainCandidates[0];
      return chosen;
    }
    if (cfg.autoChain) {
      /* 目录并行拉取（2026-12-05 审查建议）：逐 provider 串行 await 会让一个慢端点
       * 拖住整个救援瀑布——先并行把所有目录要回来再按序挑。 */
      const providers = knownProviders().filter((p) => p !== from.provider && !cfg.excludeProviders.has(p));
      const modelLists = await Promise.all(providers.map((p) => providerModels(p)));
      const sameModelCandidates = [];
      for (let i = 0; i < providers.length; i++) {
        const { ok, ids } = modelLists[i];
        if (!ok || !from.model || !ids.includes(from.model)) continue;
        const cand = { provider: providers[i], model: from.model };
        if (!eligible(cand, "same-model")) continue;
        const latency = latencyRank(cand);
        sameModelCandidates.push({ ...cand, why: "same-model", _latencyRank: latency.rank, _latencyMs: latency.ms, _order: i });
      }
      sameModelCandidates.sort((a, b) => a._latencyRank - b._latencyRank || a._latencyMs - b._latencyMs || a._order - b._order);
      if (sameModelCandidates.length) {
        const { _latencyRank, _latencyMs, _order, ...chosen } = sameModelCandidates[0];
        return chosen;
      }
    }
    if (breakerFallbacks.length) {
      /* 内容筛救援不赌熔断中的源：连续 422 的回合再撞一个刚打过的端点只会体验更差，
       * 直接交给 contentFallback 终点兜底（普通失败仍赌——端点可能自己好了）。 */
      if (sameModelOnly) return undefined;
      /* 全都歇着时：链里的候选优先（尊重用户勾选的备选），链内再挑「最早解除」的——
       * 429 风暴里链首往往是最早被烧穿的那个，再赌它等于原地打转；autoChain 找到的
       * 同模型源只在链里一个都没有时才垫底。 */
      const pick = breakerFallbacks.sort((a, b) => {
        const ca = a.why === "chain" ? 0 : 1;
        const cb = b.why === "chain" ? 0 : 1;
        return ca - cb || a.breakerUntil - b.breakerUntil;
      })[0];
      log(
        `${routeLabel(pick)} 还在熔断/限流里（${pick.breakerCode}，歇到 ` +
          `${new Date(pick.breakerUntil).toLocaleTimeString()}），但没有活着的备选，赌一把照试`
      );
      return pick;
    }
    return undefined;
  }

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
        if (o2 && routeKey(o2) !== routeKey(route)) {
          log(`上游把路由换成 ${routeLabel(route)}，放弃已选备选 ${routeLabel(o2)}`);
          st.override = undefined;
          st.tried = new Set();
          st.switches = 0;
        }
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
      const from =
        st.baseRoute && st.baseRoute.provider === provider
          ? st.baseRoute
          : { provider, model: st.baseRoute?.model };
      recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes, cfg);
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
      const timeoutKind = classifyFailure(failure).kind;
      if (!screening && timeoutKind === "timeout" && !st.offloadRetried) {
        if (cfg.contentRescue?.enabled !== false && cfg.imageOffload?.enabled) {
          let removed = 0;
          try {
            removed = tryOffloadImagesForAgent(ctx, agent, cfg.imageOffload, sessionId);
          } catch (imageError) {
            warn(`超时救援剥图失败（${imageError?.message ?? imageError}），跳过自动重试`);
          }
          if (removed > 0) {
            st.offloadRetried = true;
            breakers.delete(pairKey(from.provider, from.model)); // 剥图能解的话端点本身没坏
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
            breakers.delete(pairKey(from.provider, from.model)); // 剥图解决了，端点本身没坏，别让它白歇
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
      /* 故障发生时补齐缺失/过期的备选延迟数据，再作选择。探测仅覆盖用户明确配置的
       * chain/兜底，不扫描全 provider；每条 call 探测最多 1 token。新鲜数据复用 30 分钟，
       * 避免每次失败都产生探测成本。若另一个会话正在探测，则使用现有缓存与链顺序。 */
      const now = Date.now();
      const configuredLatencyTargets = [...cfg.chain, ...(cfg.contentFallback ? [cfg.contentFallback] : [])];
      const needsLatencyRefresh = configuredLatencyTargets.some((entry) => {
        const row = latencyRows.get(`${entry.provider}\u0000${entry.model ?? ""}`);
        return !row || !row.at || now - Date.parse(row.at) > 30 * 60_000;
      });
      if (needsLatencyRefresh && !latencyRunning && configuredLatencyTargets.length) {
        try {
          /* evaluateAutoShift:false —— 这里只补数据；巡检自动切换在失败处理中途
           * 抢切会和下面的 pickCandidate 双切换（0.9.1 修）。 */
          await runLatencyProbe("failover", { evaluateAutoShift: false });
        } catch (probeError) {
          warn(`故障切换前延迟探测失败，回退配置顺序：${probeError?.message ?? probeError}`);
        }
      }
      const cand = await pickCandidate(st, from, cfg);
      const chosen = cand && routeKey(cand) === routeKey(from) ? undefined : cand;
      if (!chosen) {
        log(`${routeLabel(from)} 失败（${code}${failure?.status ? `，HTTP ${failure.status}` : ""}），没有可用备选（或挑中的就是它自己），不切换`);
        return downstream;
      }
      st.tried.add(routeKey(chosen));
      /* 2026-12-09：真机通道是 sessionController.selectModel()，宿主没有 agent.model.select
       * （旧写法一直空转——这是几十次 422 一次切换都没落下的根因）。 */
      const switchResult = await selectRoute(sessionId, agent, chosen);
      if (switchResult.ok) {
        const actual = switchResult.selected ?? chosen; // 宿主归一化后的真实路由
        st.currentRoute = { provider: actual.provider, model: actual.model };
        st.override = { provider: actual.provider, model: actual.model, since: Date.now() };
        st.switches += 1;
        switchesTotal += 1;
        const whyLabel = chosen.why === "chain" ? "配置链" : "同模型换源";
        const { kind: failKind } = classifyFailure(failure);
        const passiveMs = (() => {
          const s = routeSamples.get(`${actual.provider}\u0000${actual.model ?? ""}`);
          return s && s.ttft.length >= 3 ? medianOf(s.ttft) : null;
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
      } else {
        warn(
          `${routeLabel(from)} 失败（${code}），备选 ${routeLabel(chosen)} 没能写进会话（${switchResult.why}）；` +
            `请手动在模型选择里切换`
        );
      }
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
  function selectRoute(sessionId, agent, selection, timeoutMs = 2500) {
    const controller = safeGet("sessionController");
    if (controller && typeof controller.selectModel === "function" && sessionId) {
      /* 宿主 selectModel 内部会 listModels/resolveCallConfig，都没接 signal：
       * 一个挂死的端点能把调用方永久钉住（request-error 里 await 它时连「停止」都解不开，
       * 因为 agent-loop 的 throwIfAborted 在 waterfall 之后才跑）。这里加硬超时：
       * 超时按「没切成功」处理——它只影响下一回合的持久选择，不必在本 step 内完成。 */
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

  /* 插件卸载时把还没跑的救援定时器清掉：宿主已经卸了我们，就别再去动会话状态。 */
  ctx.effect(() => () => {
    disposed = true;
    for (const timer of pendingRescueTimers) clearTimeout(timer);
    pendingRescueTimers.clear();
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
    const { kind } = classifyFailure(failure);
    if (!["rpm", "tpm", "account", "concurrency", "server", "timeout"].includes(kind)) return;
    const sessionId = session?.id;
    if (!sessionId) return;
    const agentsSvc = safeGet("agents");
    const agent = agentsSvc && typeof agentsSvc.get === "function" ? agentsSvc.get(sessionId) : null;
    const st = stateFor(agent?.id ?? sessionId, turn);
    if (!st.override) {
      log(`会话 ${String(sessionId).slice(0, 14)}… ${kind} 失败，但没有可切的路由，不自动续跑`);
      return;
    }
    if (routeRateCooling(st.override.provider, st.override.model)) {
      log(`会话 ${String(sessionId).slice(0, 14)}… 失败后已切到 ${routeLabel(st.override)}，但新路由在 429 冷却里，不自动续跑`);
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
    rec.turn = turn;
    rec.count += 1;
    failoverContinues.set(sessionId, rec);
    capMap(failoverContinues, 200);
    /* turn/end 是在 loop 的 finally 里 append 的：等一拍再代发（与 422 救援同款）。 */
    const timer = setTimeout(() => {
      pendingRescueTimers.delete(timer);
      if (disposed) return;
      const text = cfg.autoContinue?.promptText ?? "继续";
      warn(
        `会话 ${String(sessionId).slice(0, 14)}… ${kind} 失败，已切到 ${routeLabel(st.override)}，自动代发「继续」接着跑（${rec.count}/${maxContinues}）`
      );
      queueContinue(sessionId, `failover-${turn}-${rec.count}`, text, () => {
        rec.count = Math.max(0, rec.count - 1);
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
        breakers.delete(pairKey(from.provider, from.model)); // 剥图就能过，端点本身没坏
        if (routeRateCooling(from.provider, from.model)) {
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
      const alt = await pickCandidate({ ...st, tried }, from, cfg, { sameModelOnly: true });
      let next = alt ? { ...alt, why: "content-rescue-same-model" } : null;
      if (!next && !fallbackTried && cfg.contentFallback) {
        next = { ...cfg.contentFallback, why: "content-rescue-fallback" };
        fallbackTried = true;
      }
      if (!next) break;
      if (routeKey(next) === routeKey(from)) {
        /* 挑中的就是当前这条（例如兜底就是自己）：这一档没意义，若还有下一档就继续 */
        if (next.why === "content-rescue-fallback") break;
        continue;
      }
      if (attempts.some((a) => routeKey(a) === routeKey(next))) break;
      attempts.push(next);
      switchResult = await selectRoute(sessionId, agent, next);
      if (disposed) return; // 飞行中卸载：别再往下写
      if (switchResult.ok) {
        cand = next;
        break;
      }
      /* 超时 = 未决：宿主那边可能还在按序写 selection（按 agent 串行），
       * 再试下一个会写出第二条互相打架的选择，宁可停手等下一回合。 */
      if (/没确认切换|没在 \d+ms 内/.test(String(switchResult.why ?? ""))) break;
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
    recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes, cfg);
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
        return;
      }
      if (reason.kind === "aborted") {
        continuesBySession.delete(sessionId);
        screeningRescue.delete(sessionId); // 用户按了停止 = 救援链到此为止，别让旧计数活在几小时后
        return;
      }
      if (reason.kind === "error") {
        continuesBySession.delete(sessionId);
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
      if (headerCfg?.provider && routeRateCooling(headerCfg.provider, headerCfg.model)) {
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

  function breakerRows() {
    const now = Date.now();
    const alive = [];
    for (const [key, bk] of breakers) {
      /* 0.12.0：过期的熔断记录不再删除——保留 hits 供状态机判定 half_open 与阶梯
       * 递增（删掉就等于重置阶梯，下轮又要从 2 分钟重新爬）。只过滤展示。 */
      if (now >= bk.until) continue;
      const i = key.indexOf("\u0000");
      alive.push({
        provider: key.slice(0, i),
        model: key.slice(i + 1),
        code: bk.code,
        at: bk.at,
        hits: bk.hits ?? 0,
        restMs: bk.until - now
      });
    }
    /* 先全量排序再截前 10（原来先 break 再排序 = 展示的是插入序前 10，不是最久的 10） */
    alive.sort((x, y) => y.restMs - x.restMs);
    return alive.slice(0, 10);
  }

  // ---------------------------------------------------------------- 延迟探测（0.7.0）
  /* 对「已配置的模型」逐条测延迟，给「该把哪条备选放在链前面」提供数据：
   *  - 目标 = 配置链 + 内容筛兜底（去重）；两者都空且 autoChain 开着时，
   *    退而求其次测每个认识的 provider 的目录（catalog 目标，无模型粒度）。
   *  - call 模式（默认）发 maxTokens=1 的最小真实请求，取「第一个流 chunk」的耗时
   *    （TTFB）：整条链路（认证 → 模型校验 → 上游推理起流）都走了一遍，链路任何一环
   *    坏了都直接反映为探测失败——这正是故障转移要的信号。每条目标成本约 1 个 token。
   *  - catalog 模式只测 listModels 的 RTT：零 token 成本，但只有 provider 粒度，
   *    且可能撞上适配器自己的目录缓存而偏小（仅供「这条线还通着」参考）。
   *  - 探测结果参与失败后的候选排序：30 分钟内健康结果按 TTFB 从低到高优先；
   *    没有新鲜数据时保留用户配置顺序。主动巡检仍只切当前路线探测不通的会话。 */
  const latencyRows = new Map(); // `${provider}\u0000${model ?? ""}` -> { provider, model, mode, ok, ms, error, at }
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
      for (const p of knownProviders()) push(p, null);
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

  /** call 模式：maxTokens=1 的最小真实请求，第一个 chunk（或流干净结束）即停表。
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
      });
      const t0 = Date.now();
      for await (const chunk of stream) {
        /* finish error/aborted 是流内终局（422 那类也会走这里）——不算通 */
        if (chunk?.type === "finish" && chunk.reason?.kind === "error") {
          const f = chunk.reason.failure;
          return { ok: false, error: `上游报错（${f?.code ?? "?"}）：${String(f?.message ?? "unknown").slice(0, 200)}` };
        }
        if (chunk?.type === "finish" && chunk.reason?.kind === "aborted") {
          return { ok: false, error: "请求被中止" };
        }
        return { ok: true, ms: Date.now() - t0 };
      }
      /* 流干净地结束、一个 chunk 都没有：链路本身通了（空响应是另一回事） */
      return { ok: true, ms: Date.now() - t0 };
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
      const cooling = routeRateCooling(from.provider, from.model);
      if (cur.ok && !cooling) {
        skipped.healthy += 1;
        continue;
      }
      const chosen = rows
        .filter((r) => r.ok && r.model && !(r.provider === from.provider && r.model === from.model))
        .filter((r) => !cfg.excludeProviders.has(r.provider))
        .filter((r) => {
          const bk = breakers.get(pairKey(r.provider, r.model));
          return !bk || now >= bk.until;
        })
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

  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 申请一个发送许可：窗口内已有 rpm 次就等窗口滑出（最多 maxWaitMs，超时放行——
   *  宁可让上游 429 再由失败转移接手，也不把请求无限挂起）。 */
  async function acquireThrottleSlot(provider) {
    const cfg = getCfg().throttle;
    if (!cfg.enabled) return;
    const { rpm, windowMs, maxWaitMs } = cfg;
    /* 0.12.0：窗口按「额度组」算——配了 providerGroups 时组内共享一个窗口
     *（同账户多 key 才不会被误当成多份 40 RPM）；默认每个 provider 独立。 */
    const slotKey = cfg.scope === "global" ? "__all__" : groupKeyOf(provider, getCfg());
    for (;;) {
      const now = Date.now();
      const times = (throttleWindows.get(slotKey) ?? []).filter((t) => now - t < windowMs);
      throttleWindows.set(slotKey, times);
      if (times.length < rpm) {
        times.push(now);
        return;
      }
      const wait = Math.min(times[0] + windowMs - now + 50, maxWaitMs);
      if (wait <= 0) {
        /* 等满 maxWaitMs 还超限：放行（上游若 429，failure 记账与切换逻辑照常兜着） */
        times.push(Date.now());
        return;
      }
      throttleWaiters.set(slotKey, (throttleWaiters.get(slotKey) ?? 0) + 1);
      try {
        await sleepMs(wait);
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
     * 顺带在流正常结束（stop / max-tokens）时清零该端点的阶梯命中：
     * 「一次成功请求清零阶梯」——和上游的惩罚语义对齐。 */
    return (async function* throttleStream() {
      try {
        await acquireThrottleSlot(provider);
      } catch {
        /* 节流自身出错绝不拦请求：放行，让失败逻辑照常处理 */
      }
      /* 0.12.0 被动记账：真实请求的 TTFT 与成败都进样本（零额外请求成本）。 */
      const t0 = Date.now();
      let firstAt = null;
      let succeeded = false;
      try {
        for await (const chunk of next()) {
          if (firstAt === null) firstAt = Date.now();
          if (chunk?.type === "finish" && (chunk.reason?.kind === "stop" || chunk.reason?.kind === "max-tokens")) {
            succeeded = true;
          }
          yield chunk;
        }
      } catch (err) {
        recordSample(provider, model, { ok: false, ttftMs: firstAt ? firstAt - t0 : null });
        throw err;
      }
      recordSample(provider, model, { ok: succeeded, ttftMs: firstAt ? firstAt - t0 : null });
      if (succeeded && provider && model) {
        const key = pairKey(provider, model);
        const bk = breakers.get(key);
        if (bk && bk.hits) breakers.set(key, { ...bk, hits: 0, until: 0 });
      }
    })();
  });

  /** 路线是否在「429 冷却」里（限流类熔断未到期，或 5 分钟限流窗口未过）。
   *  冷却中不代发「继续」：那一发就是给上游阶梯 +1 命中。 */
  function routeRateCooling(provider, model) {
    if (!provider || !model) return false;
    const key = pairKey(provider, model);
    const bk = breakers.get(key);
    if (bk && Date.now() < bk.until && /RATE_LIMIT|QUOTA|TOO_MANY|429/i.test(String(bk.code ?? ""))) return true;
    const rl = rateLimitedUntil.get(key);
    return Boolean(rl && Date.now() < rl);
  }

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
      breakers: breakerRows(),
      autoContinue: {
        enabled: cfg.autoContinue?.enabled === true,
        maxContinues: cfg.autoContinue?.maxContinues ?? 3,
        promptText: cfg.autoContinue?.promptText ?? "继续",
        actives: [...continuesBySession.entries()].map(([sessionId, rec]) => ({ sessionId, count: rec.count }))
      },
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
      providers: knownProviders(),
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
        const keys = new Set([...breakers.keys(), ...routeSamples.keys()]);
        const rows = [];
        for (const key of keys) {
          const i = key.indexOf("\u0000");
          const provider = key.slice(0, i);
          const model = key.slice(i + 1);
          const st = stateOf(provider, model);
          if (st.state === "unknown") continue;
          rows.push({ provider, model, ...st });
        }
        rows.sort((a, b) => String(a.state).localeCompare(String(b.state)) || String(a.provider).localeCompare(String(b.provider)));
        return rows.slice(0, 40);
      })(),
      samples: [...routeSamples].slice(0, 40).map(([key, s]) => {
        const i = key.indexOf("\u0000");
        return {
          provider: key.slice(0, i),
          model: key.slice(i + 1),
          medianTtftMs: medianOf(s.ttft),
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
            knownProviders().map(async (provider) => {
              const { ok, ids } = await providerModels(provider);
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
