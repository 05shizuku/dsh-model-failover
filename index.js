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
 */

import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";

export const name = "dsh-model-failover";
export const inject = ["llm", "webServer", "connection", "sessions", "sessionController"];

const VERSION = "0.4.0"; /* v0.3.2: 补齐 client.js/locale/icon.svg/test 包资产（此前缺失导致 client-modules 组合失败、宿主启动被拖垮） */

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
  session.append("image/offload", { targets });
  return removed;
}

/**
 * 按 agentId 拿会话并剥图（request-error 与 agent/error 两处共用）。
 * @param ctx 宿主上下文（apply 闭包里的那个，能 get("sessions")）
 * @returns 实际剥掉的张数（0 = 没拿到会话 / 没得剥）
 */
function tryOffloadImagesForAgent(ctx, agent, imageOffload) {
  const sessions = ctx?.get?.("sessions") ?? null;
  const session =
    sessions && typeof sessions.get === "function" ? sessions.get(agent?.id ?? "") : null;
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

export function resolveConfig(raw = {}) {
  const chain = asArray(raw.chain)
    .map((e) =>
      e && typeof e === "object" && typeof e.provider === "string" && e.provider &&
      typeof e.model === "string" && e.model
        ? { provider: e.provider, model: e.model }
        : null
    )
    .filter(Boolean);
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
      maxBytes: asCount(raw.imageOffload?.maxBytes, 512 * 1024)
    },
    /* 2026-12-05 并入：输出截断自动续写。turn/end reason 为 max-tokens（回答被输出
     * token 上限截断）时自动往该会话递一条「继续」，替用户省掉手动发送；带连写
     * 上限防循环，正常完成清零。 */
    autoContinue: {
      enabled: asBool(raw.autoContinue?.enabled, true),
      maxContinues: asCount(raw.autoContinue?.maxContinues, 3),
      promptText: (() => { const s = String(raw.autoContinue?.promptText ?? '').trim(); return s || '继续'; })()
    },
    chain,
    excludeProviders: new Set(asArray(raw.excludeProviders).filter((p) => typeof p === "string" && p)),
    ignoreCodes: new Set(
      /* 持久化里已存过空数组的旧配置也回落默认保护（2026-12-05 复审建议）：空 = 全不忽略太危险 */
      Array.isArray(raw.ignoreCodes) && raw.ignoreCodes.length > 0
        ? raw.ignoreCodes.filter((c) => typeof c === "string")
        : DEFAULT_IGNORE_CODES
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
    autoContinue: { ...cfg.autoContinue },
    chain: cfg.chain.map((c) => ({ ...c })),
    excludeProviders: [...cfg.excludeProviders],
    ignoreCodes: [...cfg.ignoreCodes]
  };
}

function readJsonSafe(file, dflt) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    /* 文件存在但解析失败 ≠ 不存在：留一份 .bad 隔离现场（别让下次保存把损坏覆盖掉），
     * 恢复路径靠它。ENOENT（还没写过）是正常首跑，静默。 */
    if (err?.code !== "ENOENT" && existsSync(file)) {
      try {
        renameSync(file, `${file}.bad-${Date.now()}.bak`);
        console.warn(`[model-failover] ${file} 解析失败，已隔离为 .bak：${err?.message ?? err}`);
      } catch { /* 隔离不了就静默回落默认 */ }
    }
    return dflt;
  }
}
function atomicWriteJson(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}
function resolveDshHome() {
  const raw = String(process.env.DSH_HOME ?? "").trim();
  return raw ? raw : join(homedir(), ".dsh");
}

/** 覆盖层允许出现的键（dataDir 只能写在补丁/环境里，不许从设置页改）。 */
const OVERRIDE_KEYS = new Set([
  "enabled", "autoChain", "maxSwitches", "cooldownMinutes", "breakerMinutes", "contentFallback", "imageOffload", "autoContinue", "chain", "excludeProviders", "ignoreCodes"
]);

function toStrList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(/[、,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
  return null;
}
function toChain(v) {
  const out = [];
  for (const e of asArray(v)) {
    if (e && typeof e === "object") {
      if (typeof e.provider === "string" && e.provider && typeof e.model === "string" && e.model)
        out.push({ provider: e.provider, model: e.model });
    } else if (typeof e === "string") {
      const i = e.indexOf("/");
      if (i > 0 && i < e.length - 1) out.push({ provider: e.slice(0, i), model: e.slice(i + 1) });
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
      out[key] = { enabled, maxImages, maxBytes };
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
      const targets = data.targets;
      if (!Array.isArray(targets) || targets.length === 0) throw new Error("image/offload: data must contain a nonempty targets array");
      const messages = new Map();
      for (const target of targets) {
        const seq = target?.seq;
        const indexes = target?.imageIndexes;
        if (!Number.isSafeInteger(seq) || seq < 0 || !Array.isArray(indexes) || indexes.length === 0) throw new Error("image/offload: each target must contain a seq and nonempty imageIndexes");
        if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`);
        const source = context.events[seq - context.baseSeq];
        if (source?.type !== "user/message" && source?.type !== "tool/result") throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`);
        const message = context.messages.get(seq) ?? (source.type === "user/message" ? source.data : source.data.message);
        messages.set(seq, offloadMessageImages(message, indexes));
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

  /** 记一笔熔断：歇 breakerMinutes 分钟；provider 带 retryAfter 就按它扩延（封顶半小时）。 */
  function recordBreaker(provider, model, code, failure, breakerMinutes) {
    if (!provider || !model) return;
    const now = Date.now();
    const wait = Number(failure?.providerRetryAfterMs ?? 0);
    const extend = Number.isFinite(wait) && wait > 0 ? Math.min(wait, BREAKER_EXTEND_CAP_MS) : 0;
    breakers.set(pairKey(provider, model), {
      at: new Date().toISOString(),
      code: String(code ?? ""),
      until: Math.max(now + breakerMinutes * 60_000, now + extend)
    });
    if (breakers.size > 400) {
      const oldest = breakers.keys().next().value;
      if (oldest !== undefined) breakers.delete(oldest);
    }
  }

  function loadOverrides() {
    const raw = readJsonSafe(configFile, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }
  function getCfg(force = false) {
    const now = Date.now();
    if (!force && cachedCfg && now - cachedAt < CFG_REFRESH_MS) return cachedCfg;
    cachedAt = now;
    cachedCfg = resolveConfig({ ...rawConfig, ...loadOverrides() });
    return cachedCfg;
  }
  const cooldownMs = (cfg) => cfg.cooldownMinutes * 60_000;

  function stateFor(id, turn) {
    let st = agents.get(id);
    if (!st) {
      st = { turn, baseRoute: undefined, currentRoute: undefined, override: undefined, tried: new Set(), switches: 0, offloadRetried: false };
      agents.set(id, st);
      if (agents.size > AGENT_CAP) {
        const oldest = agents.keys().next().value;
        if (oldest !== undefined) agents.delete(oldest);
      }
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
    let breakerFallback;
    const eligible = (cand, why) => {
      if (st.tried.has(routeKey(cand))) return false;
      if (cfg.excludeProviders.has(cand.provider)) return false;
      const bk = breakers.get(pairKey(cand.provider, cand.model));
      if (bk && now < bk.until) {
        if (!breakerFallback)
          breakerFallback = { ...cand, why, breakerUntil: bk.until, breakerCode: bk.code };
        return false;
      }
      return true;
    };
    for (const cand of cfg.chain) {
      if (cand.provider === from.provider && cand.model === from.model) continue;
      if (sameModelOnly && cand.model !== from.model) continue;
      if (!eligible(cand, "chain")) continue;
      return { ...cand, why: "chain" };
    }
    if (cfg.autoChain) {
      /* 目录并行拉取（2026-12-05 审查建议）：逐 provider 串行 await 会让一个慢端点
       * 拖住整个救援瀑布——先并行把所有目录要回来再按序挑。 */
      const providers = knownProviders().filter((p) => p !== from.provider && !cfg.excludeProviders.has(p));
      const modelLists = await Promise.all(providers.map((p) => providerModels(p)));
      for (let i = 0; i < providers.length; i++) {
        const { ok, ids } = modelLists[i];
        if (!ok || !from.model || !ids.includes(from.model)) continue;
        const cand = { provider: providers[i], model: from.model };
        if (!eligible(cand, "same-model")) continue;
        return { ...cand, why: "same-model" };
      }
    }
    if (breakerFallback) {
      /* 内容筛救援不赌熔断中的源：连续 422 的回合再撞一个刚打过的端点只会体验更差，
       * 直接交给 contentFallback 终点兜底（普通失败仍赌——端点可能自己好了）。 */
      if (sameModelOnly) return undefined;
      log(
        `${routeLabel(breakerFallback)} 还在熔断里（${breakerFallback.breakerCode}，歇到 ` +
          `${new Date(breakerFallback.breakerUntil).toLocaleTimeString()}），但没有活着的备选，赌一把照试`
      );
      return breakerFallback;
    }
    return undefined;
  }

  /* v0.3.1：这个监听只记账，绝不改写提案。新版 agent-loop 要求 waterfall 的
   * 结果与 step 准备时固定的 selection 完全一致，改写一格就拒收整个回合。
   * 这里记下 baseRoute 供 request-error 归因，其余原样放行。 */
  ctx.on("agent/request", async (payload, next) => {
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

  /* v0.3.1：失败后不再返回 { kind: "retry" }（回合内换模型会被新守卫整个拒收）。
   * 改为：记熔断 → 选备选 → agent.model.select() 把会话的持久选择切过去
   * （往会话写 model/selection，下一回合的 pre-step 就会读到新模型，并自带
   * [model changed] 提示）→ 当前回合按原错误结束。用户重发即可跑在健康模型上。 */
  ctx.on("agent/request-error", async (payload, next) => {
    const downstream = await next();
    if (downstream) return downstream;
    try {
      const cfg = getCfg();
      if (!cfg.enabled) return downstream;
      const { agent, provider, failure } = payload;
      const code = String(failure?.code ?? "");
      if (cfg.ignoreCodes.has(code)) return downstream;
      const st = stateFor(agent?.id ?? "?", payload.turn ?? 0);
      const from =
        st.baseRoute && st.baseRoute.provider === provider
          ? st.baseRoute
          : { provider, model: st.baseRoute?.model };
      recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes);
      st.tried.add(routeKey(from));
      const screening = isContentScreeningFailure(failure) && cfg.contentFallback;
      /* 内容审查兜底不受本回合切换上限约束（它是终点救援，不是链上漫游）；
       * 其余切换受 maxSwitches 约束，防止长失败回合把会话在死端点之间来回钉。
       * 内容筛救援也有硬顶（maxSwitches+6）：loop 的 retry 无计数（子代理 A 实证），
       * 全部候选 + 兜底都被筛的极端回合在这里收敛，别无限重试。 */
      if (st.switches >= (screening ? cfg.maxSwitches + 6 : cfg.maxSwitches)) {
        log(
          `${routeLabel(from)} 失败（${code}），本回合已切换 ${st.switches} 次（上限 ${screening ? cfg.maxSwitches + 6 : cfg.maxSwitches}），不再切换`
        );
        return downstream;
      }
      let cand;
      if (screening) {
        /* 三段式救援（2026-11-29 定案）：
         * ① 剥旧图 + 同模型自动重试——图多被筛是主因（NIM 内容筛对图片数量敏感：
         *    5 张 200 / 14 张 422，2MB 纯文本 200），剥完原样重发大概率过。
         *    {kind:"retry"} 是 loop 级同模型重发（不改路由，不违反 selection 守卫），
         *    用户无感。每回合只自动重试一次，防循环。
         * ② 重试仍 422（或图已在上限内）→ 同模型换源：筛按端点，剥了图换个 key 有活路；
         *    select 写会话持久选择，本回合按错误结束、重发即跑在新源上。
         * ③ 链上没有可用的同模型备源 → contentFallback（官方 deepseek）终点兜底。 */
        if (cfg.imageOffload?.enabled && !st.offloadRetried) {
          let removed = 0;
          try {
            removed = tryOffloadImagesForAgent(ctx, agent, cfg.imageOffload);
          } catch (imageError) {
            warn(`图片剥离失败（${imageError?.message ?? imageError}），跳过自动重试`);
          }
          if (removed > 0) {
            st.offloadRetried = true;
            breakers.delete(pairKey(from.provider, from.model)); // 剥图解决了，端点本身没坏，别让它白歇 5 分钟
            warn(
              `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}）——` +
                `按图片上限 ${cfg.imageOffload.maxImages} 张剥掉最旧的 ${removed} 张（账本不动，请求里换占位），` +
                `自动用原模型重试一遍`
            );
            return { kind: "retry" };
          }
        }
        /* ② 同模型换源：剥图后换个 key 有活路。 */
        const sameModelAlt = await pickCandidate(st, from, cfg, { sameModelOnly: true });
        if (sameModelAlt) {
          cand = { ...sameModelAlt, why: "content-fallback-same-model" };
          log(
            `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}），剥图后仍被筛——` +
              `切同模型的另一个源 ${routeLabel(cand)}`
          );
        } else {
          /* ③ 没有可用的同模型备源 → 官方兜底。 */
          cand = { ...cfg.contentFallback, why: "content-fallback" };
          log(
            `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}），` +
              `没有可用的同模型备源，切官方兜底 ${routeLabel(cand)}`
          );
        }
      } else {
        cand = await pickCandidate(st, from, cfg);
      }
      if (cand && routeKey(cand) === routeKey(from)) {
        /* 兜底/链里挑出的备选与刚失败的是同一条路由（例如官方通道自己被审查），
         * 切回去等于没切，只会白写一条 model/selection。 */
        log(`${routeLabel(from)} 失败（${code}），挑中的备选就是它自己，不切换`);
        cand = undefined;
      }
      if (!cand) {
        log(`${routeLabel(from)} 失败（${code}${failure?.status ? `，HTTP ${failure.status}` : ""}），没有可用备选，不切换`);
        return downstream;
      }
      st.tried.add(routeKey(cand));
      st.currentRoute = { provider: cand.provider, model: cand.model };
      switchesTotal += 1;
      const whyLabel = cand.why === "chain" ? "配置链" : cand.why === "content-fallback" ? "内容审查兜底" : "同模型换源";
      recent.unshift({
        at: new Date().toISOString(),
        from: routeLabel(from),
        to: routeLabel(cand),
        code,
        status: failure?.status ?? null,
        why: whyLabel
      });
      if (recent.length > 30) recent.length = 30;
      const select = agent?.model?.select;
      if (typeof select === "function") {
        try {
          select.call(agent.model, { provider: cand.provider, model: cand.model });
          st.override = { provider: cand.provider, model: cand.model, since: Date.now() };
          st.switches += 1;
          /* 内容筛救援的三段式②③（2026-11-29 升级）：select 之后返回 {kind:"retry"}——
           * loop 重入 prepareRequest → agent/request waterfall 时 installModelSelection
           * （dsh-agent:181-192）会把最新持久选择重放进请求，本回合就直接跑在新路由上，
           * 用户完全无感。守卫检查的是「提案 == selection」，select 先行、重放一致，合法。
           * （v0.3.1 的「回合内换模型被拒收」教训针对的是改写而不 select 的做法。）
           * 非内容筛的失败维持旧行为（本回合结束、重发生效）——llm-retry 对那些码
           * 自有退避节奏，不抢。 */
          if (screening) {
            warn(
              `${routeLabel(from)} 的内容被上游内容审查拒绝（${code}），` +
                `已切到 ${routeLabel(cand)}（${whyLabel}），自动重试本回合`
            );
            return { kind: "retry" };
          }
          warn(
            `${routeLabel(from)} 失败（${code}${failure?.status ? `，HTTP ${failure.status}` : ""}），` +
              `已把会话切到 ${routeLabel(cand)}（${whyLabel}）；` +
              `当前回合按原错误结束，重发即跑在 ${routeLabel(cand)} 上`
          );
        } catch (selectError) {
          warn(
            `${routeLabel(from)} 失败（${code}），选中的备选 ${routeLabel(cand)} 写入会话失败：` +
              `${selectError?.message ?? selectError}；请手动在模型选择里切换`
          );
        }
      } else {
        warn(
          `${routeLabel(from)} 失败（${code}），备选 ${routeLabel(cand)} 可用，但拿不到 agent.model.select()；` +
            `请手动在模型选择里切换`
        );
      }
      return downstream;
    } catch (error) {
      warn(`决策失败，按默认处理：${error?.message ?? error}`);
      return downstream;
    }
  });

  /* 2026-11-29 补：流内 422 兜底。
   * 背景：NVIDIA NIM 一类上游的 content safety screening 会把「长会话 / 敏感上下文」
   * 判成 `422: input rejected by content safety screening`（PI_AI_ERROR）。这类失败
   * 发生在流式返回里，不冒泡到 agent/request-error（它只接请求级失败）——原版
   * contentFallback 接不到它，用户只能手动切模型（2026-11-29 nvw/z-ai/glm-5.3-flash
   * 的现场：turn 3 step 90 与 turn 4 step 1 两次 422，没有触发任何自动切换）。
   * agent/error（emit）是 step/turn 出错的出口，422 会走到这里；识别出来就走与
   * request-error 完全相同的 contentFallback 动作（记熔断 + agent.model.select）。
   * 只写会话持久选择、不碰回合内请求，不违反新版 agent-loop 的 selection 守卫。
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

  ctx.on("agent/error", (payload) => {
    try {
      const cfg = getCfg();
      if (!cfg.enabled) return;
      const failure = failureOfError(payload?.error);
      if (!isContentScreeningFailure(failure)) return;
      const agent = payload?.agent;
      const st = stateFor(agent?.id ?? "?", payload?.turn ?? 0);
      const from = st.currentRoute ?? st.baseRoute;
      if (!from?.provider) return;
      /* ① 先试图片剥离（保住原模型）：内容筛多半是图太多，剥旧图比换模型更无损。
       * 走宿主公开的 sessions 服务 + image/offload 事件协议（与官方
       * dsh-compaction-image-offload 同一套），账本不动、只在请求里换占位。 */
      if (cfg.imageOffload?.enabled) {
        try {
          const removed = tryOffloadImagesForAgent(ctx, agent, cfg.imageOffload);
          if (removed > 0) {
            warn(
              `${routeLabel(from)} 的内容被上游内容审查拒绝（${failure.code}）——` +
                `按图片上限 ${cfg.imageOffload.maxImages} 张剥掉最旧的 ${removed} 张（账本不动，请求里换占位）；` +
                `重发这条消息即跑在原模型上`
            );
            return;
          }
        } catch (imageError) {
          warn(`图片剥离失败（${imageError?.message ?? imageError}），退回切模型兜底`);
        }
      }
      /* ② 剥不动（没图可剥 / 没开 / 失败）→ 换模型兜底。 */
      if (!cfg.contentFallback) return;
      const cand = cfg.contentFallback;
      /* 已经在这条兜底路由上（request-error 先接过一次）就不重复写 selection。 */
      if (routeKey(cand) === routeKey(from)) return;
      recordBreaker(from.provider, from.model, failure.code, failure, cfg.breakerMinutes);
      const select = agent?.model?.select;
      if (typeof select !== "function") {
        warn(
          `${routeLabel(from)} 的内容被上游内容审查拒绝（${failure.code}），拿不到 agent.model.select()；` +
            `请手动在模型选择里切换`
        );
        return;
      }
      try {
        select.call(agent.model, { provider: cand.provider, model: cand.model });
        st.override = { provider: cand.provider, model: cand.model, since: Date.now() };
        st.currentRoute = { provider: cand.provider, model: cand.model };
        switchesTotal += 1;
        recent.unshift({
          at: new Date().toISOString(),
          from: routeLabel(from),
          to: routeLabel(cand),
          code: failure.code,
          status: failure.status ?? null,
          why: "内容审查兜底（流内）"
        });
        if (recent.length > 30) recent.length = 30;
        warn(
          `${routeLabel(from)} 的内容被上游内容审查拒绝（${failure.code}${failure.status ? `，HTTP ${failure.status}` : ""}）——` +
            `流内错误不经过 agent/request-error，这里补接：已把会话切到 ${routeLabel(cand)}，重发即生效`
        );
      } catch (selectError) {
        warn(
          `${routeLabel(from)} 内容审查失败，切 ${routeLabel(cand)} 写入会话失败：` +
            `${selectError?.message ?? selectError}；请手动在模型选择里切换`
        );
      }
    } catch (error) {
      warn(`流内错误兜底失败，按默认处理：${error?.message ?? error}`);
    }
  });

  // ---------------------------------------------------------------- 输出截断自动续写（2026-12-05 并入）
  /* 模型输出撞到 maxTokens 上限时，turn/end 的 reason.kind === "max-tokens"，
   * GUI 提示「发送“继续”可让模型接着输出」——每次都要人手动打两个字。这里替用户打：
   * 自动往该会话递一条续写消息（sessionController.prompt，与输入框同一条路），
   * 模型接着上次的输出继续，上下文无损。防循环：同一会话连续续写有上限
   * （autoContinue.maxContinues，默认 3），正常完成即清零，递送失败不占额度。 */
  const continuesBySession = new Map(); // sessionId -> { turn, count }
  let promptSeq = 0;

  ctx.on("session/event", (session, event) => {
    try {
      if (event.type !== "turn/end") return;
      const cfg = getCfg();
      if (!cfg.enabled || !cfg.autoContinue?.enabled) return;
      const reason = event.data?.reason ?? {};
      const sessionId = session?.id;
      if (!sessionId) return;
      if (reason.kind === "completed") {
        continuesBySession.delete(sessionId); // 正常完成 → 连续续写计数清零
        return;
      }
      if (reason.kind === "error" || reason.kind === "aborted") {
        /* 出错/中止结束的会话：条目清掉（顺手防 Map 缓涨），但不触发续写 */
        continuesBySession.delete(sessionId);
        return;
      }
      if (reason.kind !== "max-tokens") return;
      /* 子代理（subagent）会话排除（2026-12-05）：父代理在子代理 turn 结束时已经
       * 拿到截断的部分结果继续往下走了——此时递「继续」给子会话，续写内容无人
       * 接收（错位）。子代理的截断由派发侧控制（任务说明里要求精炼输出）。 */
      if (session?.header?.origin === "subagent") return;
      const turn = event.data?.turn;

      const rec = continuesBySession.get(sessionId) ?? { turn: undefined, count: 0 };
      if (rec.turn === turn) return; // 同一回合的重复投递（事件重放防护）不重复递
      const maxContinues = cfg.autoContinue.maxContinues ?? 3; // 兜底：配置形状漂移时别退化成无上限续写
      if (rec.count >= maxContinues) {
        continuesBySession.set(sessionId, rec);
        warn(`会话 ${String(sessionId).slice(0, 14)}… 第 ${turn} 轮输出再次截断，已连续自动续写 ${rec.count} 次（上限 ${maxContinues}），停止续写`);
        return;
      }
      const controller = ctx.get?.("sessionController") ?? null;
      if (!controller || typeof controller.prompt !== "function") {
        warn("sessionController 不可用，无法自动续写");
        return;
      }
      rec.turn = turn;
      rec.count += 1;
      continuesBySession.set(sessionId, rec);
      promptSeq += 1;
      const text = `[自动续写 ${rec.count}/${maxContinues}] ${cfg.autoContinue.promptText}`;
      const requestId = `auto-continue-${sessionId}-${turn}-${rec.count}-${promptSeq}`;
      log(`会话 ${String(sessionId).slice(0, 14)}… 第 ${turn} 轮输出被 maxTokens 截断，自动续写（${rec.count}/${maxContinues}）`);
      let p;
      try {
        p = controller.prompt(
          {
            requestId,
            sessionId,
            mode: "queue",
            content: [{ type: "text", text }],
            clientTimeZone: "Asia/Shanghai"
          },
          AbortSignal.timeout(15000)
        );
      } catch (syncErr) {
        /* 同步抛错不占额度（与异步 reject 同款退款） */
        rec.count -= 1;
        warn(`自动续写递送失败（会话 ${String(sessionId).slice(0, 14)}…）：${syncErr?.message ?? syncErr}`);
        return;
      }
      if (p && typeof p.catch === "function") {
        p.catch((err) => {
          warn(`自动续写递送失败（会话 ${String(sessionId).slice(0, 14)}…）：${err?.message ?? err}`);
          rec.count -= 1; // 没递进去不占额度
        });
      }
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

  function send(res, code, obj) {
    if (res.writableEnded) return;
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(obj, null, 2));
  }

  /** 读请求体：收 Buffer 再一次性解码，汉字不会被 chunk 切断成替换符 */
  function readBody(req, maxBytes = 1_000_000) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        size += b.length;
        if (size > maxBytes) {
          req.destroy();
          reject(new Error("body too large"));
          return;
        }
        chunks.push(b);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  function guarded(handler) {
    return async (req, res) => {
      const conn = safeGet("connection");
      if (!conn) return send(res, 503, { ok: false, error: "connection 服务还没就绪" });
      try {
        const rejection = conn.requestRejection?.(req);
        if (rejection) return send(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? "forbidden" });
      } catch {
        return send(res, 503, { ok: false, error: "信任检查失败" });
      }
      try {
        await handler(req, res);
      } catch (err) {
        send(res, err?.statusCode ?? 500, { ok: false, error: String(err?.message ?? err) });
      }
    };
  }

  function agentRows(cfg) {
    const rows = [];
    for (const [id, st] of agents) {
      rows.push({
        id,
        turn: st.turn,
        base: st.baseRoute ? routeLabel(st.baseRoute) : null,
        current: st.currentRoute ? routeLabel(st.currentRoute) : null,
        override: st.override
          ? `已选备选 ${routeLabel(st.override)}（重发即生效）`
          : null,
        switches: st.switches
      });
      if (rows.length >= 20) break;
    }
    return rows;
  }

  function breakerRows() {
    const now = Date.now();
    const rows = [];
    for (const [key, bk] of breakers) {
      if (now >= bk.until) {
        breakers.delete(key);
        continue;
      }
      const i = key.indexOf("\u0000");
      rows.push({
        provider: key.slice(0, i),
        model: key.slice(i + 1),
        code: bk.code,
        at: bk.at,
        restMs: bk.until - now
      });
      if (rows.length >= 10) break;
    }
    rows.sort((x, y) => y.restMs - x.restMs);
    return rows;
  }

  function buildStatus() {
    const cfg = getCfg(false); // 5 秒轮询的展示读：走 2 秒 TTL 缓存，别每拍读两次盘
    return {
      ok: true,
      plugin: { name, version: VERSION, uptimeMs: Date.now() - startedAt },
      config: { effective: configToJson(cfg), overrides: loadOverrides() },
      counters: { switchesTotal, agentsTracked: agents.size },
      agents: agentRows(cfg),
      recent,
      breakers: breakerRows(),
      autoContinue: {
        enabled: cfg.autoContinue?.enabled === true,
        maxContinues: cfg.autoContinue?.maxContinues ?? 3,
        promptText: cfg.autoContinue?.promptText ?? "继续",
        actives: [...continuesBySession.entries()].map(([sessionId, rec]) => ({ sessionId, count: rec.count }))
      },
      providers: knownProviders(),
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
        "/config",
        async (req, res) => {
          if (req.method === "GET") {
            return send(res, 200, { ok: true, effective: configToJson(getCfg(true)), overrides: loadOverrides() });
          }
          if (req.method !== "POST") return send(res, 405, { ok: false, error: "只接受 GET / POST" });
          let patch = {};
          try {
            patch = JSON.parse((await readBody(req)) || "{}");
          } catch {
            const err = new Error("正文不是 JSON");
            err.statusCode = 400;
            throw err;
          }
          const result = applyConfigPatch(loadOverrides(), patch);
          if (result.ok) {
            atomicWriteJson(configFile, result.overrides);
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
