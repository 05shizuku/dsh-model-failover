// 0.16.0 从 index.js 纯机械搬移到此（行为一字不改）；测试经 index.js 的 re-export 引用。

function routeLabel(r) {
  return r?.model ? `${r.provider}/${r.model}` : `${r?.provider ?? "?"}/?`;
}
/**
 * RecoveryCoordinator（0.14.0）：每个会话的「失败 → 切路由 → 续跑 → 成功/终止」
 * 串行状态机。替代 st.override「既表示曾经切过、又表示本轮已切好」的双重语义。
 *
 * 状态：idle（无记录）→ switching → switched → continuing → succeeded | failed
 *              ↘ uncertain（超时未决：宿主可能仍会写入）→ switched（晚到确认仍有效）
 *                                            ↘ cancelled（用户手动换模型 / 中止 / 被新操作作废）
 *
 * 三条核心不变量（单测逐条钉死）：
 *  1. 只有 sessionId + turn + operationId 三元组匹配的操作才能推进状态——过期操作的
 *     一切推进请求直接拒绝，状态一字不动；
 *  2. 只有 switched（本轮确实完成路由切换）才允许进 continuing——没确认切过就不许
 *     代发「继续」，宁可让用户手动重发；
 *  3. 晚到与手动不覆盖：插件状态层面，晚到确认不推进已被作废的操作；**宿主副作用层面**，
 *     超时是「未决」而非失败——uncertain 期间禁止新的自动切换与续跑（避免双写竞态），
 *     晚到成功且操作仍有效时按实际宿主路由推进；若用户已手动换模型，用同一合法通道
 *     （sessionController.selectModel）做一次受控补偿，把会话写回用户的选择。
 *
 * 注意：插件无法撤回宿主里已经发生的 agent.model.select 副作用——补偿是唯一的对账手段，
 * 补偿失败时必须明确告诉用户「实际路由可能是 X，请手动确认」，而不是谎报一切正常。
 */
export function createRecoveryCoordinator({ now = () => Date.now(), log = () => {}, warn = () => {}, uncertainGraceMs = 30_000 } = {}) {
  const sessions = new Map(); // sessionId -> rec
  let seq = 0;
  const ACTIVE_STATES = new Set(["switching", "uncertain", "switched", "continuing"]);
  const DEAD_STATES = new Set(["succeeded", "failed", "cancelled"]);
  /** uncertain 的宽容期：宿主晚于这个窗口才确认的，视为挂死，允许新的自动操作接手
   *  （晚到确认仍会被对账/补偿，只是不再阻塞调度）。可注入（测试缩到毫秒级）。 */
  const UNCERTAIN_GRACE_MS = Math.max(1, uncertainGraceMs);

  function nextOpId() {
    seq += 1;
    return `recovery-${seq}`;
  }

  function stateOf(sessionId) {
    return sessions.get(sessionId) ?? null;
  }

  function staleOp(rec, turn, operationId) {
    return !rec || rec.turn !== turn || rec.operationId !== operationId;
  }

  /** 0.14.2：会话级**权威路由**（authorityRoute/authorityVersion）——手动选择与
   *  有效新切换都递增版本更新它；补偿/对账的目标永远是它，而不是某次操作自己的
   *  manualRoute（那是 0.14.1 的盲区：宽容期后新操作接管时，旧操作晚到写入只看得到
   *  manualRoute=null，宿主残留的旧路由没人纠偏）。 */
  function observeManualRoute(sessionId, route) {
    const rec = sessions.get(sessionId);
    if (!rec) return { ok: false, why: "no-operation" };
    if (!route || typeof route.provider !== "string" || !route.provider) return { ok: false, why: "bad-route" };
    const normalized = { provider: route.provider, model: route.model ?? null };
    const cur = rec.authorityRoute;
    if (cur && cur.provider === normalized.provider && (cur.model ?? null) === (normalized.model ?? null)) {
      return { ok: true, changed: false, version: rec.authorityVersion ?? 0 };
    }
    rec.authorityRoute = normalized;
    rec.authorityVersion = (rec.authorityVersion ?? 0) + 1;
    return { ok: true, changed: true, version: rec.authorityVersion };
  }

  /** 开启（或幂等复用）一次恢复操作。同会话已有活跃操作时：同 (turn, opId) 复用；
   *  uncertain 未决且在宽容期内 → 拒绝新操作（宿主可能仍在写旧路由，新切换=双写竞态）；
   *  其余活跃操作作废成 cancelled（新操作优先——不变量 3 的「手动/新操作不回退」）。
   *  权威路由是会话级的：新记录继承旧记录的 authorityRoute/authorityVersion。 */
  function begin(sessionId, turn, operationId = nextOpId()) {
    if (!sessionId) return { ok: false, why: "no-session" };
    const prev = sessions.get(sessionId);
    if (prev && prev.turn === turn && prev.operationId === operationId && ACTIVE_STATES.has(prev.state)) {
      return { ok: true, reused: true, operationId, rec: prev };
    }
    if (prev && prev.state === "uncertain" && now() - (prev.uncertainAt ?? prev.startedAt) < UNCERTAIN_GRACE_MS) {
      return {
        ok: false,
        why: "uncertain-in-flight",
        pendingOperationId: prev.operationId,
        graceRestMs: UNCERTAIN_GRACE_MS - (now() - (prev.uncertainAt ?? prev.startedAt))
      };
    }
    if (prev && ACTIVE_STATES.has(prev.state)) {
      prev.state = "cancelled";
      prev.endedAt = now();
      prev.endWhy = "superseded";
      log(`会话 ${String(sessionId).slice(0, 14)}… 的恢复操作 ${prev.operationId}（turn ${prev.turn}）被新操作 ${operationId}（turn ${turn}）作废`);
    }
    const rec = {
      sessionId,
      turn,
      operationId,
      state: "switching",
      startedAt: now(),
      switchedTo: null,
      endedAt: null,
      endWhy: null,
      lateAcks: 0,
      /* 权威路由跨操作继承（0.14.2）：新操作接管不丢用户最后一次手动选择 */
      authorityRoute: prev?.authorityRoute ?? null,
      authorityVersion: prev?.authorityVersion ?? 0,
      pendingReconcile: false
    };
    sessions.set(sessionId, rec);
    return { ok: true, operationId, rec };
  }

  /** 超时不是失败：宿主可能仍在写入。标 uncertain 后禁止新的自动切换/续跑，
   *  直到晚到确认（推进或对账补偿）或宽容期过后才允许新操作接手。 */
  function markUncertain(sessionId, turn, operationId, why) {
    const rec = sessions.get(sessionId);
    if (staleOp(rec, turn, operationId)) return { ok: false, why: "stale-operation" };
    if (rec.state !== "switching") return { ok: false, why: `state=${rec.state}` };
    rec.state = "uncertain";
    rec.uncertainAt = now();
    rec.endWhy = why ?? "switch-undecided";
    return { ok: true, rec };
  }

  /** 不变量 1：三元组不匹配的推进一律拒绝；不变量 3 的 cancel 后推进也在这里被拦。
   *  0.14.2：有效新切换同时升级权威路由（新操作接管后，晚到的旧写入按它对账）。 */
  function markSwitched(sessionId, turn, operationId, route) {
    const rec = sessions.get(sessionId);
    if (staleOp(rec, turn, operationId)) return { ok: false, why: "stale-operation" };
    if (rec.state !== "switching") return { ok: false, why: `state=${rec.state}` };
    rec.state = "switched";
    rec.switchedTo = route ? { ...route } : null;
    rec.switchedAt = now();
    if (rec.switchedTo?.provider) {
      rec.authorityRoute = { ...rec.switchedTo };
      rec.authorityVersion = (rec.authorityVersion ?? 0) + 1;
    }
    return { ok: true, rec };
  }

  function markSwitchFailed(sessionId, turn, operationId, why) {
    const rec = sessions.get(sessionId);
    if (staleOp(rec, turn, operationId)) return { ok: false, why: "stale-operation" };
    if (rec.state !== "switching") return { ok: false, why: `state=${rec.state}` };
    rec.state = "failed";
    rec.endWhy = why ?? "switch-failed";
    rec.endedAt = now();
    return { ok: true, rec };
  }

  /** 不变量 2：只有 switched（本轮真正完成路由切换）才允许进 continuing。 */
  function beginContinue(sessionId, turn, operationId) {
    const rec = sessions.get(sessionId);
    if (staleOp(rec, turn, operationId)) return { ok: false, why: "stale-operation" };
    if (rec.state !== "switched") {
      return { ok: false, why: `state=${rec.state}（本轮未确认完成路由切换）` };
    }
    rec.state = "continuing";
    rec.continueAt = now();
    return { ok: true, rec };
  }

  /** 收尾：continuing（或还没代发的 switched/switching）→ succeeded / failed。
   *  turn 校验：当前回合严格匹配；唯一放宽是 continuing 允许相邻上一回合——
   *  代发的「继续」开的是新回合（turn N+1），它的收尾要能推进 turn N 开启的操作。
   *  其余 turn 不匹配 = 旧回合的迟来收尾，拒绝（不变量 1）。 */
  function finish(sessionId, turn, outcome, why) {
    const rec = sessions.get(sessionId);
    if (!rec) return { ok: false, why: "stale-operation" };
    const adjacent = rec.state === "continuing" && rec.turn === turn - 1;
    if (rec.turn !== turn && !adjacent) return { ok: false, why: "stale-operation" };
    if (!ACTIVE_STATES.has(rec.state)) return { ok: false, why: `state=${rec.state}` };
    rec.state = outcome === "succeeded" ? "succeeded" : "failed";
    rec.endWhy = why ?? null;
    rec.endedAt = now();
    return { ok: true, rec };
  }

  /** 不变量 3：用户手动换模型 / 用户中止 → 作废当前活跃操作，后续推进全部被拒。
   *  0.14.2：手动路由观察与操作取消**分开**——即使操作已是终态（cancelled/failed/
   *  succeeded），每次新观察到的手动路由也必须更新权威路由（否则「已取消后再次换模型」
   *  会被提前返回丢掉，补偿写回旧的手动选择）；补偿飞行期间再换模型同理由版本轮询兜住。 */
  function cancel(sessionId, why, manualRoute) {
    const rec = sessions.get(sessionId);
    if (!rec) return { ok: false, why: "no-operation" };
    let authorityChanged = false;
    if (manualRoute && typeof manualRoute.provider === "string" && manualRoute.provider) {
      authorityChanged = observeManualRoute(sessionId, manualRoute).changed === true;
    }
    if (!ACTIVE_STATES.has(rec.state)) {
      return { ok: true, alreadyDead: true, authorityChanged, rec };
    }
    rec.state = "cancelled";
    rec.endWhy = why ?? "cancelled";
    rec.endedAt = now();
    return { ok: true, rec, authorityChanged };
  }

  /** 晚到的宿主确认。分四种语义：
   *  - switched + 成功 = 正常路径的幂等确认（非晚到）；
   *  - switching = race 还没出结果，确认在飞（静默）；
   *  - uncertain + 成功 = 超时只是「未决」，宿主实际写成功了——操作仍有效就**按实际
   *    宿主路由推进**（承认事实比坚持猜测正确）；
   *  - 其余（cancelled / stale / 终态）= 只审计，并把**当前权威路由**（0.14.2：
   *    manualRoute 或接管后新操作的 switchedTo）交回调用方做受控对账——
   *    宿主残留的旧路由要用最新权威纠偏，而不是只看某次操作的 manualRoute。 */
  function reconcileLate(sessionId, turn, operationId, outcome) {
    const rec = sessions.get(sessionId);
    if (rec && rec.turn === turn && rec.operationId === operationId) {
      if (rec.state === "switched" && outcome.ok) return { ok: true, idempotent: true };
      if (rec.state === "switching") return { ok: true, stillPending: true }; // race 尚未出结果，确认还在飞
      if (rec.state === "uncertain" && outcome.ok) {
        const lateRoute =
          (outcome.result?.selected && typeof outcome.result.selected.provider === "string"
            ? outcome.result.selected
            : null) ?? rec.switchedTo;
        rec.state = "switched";
        rec.switchedTo = lateRoute ? { ...lateRoute } : rec.switchedTo;
        rec.switchedAt = now();
        rec.endWhy = null;
        /* 晚到写入成为事实 = 它就是新的权威路由（版本递增） */
        if (rec.switchedTo?.provider) {
          rec.authorityRoute = { ...rec.switchedTo };
          rec.authorityVersion = (rec.authorityVersion ?? 0) + 1;
        }
        log(`会话 ${String(sessionId).slice(0, 14)}… 的未决切换 ${operationId} 晚到确认成功（宿主实际写入 ${routeLabel(lateRoute ?? {})}），按事实推进为 switched`);
        return { ok: true, lateConfirmed: true, rec };
      }
    }
    rec && (rec.lateAcks = (rec.lateAcks ?? 0) + 1);
    const authorityRoute = rec?.authorityRoute ?? null;
    const staleRoute = outcome.ok ? (outcome.result?.selected ?? null) : null;
    warn(
      `会话 ${String(sessionId).slice(0, 14)}… 的宿主切换确认晚到（op ${operationId}，turn ${turn}，` +
        `${outcome.ok ? `已写入 ${routeLabel(staleRoute ?? {})}` : `失败：${outcome.error ?? "?"}`}）` +
        `${rec ? `，当前状态 ${rec.state}（op ${rec.operationId}）${authorityRoute ? `，当前权威路由 ${routeLabel(authorityRoute)}` : ""}` : "，无活跃记录"}` +
        `${outcome.ok && authorityRoute ? "——将按当前权威路由做对账写回" : "——只记录，不推进插件状态"}`
    );
    return {
      ok: false,
      stale: true,
      audited: true,
      authorityRoute: authorityRoute && typeof authorityRoute.provider === "string" ? { ...authorityRoute } : null,
      staleRoute: staleRoute && typeof staleRoute.provider === "string" ? { ...staleRoute } : null
    };
  }

  /** 0.14.2：对账推迟标记——晚到确认到达时若新操作仍在 switching/uncertain，
   *  不另起并发补偿（等它 settle 后由 takePendingReconcile 重新入队）。 */
  function markPendingReconcile(sessionId) {
    const rec = sessions.get(sessionId);
    if (rec) rec.pendingReconcile = true;
    return { ok: true };
  }

  function takePendingReconcile(sessionId) {
    const rec = sessions.get(sessionId);
    if (!rec?.pendingReconcile) return false;
    rec.pendingReconcile = false;
    return true;
  }

  /** 状态卡视图：活跃操作 + 最近终态（每会话一条，最多 40 条）。 */
  function rows() {
    const out = [];
    for (const rec of sessions.values()) {
      out.push({
        sessionId: rec.sessionId,
        turn: rec.turn,
        operationId: rec.operationId,
        state: rec.state,
        switchedTo: rec.switchedTo,
        endWhy: rec.endWhy,
        lateAcks: rec.lateAcks ?? 0,
        ageMs: now() - rec.startedAt
      });
    }
    out.sort((a, b) => (a.state === "idle" ? 1 : 0) - (b.state === "idle" ? 1 : 0) || b.ageMs - a.ageMs);
    return out.slice(0, 40);
  }

  function activeCount() {
    let n = 0;
    for (const rec of sessions.values()) if (ACTIVE_STATES.has(rec.state)) n += 1;
    return n;
  }

  /** 表只增不减会常驻内存：终态记录超过上限就丢最早的（活跃记录永不丢）。 */
  function cap(max = 200) {
    const dead = [];
    for (const [id, rec] of sessions) if (DEAD_STATES.has(rec.state)) dead.push(id);
    while (sessions.size > max && dead.length) {
      const oldest = dead.shift();
      sessions.delete(oldest);
    }
  }

  return {
    nextOpId,
    stateOf,
    begin,
    markSwitched,
    markSwitchFailed,
    markUncertain,
    beginContinue,
    finish,
    cancel,
    observeManualRoute,
    markPendingReconcile,
    takePendingReconcile,
    reconcileLate,
    rows,
    activeCount,
    cap
  };
}
