/**
 * RouteHealthStore（0.15.0 从 index.js 机械搬移，行为一字不改）：
 * 统一持有路由健康状态——熔断（阶梯）、独立限流窗口、账户级封锁、被动样本、
 * 本机出口退避——以及「成功清零」的对齐语义。调度（CandidateSelector）与设置页
 * （buildStatus）都只读它，写入只发生在失败记账（recordBreaker）与真实成功
 * （recordSuccess）两个入口。
 */
import { FAILURE_COOLDOWN_MINUTES, classifyFailure } from "./failure-classifier.js";

/** providerRetryAfterMs 扩延熔断的封顶（防一个离谱值把候选钉死几小时） */
export const BREAKER_EXTEND_CAP_MS = 30 * 60_000;

export function createRouteHealthStore({ now = () => Date.now(), log = () => {}, warn = () => {} } = {}) {
  /** `${provider}\u0000${model}` -> { until, code, at, kind, hits } 跨回合熔断：歇着的候选不进轮 */
  const breakers = new Map();
  /** 最近真实请求撞过限流（429/RATE_LIMIT/QUOTA）的端点 -> until(ms)。与熔断分开记：
   *  延迟探测是 1 token 的小请求，永远撞不到真实请求的配额墙——探测再绿的端点，
   *  只要刚被 429 过就不该再被延迟排序推上来（0.9.1 实测教训：nvidia6 探测 409ms
   *  健康、真实请求连续 429，插件按延迟优先把它切成了首选）。 */
  const rateLimitedUntil = new Map();
  /** 0.13.2 账户级封锁（provider → until）：402/余额/quota 是**账户**问题——同一个
   *  账户换什么模型都在撞同一面额度墙。breakers 的键是 provider+model（展示与阶梯
   *  语义），这里补一层 provider 粒度：整组（providerGroups）成员全部封锁、与模型无关。 */
  const accountBlockedUntil = new Map();
  /** 0.12.0 被动样本：每个端点最近 20 次真实请求的 TTFT（毫秒）。探测是 20 tokens 的
   *  小请求，真实 TTFT 才是用户体感的延迟——调度排序优先用它，探测数据兜底。 */
  const routeSamples = new Map(); // key -> { ttft: number[], ok, fail, fails, lastAt }
  const SAMPLE_WINDOW = 20;
  /** 0.13.1 本机出口故障全局退避：死代理/DNS/共享网络挂了不是任何 provider 的错——
   *  不记端点熔断、不级联切换；冷却期内 request-error 直接放行，用户重发即试。
   *  连续命中按指数加长（30s 起步、翻倍、封顶 8 分钟），任一路由真实成功即清零。 */
  let localOutageUntil = 0;
  let localOutageHits = 0;
  const LOCAL_OUTAGE_BASE_MS = 30_000;
  const LOCAL_OUTAGE_CAP_MS = 8 * 60_000;

  const pairKey = (provider, model) => `${provider}\u0000${model}`;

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
    bumpSnapshot();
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

  /** 样本 ≥3 时的真实 TTFT 中位数；不足返回 null（调度退回探测数据）。 */
  function medianTtftOf(provider, model) {
    const s = routeSamples.get(pairKey(provider, model));
    return s && s.ttft.length >= 3 ? medianOf(s.ttft) : null;
  }

  /** 0.12.0 统一状态视图（实时计算，不改存储）：调度与设置页共用一套状态词。
   *  open：熔断未到期；rate_limited：429 窗口内；half_open：熔断过期、等一次成功确认；
   *  degraded：连续失败 ≥2 但还有成功样本；healthy：有样本且未见异常；unknown：零样本。 */
  function stateOf(provider, model) {
    const key = pairKey(provider, model);
    const nowMs = now();
    const bk = breakers.get(key);
    const rl = rateLimitedUntil.get(key);
    if (bk && nowMs < bk.until) {
      return { state: rl && nowMs < rl ? "rate_limited" : "open", until: bk.until, hits: bk.hits ?? 0, kind: bk.kind ?? null };
    }
    if (rl && nowMs < rl) return { state: "rate_limited", until: rl, hits: bk?.hits ?? 0, kind: bk?.kind ?? "rpm" };
    if (bk && (bk.hits ?? 0) > 0) return { state: "half_open", until: 0, hits: bk.hits, kind: bk.kind ?? null };
    const s = routeSamples.get(key);
    if (s && s.fails >= 2) return { state: "degraded", until: 0, hits: 0, kind: null };
    if (s && (s.ok > 0 || s.fail > 0)) return { state: "healthy", until: 0, hits: 0, kind: null };
    return { state: "unknown", until: 0, hits: 0, kind: null };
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
    bumpSnapshot();
    const nowMs = now();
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
      const until = Math.max(nowMs + floorMs, nowMs + kindBaseMs, nowMs + ladder * 60_000, nowMs + extend);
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
      /* 0.13.2：account 级失败升到 provider 粒度封锁——额度墙跟模型无关，
       * 只标 provider+model 的话同一账户换个模型就绕过去了（审查实测）。
       * 到期时间与该路由的熔断一致（含 retryAfter 扩延）。 */
      if (kind === "account") {
        accountBlockedUntil.set(p, until);
        if (accountBlockedUntil.size > 400) {
          const oldestAb = accountBlockedUntil.keys().next().value;
          if (oldestAb !== undefined) accountBlockedUntil.delete(oldestAb);
        }
      }
      /* 限流单独记一笔（窗口至少 5 分钟）：熔断只管「别赌这个端点」，限流还要管
       * 「延迟探测结果不可信」——两个语义不能混。分类后限流类一并覆盖。 */
      if (kind === "rpm" || kind === "tpm" || kind === "account" || kind === "concurrency" ||
          /RATE_LIMIT|QUOTA|TOO_MANY|429/i.test(String(code ?? ""))) {
        rateLimitedUntil.set(key, Math.max(until, nowMs + 5 * 60_000));
        if (rateLimitedUntil.size > 400) {
          const oldest = rateLimitedUntil.keys().next().value;
          if (oldest !== undefined) rateLimitedUntil.delete(oldest);
        }
      }
    }
  }

  /** 剥图救援用：剥图能解的话端点本身没坏，别让它白歇（原 `breakers.delete(pairKey(...))`）。 */
  function clearBreaker(provider, model) {
    if (breakers.delete(pairKey(provider, model))) bumpSnapshot();
  }

  /** 路线是否在「429 冷却」里（限流类熔断未到期，或 5 分钟限流窗口未过）。
   *  冷却中不代发「继续」：那一发就是给上游阶梯 +1 命中。 */
  function routeRateCooling(provider, model) {
    if (!provider || !model) return false;
    const key = pairKey(provider, model);
    const nowMs = now();
    const bk = breakers.get(key);
    if (bk && nowMs < bk.until && /RATE_LIMIT|QUOTA|TOO_MANY|429/i.test(String(bk.code ?? ""))) return true;
    const rl = rateLimitedUntil.get(key);
    return Boolean(rl && nowMs < rl);
  }

  /** 真实成功（流正常结束）的三重对齐：清该端点阶梯命中、解除账户封锁、
   *  复位本机出口退避计数——「一次成功请求清零」与上游惩罚语义对齐。 */
  function recordSuccess(provider, model) {
    if (!provider || !model) return;
    bumpSnapshot();
    const key = pairKey(provider, model);
    const bk = breakers.get(key);
    if (bk && bk.hits) breakers.set(key, { ...bk, hits: 0, until: 0 });
    /* 0.13.2：账户封锁同样由真实成功解除 */
    if (accountBlockedUntil.get(provider)) accountBlockedUntil.delete(provider);
    /* 真实成功 = 本机出口活着：复位全局退避计数（0.13.1） */
    if (localOutageHits > 0 || localOutageUntil > now()) {
      localOutageHits = 0;
      localOutageUntil = 0;
    }
  }

  /** 本机出口退避记账（0.13.1）：连续命中指数加长（30s 起步、翻倍、封顶 8 分钟）。 */
  function extendLocalOutage() {
    const nowMs = now();
    bumpSnapshot();
    localOutageHits += 1;
    const wait = Math.min(LOCAL_OUTAGE_BASE_MS * 2 ** Math.min(localOutageHits - 1, 5), LOCAL_OUTAGE_CAP_MS);
    localOutageUntil = Math.max(localOutageUntil, nowMs + wait);
    return { wait, hits: localOutageHits, until: localOutageUntil };
  }

  function localOutageActive() {
    return now() < localOutageUntil;
  }

  function localOutageUntilMs() {
    return localOutageUntil;
  }

  /* NVIDIA 免费层的惩罚是阶梯式的：分钟窗口内的 429 约 90s 恢复，但连续命中会在
   * 滚动 24 小时窗口上累计升级（2min → 10min → 1h → 1 天），一次成功请求才清零。
   * 固定 5 分钟熔断等于每 5 分钟回去撞一次、把上游阶梯越撞越高——这里跟它对齐：
   * 同一端点连续失败递增冷却（以 breakerMinutes 为下限），成功一次清零。 */
  const BREAKER_LADDER_MINUTES = Object.freeze([2, 10, 60, 1440]);

  /** 候选护栏查询（CandidateSelector 的 eligibleRoute 用）：活跃才返回，否则 0/null。 */
  function accountBlockedOf(provider) {
    const ab = accountBlockedUntil.get(provider);
    return ab && now() < ab ? ab : 0;
  }

  function breakerOf(provider, model) {
    const bk = breakers.get(pairKey(provider, model));
    return bk && now() < bk.until ? bk : null;
  }

  function rateLimitedOf(provider, model) {
    const rl = rateLimitedUntil.get(pairKey(provider, model));
    return rl && now() < rl ? rl : 0;
  }

  function sampleFor(provider, model) {
    return routeSamples.get(pairKey(provider, model));
  }

  /** /status 用：熔断行（含 provider 级账户封锁，model=*）。 */
  function breakerRows() {
    const nowMs = now();
    const alive = [];
    for (const [key, bk] of breakers) {
      /* 0.12.0：过期的熔断记录不再删除——保留 hits 供状态机判定 half_open 与阶梯
       * 递增（删掉就等于重置阶梯，下轮又要从 2 分钟重新爬）。只过滤展示。 */
      if (nowMs >= bk.until) continue;
      const i = key.indexOf("\u0000");
      alive.push({
        provider: key.slice(0, i),
        model: key.slice(i + 1),
        code: bk.code,
        at: bk.at,
        hits: bk.hits ?? 0,
        restMs: bk.until - nowMs
      });
    }
    /* 先全量排序再截前 10（原来先 break 再排序 = 展示的是插入序前 10，不是最久的 10） */
    alive.sort((x, y) => y.restMs - x.restMs);
    /* 0.13.2：账户级封锁（provider 粒度）单独成行——它与模型无关，换模型绕不过去 */
    for (const [provider, until] of accountBlockedUntil) {
      if (nowMs >= until) continue;
      alive.push({ provider, model: "*", code: "ACCOUNT_QUOTA", at: null, hits: null, restMs: until - nowMs });
    }
    alive.sort((x, y) => y.restMs - x.restMs);
    return alive.slice(0, 10);
  }

  function trackedKeys() {
    return new Set([...breakers.keys(), ...routeSamples.keys()]);
  }

  function samplesSnapshot() {
    return [...routeSamples];
  }

  /* ---------------- 0.16.0 持久化快照（纯数据接口，读写盘由 index 负责） ----------------
   * 宿主重启不该把阶梯熔断清零——否则立刻重新撞上游的阶梯惩罚。快照只存**未过期**的
   * 熔断/限流/账户封锁与本机退避；TTFT、日志与短期 UI 状态继续只留内存（重启后样本
   * 从零积累是安全方向）。写入性变更递增 snapshotVersion，index 心跳按版本比对节流写盘。 */
  const SNAPSHOT_VERSION = 1;
  const SNAPSHOT_CAP = 200; // 单表硬上限：未过期条目天然有限，这里是防极端的保险丝
  let snapshotVersionCounter = 0;

  function bumpSnapshot() {
    snapshotVersionCounter += 1;
  }

  function snapshotVersion() {
    return snapshotVersionCounter;
  }

  function exportSnapshot() {
    const nowMs = now();
    const cut = (map, toRow) => {
      const rows = [];
      for (const [key, value] of map) {
        const row = toRow(key, value);
        if (row && row.until > nowMs) rows.push(row);
        if (rows.length >= SNAPSHOT_CAP) break;
      }
      return rows;
    };
    return {
      version: SNAPSHOT_VERSION,
      savedAt: new Date().toISOString(),
      breakers: cut(breakers, (key, bk) => {
        const i = key.indexOf("\u0000");
        if (i <= 0) return null;
        return { provider: key.slice(0, i), model: key.slice(i + 1), kind: bk.kind ?? null, code: bk.code ?? "", until: bk.until, hits: bk.hits ?? 0, at: bk.at ?? null };
      }),
      rateLimited: cut(rateLimitedUntil, (key, until) => {
        const i = key.indexOf("\u0000");
        if (i <= 0) return null;
        return { provider: key.slice(0, i), model: key.slice(i + 1), until };
      }),
      accountBlocked: cut(accountBlockedUntil, (provider, until) => ({ provider, until })),
      localOutage: localOutageUntil > 0 ? { until: localOutageUntil, hits: localOutageHits } : { until: 0, hits: 0 }
    };
  }

  /** 恢复快照：版本不认 / 形状不对 / 全过期 → 降级为「无快照」，绝不抛错。
   *  未过期条目原样写回（hits 保留 = 阶梯续爬，不重置）。 */
  function restoreSnapshot(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, why: "bad-shape" };
    if (data.version !== SNAPSHOT_VERSION) return { ok: false, why: `version 不认（${String(data.version)}）` };
    const nowMs = now();
    const readUntil = (v) => (Number.isFinite(v) && v > nowMs ? Math.floor(v) : 0);
    let breakersRestored = 0;
    let rateLimitedRestored = 0;
    let accountRestored = 0;
    for (const row of Array.isArray(data.breakers) ? data.breakers.slice(0, SNAPSHOT_CAP) : []) {
      if (!row || typeof row.provider !== "string" || !row.provider || typeof row.model !== "string") continue;
      const until = readUntil(row.until);
      if (!until) continue;
      breakers.set(pairKey(row.provider, row.model), {
        at: typeof row.at === "string" ? row.at : new Date().toISOString(),
        code: String(row.code ?? ""),
        kind: typeof row.kind === "string" ? row.kind : null,
        until,
        hits: Number.isFinite(row.hits) && row.hits > 0 ? Math.floor(row.hits) : 1
      });
      breakersRestored += 1;
    }
    for (const row of Array.isArray(data.rateLimited) ? data.rateLimited.slice(0, SNAPSHOT_CAP) : []) {
      if (!row || typeof row.provider !== "string" || !row.provider || typeof row.model !== "string") continue;
      const until = readUntil(row.until);
      if (!until) continue;
      rateLimitedUntil.set(pairKey(row.provider, row.model), until);
      rateLimitedRestored += 1;
    }
    for (const row of Array.isArray(data.accountBlocked) ? data.accountBlocked.slice(0, SNAPSHOT_CAP) : []) {
      if (!row || typeof row.provider !== "string" || !row.provider) continue;
      const until = readUntil(row.until);
      if (!until) continue;
      accountBlockedUntil.set(row.provider, until);
      accountRestored += 1;
    }
    const lo = data.localOutage;
    if (lo && typeof lo === "object" && !Array.isArray(lo)) {
      const until = readUntil(lo.until);
      if (until) {
        localOutageUntil = until;
        localOutageHits = Number.isFinite(lo.hits) && lo.hits > 0 ? Math.floor(lo.hits) : 1;
      }
    }
    bumpSnapshot();
    return { ok: true, restored: { breakers: breakersRestored, rateLimited: rateLimitedRestored, accountBlocked: accountRestored } };
  }

  return {
    pairKey,
    sampleOf,
    recordSample,
    medianOf,
    medianTtftOf,
    sampleFor,
    stateOf,
    recordBreaker,
    clearBreaker,
    routeRateCooling,
    recordSuccess,
    extendLocalOutage,
    localOutageActive,
    localOutageUntilMs,
    accountBlockedOf,
    breakerOf,
    rateLimitedOf,
    breakerRows,
    trackedKeys,
    samplesSnapshot,
    snapshotVersion,
    exportSnapshot,
    restoreSnapshot
  };
}
