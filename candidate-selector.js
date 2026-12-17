/**
 * CandidateSelector（0.15.0 从 index.js 机械搬移，行为一字不改）：
 * 挑下一个候选——链优先、autoChain 兜底、contentFallback 兜底档同走一套护栏。
 * 健康判定全部委托 RouteHealthStore（熔断/限流/账户封锁/真实样本），
 * 目录数据来自宿主 llm（带缓存与 3s 超时），探测数据（latencyRows）只读。
 */

const MODEL_CACHE_OK_MS = 10 * 60_000;
const MODEL_CACHE_FAIL_MS = 60_000;

function routeKey(r) {
  return `${r.provider}/${r.model ?? ""}`;
}

function routeLabel(r) {
  return r?.model ? `${r.provider}/${r.model}` : `${r?.provider ?? "?"}/?`;
}

export function createCandidateSelector({ store, llm, latencyRows = null, log = () => {}, warn = () => {} } = {}) {
  if (!store) throw new Error("createCandidateSelector 需要 route-health-store 实例");
  /** provider -> { at, ok, ids } 模型目录缓存 */
  const modelCache = new Map();
  /** 0.17.0 provider -> Promise：目录请求的 in-flight 去重——缓存只挡「已完成的」，
   *  多个会话/页面同时问同一个 provider 时此前会重复拉目录；现在共享同一次飞行。 */
  const modelInflight = new Map();
  /** 0.17.0 能力信息缓存：`provider\u0000model` -> { at, ok, info|null }。
   *  宿主没有 resolveModelInfo / 查询失败 / 形状未知 → info=null = 放行（优雅降级，
   *  绝不因为能力信息拿不到而拒绝切换——切错总比不切好，失败语义还有 store 兜底）。 */
  const capCache = new Map();
  const CAP_CACHE_OK_MS = 10 * 60_000;
  const CAP_CACHE_FAIL_MS = 60_000;
  const CAP_QUERY_TIMEOUT_MS = 500;
  let capUnsupportedLogged = false;

  function knownProviders() {
    try {
      const list = llm.listProviders();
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
    const flying = modelInflight.get(provider);
    if (flying) return flying;
    const task = (async () => {
      let out = { at: now, ok: false, ids: [] };
      try {
        /* 3 秒超时（2026-12-05 审查建议）：一个挂死的 provider 目录请求会把
         * request-error 救援瀑布和 /models 设置页一起拖住——宁可当它没模型。 */
        let timer;
        const models = await Promise.race([
          llm.listModels(provider),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("listModels 超时")), 3000);
          }),
        ]).finally(() => clearTimeout(timer));
        out = {
          at: Date.now(),
          ok: true,
          ids: (Array.isArray(models) ? models : []).map((m) => m?.id).filter((id) => typeof id === "string")
        };
      } catch {
        /* 目录拿不到就当这个 provider 不参与 autoChain */
      }
      modelCache.set(provider, out);
      return out;
    })();
    modelInflight.set(provider, task);
    try {
      return await task;
    } finally {
      modelInflight.delete(provider);
    }
  }

  /* ---------------- 0.17.0 切换能力匹配 ----------------
   * 通过 llm.resolveModelInfo 检查候选是否接得住当前请求的形状（图片/上下文/
   * maxTokens/reasoningEffort/工具）。三个原则：
   *  - 宿主没有 resolveModelInfo → 整个门禁不可用，行为与 0.16.x 完全一致；
   *  - info 字段宽松识别（各家命名不一），**缺失的字段一律跳过检查**——只拦
   *    「明确不支持」，绝不因信息不全而拒绝切换；
   *  - 查询 500ms 超时 + 缓存（成功 10min/失败 1min），能力查询不拖切换。 */

  function pickNum(info, names) {
    for (const n of names) {
      const v = info[n];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
    }
    return undefined;
  }

  function pickBool(info, names) {
    for (const n of names) {
      if (typeof info[n] === "boolean") return info[n];
    }
    return undefined;
  }

  /** 返回能力问题描述（null = 无问题/无信息）。 */
  function capabilityProblem(info, need) {
    if (!info || typeof info !== "object") return null;
    const contextWindow = pickNum(info, ["contextWindow", "context_window", "maxContextTokens", "maxContextLength"]);
    const maxOutput = pickNum(info, ["maxTokens", "maxOutputTokens", "max_output_tokens", "maxCompletionTokens"]);
    const supportsImages = pickBool(info, ["supportsImages", "supports_images", "imageInput", "supportsVision", "vision"]);
    const supportsTools = pickBool(info, ["supportsTools", "supports_tools", "toolCalling", "functionCalling", "supportsFunctionCalling"]);
    const efforts = Array.isArray(info.reasoningEfforts)
      ? info.reasoningEfforts
      : Array.isArray(info.supportedReasoningEfforts)
        ? info.supportedReasoningEfforts
        : null;
    const problems = [];
    if (need.contextTokens && contextWindow !== undefined && contextWindow < need.contextTokens) {
      problems.push(`上下文窗口 ${contextWindow} < 需要 ${need.contextTokens}`);
    }
    if (need.maxTokens && maxOutput !== undefined && maxOutput < need.maxTokens) {
      problems.push(`maxOutput ${maxOutput} < 请求 ${need.maxTokens}`);
    }
    if (need.hasImages && supportsImages === false) problems.push("不支持图片输入");
    if (need.hasTools && supportsTools === false) problems.push("不支持工具调用");
    if (need.reasoningEffort !== undefined && efforts && !efforts.includes(need.reasoningEffort)) {
      problems.push(`reasoningEffort ${need.reasoningEffort} 不在支持列表`);
    }
    return problems.length ? problems.join("；") : null;
  }

  /** 查（带缓存/超时）并裁决单个候选：{ ok, why }。 */
  async function capabilityGate(cand, need) {
    if (!need || (!need.hasImages && !need.hasTools && need.reasoningEffort === undefined && !need.maxTokens && !need.contextTokens)) {
      return { ok: true, why: "no-requirements" };
    }
    if (typeof llm.resolveModelInfo !== "function") {
      if (!capUnsupportedLogged) {
        capUnsupportedLogged = true;
        log("宿主没有 llm.resolveModelInfo，能力匹配不可用——候选选择保持健康/延迟口径（行为与 0.16.x 一致）");
      }
      return { ok: true, why: "no-model-info" };
    }
    const key = `${cand.provider}\u0000${cand.model ?? ""}`;
    const nowMs = Date.now();
    let entry = capCache.get(key);
    if (!entry || nowMs - entry.at >= (entry.ok ? CAP_CACHE_OK_MS : CAP_CACHE_FAIL_MS)) {
      let info = null;
      try {
        let timer;
        info = await Promise.race([
          Promise.resolve(llm.resolveModelInfo({ provider: cand.provider, model: cand.model })),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("resolveModelInfo 超时")), CAP_QUERY_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
      } catch {
        info = null; // 查不到就放行：能力信息是加分项，不是闸门
      }
      entry = { at: Date.now(), ok: info !== null, info: info && typeof info === "object" ? info : null };
      capCache.set(key, entry);
    }
    const problem = capabilityProblem(entry.info, need);
    return problem ? { ok: false, why: problem } : { ok: true, why: entry.info ? "checked" : "no-info" };
  }

  /** 0.13.2：候选护栏统一入口——chain / 同模型换源 / contentFallback 兜底**全走这一关**，
   *  不留任何专用旁路（此前兜底直接进候选，绕过了 excludeProviders 与熔断/限流检查：
   *  用户明确排除的 provider 照样被 422 救援切过去）。
   *  返回 { ok: true } 或 { ok: false, why, breakerUntil?, breakerCode? }——
   *  breakerUntil 供 pickCandidate 收集「全都歇着时赌一把」的候选（兜底档不赌）。 */
  function eligibleRoute(cand, cfg, triedSet) {
    if (triedSet?.has(routeKey(cand))) return { ok: false, why: "本回合已试过" };
    if (cfg.excludeProviders.has(cand.provider)) return { ok: false, why: "被 excludeProviders 排除" };
    /* 0.13.3：account 封锁必须查在普通熔断**之前**——account 失败同时会写普通熔断
     * （provider+model 键），同模型候选会在下面的熔断检查提前返回并带上 breakerUntil，
     * 被「全都歇着时赌一把」收走，账户封锁永远轮不到。额度墙换模型也撞，绝不进赌名单。 */
    const ab = store.accountBlockedOf(cand.provider);
    if (ab) return { ok: false, why: "账户额度冷却中（整组）" };
    const bk = store.breakerOf(cand.provider, cand.model);
    if (bk) return { ok: false, why: "熔断中", breakerUntil: bk.until, breakerCode: bk.code };
    const rl = store.rateLimitedOf(cand.provider, cand.model);
    if (rl) return { ok: false, why: "限流窗口中", breakerUntil: rl, breakerCode: "RATE_LIMIT" };
    return { ok: true };
  }

  /**
   * 挑下一个候选：链优先，autoChain 兜底。跳过本回合已试败的（tried）、
   * 整组排除的、当前这条；熔断没到期的也跳过——但全都歇着时挑第一个歇着的
   * 赌一把（留端点恢复机会），总好过直接放弃。
   */
  async function pickCandidate(st, from, cfg, opts = {}) {
    const sameModelOnly = opts.sameModelOnly === true; // 内容筛救援用：只挑「同一个模型换 provider」——换 key 后剥了图的请求有活路，换模型就不教而诛
    /** 0.17.0 能力匹配的请求形状（可选）：{ hasImages, hasTools, reasoningEffort, maxTokens, contextTokens } */
    const need = opts.capability ?? null;
    /** 熔断/限流中的候选：全都歇着时从这里挑「最早解除」的赌一把（0.9.1：原来只挑
     *  第一个进熔断的 = 永远赌链首，链首在 429 风暴里是最先被烧穿的那个）。
     *  能力被拒的候选**不进**赌名单——能力不匹配是确定性的，赌了还是不匹配（剔除处当场记日志）。 */
    const breakerFallbacks = [];
    const eligible = (cand, why) => {
      const gate = eligibleRoute(cand, cfg, st.tried);
      if (gate.ok) return true;
      if (gate.breakerUntil) breakerFallbacks.push({ ...cand, why, breakerUntil: gate.breakerUntil, breakerCode: gate.breakerCode });
      return false;
    };
    /* 有近期探测数据时，失败切换优先选择实测健康且 TTFB 最低的路线；
     * 没测过/数据过期时保留用户手动配置的链顺序。失败探测结果排在未知项后，
     * 但不永久封杀（真实请求仍可验证恢复）。 */
    const freshnessMs = 30 * 60_000;
    const latencyRank = (cand) => {
      const cellKey = `${cand.provider}\u0000${cand.model ?? ""}`;
      /* 最近真实请求撞过 429 的端点：探测再绿也不可信——探测是 1 token 的小请求，
       * 撞不到真实请求的配额墙。排到 rank 2，与探测失败同等对待。 */
      const rl = store.rateLimitedOf(cand.provider, cand.model);
      if (rl) return { rank: 2, ms: Number.MAX_SAFE_INTEGER };
      /* 0.12.0：真实请求的 TTFT 中位数优先（样本 ≥3），探测数据兜底——体感延迟
       * 以真实调用为准，探测只补「没跑过的新端点」。 */
      const passive = store.medianTtftOf(cand.provider, cand.model);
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
      const cap = await capabilityGate(cand, need);
      if (!cap.ok) {
        log(`${routeLabel(cand)} 能力不匹配当前请求（${cap.why}），跳过（不进兜底赌名单）`);
        continue;
      }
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
        const cap = await capabilityGate(cand, need);
        if (!cap.ok) {
          log(`${routeLabel(cand)} 能力不匹配当前请求（${cap.why}），跳过（不进兜底赌名单）`);
          continue;
        }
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
       * 直接交给 contentFallback 终点兜底（普通失败仍赌——端点可能自己好了）。
       * 能力被拒的候选不在此名单（剔除处已当场跳过并记日志）。 */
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

  return { knownProviders, providerModels, eligibleRoute, pickCandidate, routeKey, routeLabel };
}
