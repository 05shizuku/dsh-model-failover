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

const VERSION = "0.6.2"; /* 0.6.2（2026-12-09 全量审查）：atomicWriteJson 退避改 async 真睡眠（原同步忙等钉死事件循环）；/status 会话表改展示最近活跃 20 条；/config 空 POST {} 不再空写覆盖层；client.js 保存按钮旁说明文字的 style 被展开成顶层 props（漏包 style:） */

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
      maxBytes: asCount(raw.imageOffload?.maxBytes, 512 * 1024)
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
    chain,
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
  "enabled", "autoChain", "maxSwitches", "cooldownMinutes", "breakerMinutes", "contentFallback", "imageOffload", "contentRescue", "autoContinue", "chain", "excludeProviders", "ignoreCodes"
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
      out[key] = { enabled, maxImages, maxBytes };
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
      recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes);
      st.tried.add(routeKey(from));
      /* 2026-12-09 定案（真机全链路取证后改的架构）：
       * 内容筛（422）在 step 内**只做一件事**——剥旧图 + 同模型重发一次。
       * 换源/换模型在这一层不可能生效：loop 的 `continue`（dsh-agent-loop:1162）
       * 会重跑 prepareRequest，而 installModelSelection 取的是本 step 开头
       * system-prompt/assemble 时快照下来的 selection.assembled（dsh-agent:167-191）；
       * 此刻去改 selection.current 只影响下一个 step，重发仍在原路由上白烧一次请求
       * （这正是过去「切了还是 422」的机械原因）。换源统一交给 turn 级救援。 */
      const screening = isContentScreeningFailure(failure);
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
        recent.unshift({
          at: new Date().toISOString(),
          from: routeLabel(from),
          to: routeLabel(actual),
          code,
          status: failure?.status ?? null,
          why: whyLabel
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
    recordBreaker(from.provider, from.model, code, failure, cfg.breakerMinutes);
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
      if (now >= bk.until) {
        breakers.delete(key);
        continue;
      }
      const i = key.indexOf("\u0000");
      alive.push({
        provider: key.slice(0, i),
        model: key.slice(i + 1),
        code: bk.code,
        at: bk.at,
        restMs: bk.until - now
      });
    }
    /* 先全量排序再截前 10（原来先 break 再排序 = 展示的是插入序前 10，不是最久的 10） */
    alive.sort((x, y) => y.restMs - x.restMs);
    return alive.slice(0, 10);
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
