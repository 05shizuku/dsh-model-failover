/**
 * 补洞用例（2026-12-09 三路子代理审计产出）：全部按「宿主真实形状」造夹具，
 * 不给自己伪造通道。
 *
 * 三条纪律：
 *  ① Agent 只有 { id, session } —— 宿主 dsh-agent 的 Agent 没有 `model`；
 *  ② sessionController.prompt(request, signal) 第一行就是 signal.throwIfAborted()，夹具照抄；
 *  ③ 只钉结论（哪条通道被调用、几次、计数与上限、promptText），不钉中文档位文案。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, applyConfigPatch, configToJson, resolveConfig } from "../index.js";

const tempDirs = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mfo-gap-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
/** 干跑宏任务：不依赖机器快慢，比睡 20ms 稳。 */
const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0));
};

function hostCtx({ providers = [], models = {}, services = {} } = {}) {
  const hooks = new Map();
  const logs = [];
  const disposers = [];
  const ctx = {
    logger: { info: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push("WARN " + a.join(" ")) },
    llm: {
      listProviders: () => providers.map((id) => ({ id })),
      listModels: async (p) => (models[p] ?? []).map((id) => ({ id }))
    },
    get: (k) => services[k] ?? null,
    effect(fn) {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
      return d;
    },
    on(name, cb) {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(cb);
      return () => {
        const arr = hooks.get(name) ?? [];
        const i = arr.indexOf(cb);
        if (i >= 0) arr.splice(i, 1);
      };
    }
  };
  const dispose = () => {
    for (const d of disposers.splice(0)) {
      try { d(); } catch { /* ignore */ }
    }
    hooks.clear();
  };
  return { ctx, hooks, logs, dispose };
}

/** 真机 Agent：没有 model / model.select。 */
const hostAgent = (id = "s1") => ({ id, session: { id }, inbox: { nextStep: [], nextTurn: [] } });

/** 真机 Session 最小面：surface.nodes + eventAt + deriveEventMessage；append 只记账。 */
function hostSession({ id = "s1", origin, images = 0, bytes = 200_000, header = {} } = {}) {
  const events = new Map();
  events.set(0, {
    type: "user/message",
    seq: 0,
    data: { content: Array.from({ length: images }, (_, i) => ({ type: "image", attachment: { id: `img-${i}`, bytes } })) }
  });
  const appends = [];
  return {
    id,
    header: origin ? { origin } : {},
    appends,
    surface: { nodes: [...events.keys()] },
    eventAt: (seq) => events.get(seq) ?? null,
    snapshotEvents: () => [...events.values()],
    deriveEventMessage: (ev) => ev.data,
    requestHeader: () => (header.provider ? { config: { provider: header.provider, model: header.model } } : undefined),
    append(type, data) { appends.push({ type, data }); }
  };
}

/** 真机 sessionController 契约：selectModel → { selected }；prompt(request, signal) 有 signal 守卫。 */
function hostController({ install = null, selectError = null, promptError = null } = {}) {
  const calls = [];
  return {
    calls,
    async selectModel(request) {
      calls.push({ op: "selectModel", ...request });
      if (selectError) throw selectError;
      const selected = install ? install(request) : { provider: request.provider, model: request.model };
      return { selected };
    },
    async prompt(request, signal) {
      signal.throwIfAborted();
      calls.push({ op: "prompt", ...request, signal });
      if (promptError) throw promptError;
      return { accepted: true };
    }
  };
}

const base = { provider: "a", model: "m1", temperature: 0.3 };
const screening422 = () => ({ code: "PI_AI_ERROR", status: 422, message: '422: {"message":"input rejected by content safety screening"}' });
const emitTurnEnd = (hooks, session, data) => {
  for (const cb of hooks.get("session/event") ?? []) cb(session, { type: "turn/end", data, time: Date.now(), seq: 9999 });
};
const ops = (calls) => calls.map((c) => c.op);
const promptsOf = (calls) => calls.filter((c) => c.op === "prompt");

/* ---------------- 假绿防线 ---------------- */

test("真机 Agent 没有 model.select：普通失败必须走 sessionController.selectModel", async () => {
  const controller = hostController();
  const agent = hostAgent("s1");
  const { ctx, hooks, logs } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller }
  });
  apply(ctx, { dataDir: tempDir() });
  assert.equal("model" in agent, false, "宿主 Agent 没有 model 属性");

  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const act = await hooks.get("agent/request-error")[0](
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "RATE_LIMIT", status: 429, message: "429" } },
    async () => undefined
  );

  assert.equal(act, undefined, "普通失败仍回到 loop 的原错误路径");
  assert.deepEqual(ops(controller.calls), ["selectModel"], "唯一合法通道");
  assert.equal(controller.calls[0].sessionId, "s1");
  assert.deepEqual(
    Object.keys(controller.calls[0]).filter((k) => !["op", "sessionId"].includes(k)).sort(),
    ["model", "provider"],
    "宿主 selectModel 只认这些字段"
  );
  assert.ok(logs.some((l) => l.includes("已把会话切到 b/m1")));
});

test("没有切换通道时绝不谎报成功（空转几个月的同款假绿防线）", async () => {
  const agent = hostAgent("s1");
  const { ctx, hooks, logs } = hostCtx({ providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] }, services: {} });
  apply(ctx, { dataDir: tempDir() });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  await hooks.get("agent/request-error")[0](
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "RATE_LIMIT", status: 429, message: "429" } },
    async () => undefined
  );
  assert.equal(logs.some((l) => l.includes("已把会话切到")), false, "通道不存在就不能打「已切到」");
  assert.ok(logs.some((l) => l.includes("b/m1") && /没能|不可用|失败/.test(l)), "要说清没切成功");
});

test("422 剥图按 sessionId 找会话：agents.get 空手也必须剥", async () => {
  const session = hostSession({ id: "s2", images: 6 });
  const controller = hostController();
  const { ctx, hooks } = hostCtx({
    providers: ["a"], models: { a: ["m1"] },
    services: {
      sessions: { get: (id) => (id === "s2" ? session : undefined) },
      sessionController: controller,
      agents: { get: () => undefined }
    }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { maxImages: 4, maxBytes: 512 * 1024 } });
  await hooks.get("agent/request")[0]({ agent: hostAgent("s2"), turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, session, { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();

  assert.equal(session.appends.length, 1, "有 sessionId 就该剥图");
  assert.deepEqual(session.appends[0].data.targets, [{ seq: 0, imageIndexes: [0, 1, 2, 3] }]);
  assert.deepEqual(ops(controller.calls), ["prompt"], "剥图保住原模型：只递继续，不换源");
});

test("同一 (session, turn) 的 422 turn/end 重放只救援一次", async () => {
  const controller = hostController();
  const agent = hostAgent("s1");
  const { ctx, hooks } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: { get: (id) => (id === "s1" ? agent : undefined) } }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 5, step: 1 }, async () => ({ ...base }));
  const session = hostSession({ id: "s1" });
  emitTurnEnd(hooks, session, { turn: 5, reason: { kind: "error", error: screening422() } });
  emitTurnEnd(hooks, session, { turn: 5, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.deepEqual(ops(controller.calls), ["selectModel", "prompt"], "重放不得双投递");
});

test("递「继续」带真 signal 与唯一 requestId，正文只有配置那句", async () => {
  const controller = hostController();
  const { ctx, hooks } = hostCtx({ services: { sessionController: controller } });
  apply(ctx, { dataDir: tempDir() });
  const session = hostSession({ id: "s1" });
  emitTurnEnd(hooks, session, { turn: 1, reason: { kind: "max-tokens" } });
  await flush();
  emitTurnEnd(hooks, session, { turn: 2, reason: { kind: "max-tokens" } });
  await flush();

  const sent = promptsOf(controller.calls);
  assert.equal(sent.length, 2);
  for (const p of sent) {
    assert.equal(typeof p.signal?.throwIfAborted, "function", "宿主 prompt 第一行是 signal.throwIfAborted()");
    assert.match(p.requestId, /^auto-continue-s1-/);
    assert.equal(p.mode, "queue");
    assert.equal(p.content[0].text, "继续", "正文不能带内部前缀（这条会永久进上下文）");
  }
  assert.notEqual(sent[0].requestId, sent[1].requestId, "rpcId 重用会被宿主静默吞掉");
});

/* ---------------- 救援链边界 ---------------- */

test("selectModel 抛 session/model-unavailable：不递继续，且日志带宿主原话", async () => {
  const hostError = Object.assign(new Error("Select an available model before sending a message."), { code: "session/model-unavailable" });
  const controller = hostController({ selectError: hostError });
  const agent = hostAgent("s1");
  const { ctx, hooks, logs } = hostCtx({
    providers: ["a"], models: { a: ["m1"] },
    services: { sessionController: controller, agents: { get: () => agent } }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, hostSession({ id: "s1" }), { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.equal(promptsOf(controller.calls).length, 0, "没切成功就不递继续");
  assert.ok(logs.some((l) => l.includes("Select an available model")), "把宿主原话带出来，别混成「通道不可用」");
});

test("selectModel 归一化路由：记录以宿主返回的 selected 为准", async () => {
  const controller = hostController({ install: () => ({ provider: "b-official", model: "m1" }) });
  const agent = hostAgent("s1");
  const { ctx, hooks, logs } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: { get: () => agent } }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, hostSession({ id: "s1" }), { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.ok(logs.some((l) => l.includes("b-official/m1")), "宿主归一化后的 provider 才是真实路由");
});

test("sessionController 缺失 / prompt 缺失都不崩，且给可操作告警", async () => {
  for (const services of [{}, { sessionController: {} }]) {
    const { ctx, hooks, logs } = hostCtx({ services });
    apply(ctx, { dataDir: tempDir() });
    const session = hostSession({ id: "s1" });
    emitTurnEnd(hooks, session, { turn: 1, reason: { kind: "max-tokens" } });
    await flush();
    assert.ok(logs.some((l) => l.includes("sessionController 不可用")), "缺通道要明说");
    assert.ok(session.appends.length === 0);
  }
});

test("maxSwitches=0 表示不切换：422 救援也不许偷偷切", async () => {
  const controller = hostController();
  const agent = hostAgent("s1");
  const { ctx, hooks, logs } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: { get: () => agent } }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false }, maxSwitches: 0 });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, hostSession({ id: "s1" }), { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.deepEqual(ops(controller.calls), [], "maxSwitches=0 = 不切换");
  assert.ok(logs.some((l) => l.includes("maxSwitches=0")));
});

test("contentRescue.enabled=false：422 一律不动作", async () => {
  const controller = hostController();
  const agent = hostAgent("s1");
  const { ctx, hooks } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: { get: () => agent } }
  });
  apply(ctx, { dataDir: tempDir(), contentRescue: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, hostSession({ id: "s1" }), { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.deepEqual(ops(controller.calls), []);
});

test("contentFallback=null 只关兜底，不连坐「同模型换源」（复审抓的 P0）", async () => {
  const controller = hostController();
  const agent = hostAgent("s1");
  const { ctx, hooks } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: { get: () => agent } }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false }, contentFallback: null });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, hostSession({ id: "s1" }), { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.deepEqual(ops(controller.calls), ["selectModel", "prompt"], "兜底关了也要换同模型的另一个源");
  assert.equal(controller.calls[0].provider, "b");
});

test("dispose 时正在飞行中的救援不得再动会话", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const controller = hostController();
  const realSelect = controller.selectModel;
  controller.selectModel = async (req) => {
    await gate; // 卡在 await 中间，模拟宿主那边迟迟不返回
    return realSelect(req);
  };
  const agent = hostAgent("s1");
  const { ctx, hooks, dispose } = hostCtx({
    providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: { get: () => agent } }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emitTurnEnd(hooks, hostSession({ id: "s1" }), { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush(); // 让救援进到 await 里面
  dispose();
  release();
  await flush();
  assert.equal(promptsOf(controller.calls).length, 0, "卸载后不许再递「继续」");
});

/* ---------------- HTTP / 配置层 ---------------- */

test("/config 的异常路径：非 JSON 400、超大 body 413、方法 405、信任检查、connection 缺失", async () => {
  const routes = new Map();
  let rejection = null;
  const conn = { requestRejection: () => rejection };
  const { ctx } = hostCtx({
    services: { connection: conn, webServer: { register: (r) => (routes.set(r.path, r.handler), () => {}) } }
  });
  apply(ctx, { dataDir: tempDir() });
  const handler = routes.get("/dsh-model-failover/config");
  assert.ok(handler, "/config 路由没挂上");

  const mkRes = () => ({
    code: 0, body: "", writableEnded: false, headersSent: false, endCount: 0,
    writeHead(c) { this.code = c; this.headersSent = true; },
    end(b) {
      if (this.writableEnded) throw new Error("double end"); // send() 的护栏：真机上会 ERR_HTTP_HEADERS_SENT
      this.endCount += 1;
      this.body = b ?? "";
      this.writableEnded = true;
    }
  });
  const mkReq = (method, chunks = []) => {
    const req = new EventEmitter();
    req.method = method;
    req.resume = () => {};
    req.removeAllListeners = EventEmitter.prototype.removeAllListeners.bind(req);
    if (chunks.length) queueMicrotask(() => { for (const c of chunks) req.emit("data", c); req.emit("end"); });
    return req;
  };

  // ① 非 JSON → 400
  let res = mkRes();
  await handler(mkReq("POST", [Buffer.from("not json")]), res);
  assert.equal(res.code, 400);
  assert.equal(res.endCount, 1, "只发一次响应");
  assert.match(JSON.parse(res.body).error, /正文不是 JSON/);

  // ② 超过 1MB → 413（多 chunk 累积，不掐连接）
  res = mkRes();
  await handler(mkReq("POST", Array.from({ length: 20 }, () => Buffer.alloc(64 * 1024, 0x7b))), res);
  assert.equal(res.code, 413);
  assert.equal(res.endCount, 1);

  // ②b 客户端中途断开 → 499（readBody 的 close 分支）
  res = mkRes();
  const aborted = mkReq("POST");
  queueMicrotask(() => aborted.emit("close"));
  await handler(aborted, res);
  assert.equal(res.code, 499, "断开也要回一个明确状态，别让 handler 永悬");

  // ③ 中文跨 chunk 切断 → 整段还原（读 Buffer 再解码）
  const payload = Buffer.from(JSON.stringify({ autoContinue: { promptText: "接着写🙂" } }), "utf8");
  const cut = payload.indexOf(Buffer.from("接")) + 1;
  res = mkRes();
  await handler(mkReq("POST", [payload.subarray(0, cut), payload.subarray(cut)]), res);
  assert.equal(res.code, 200, res.body);
  assert.equal(JSON.parse(res.body).effective.autoContinue.promptText, "接着写🙂");

  // ④ 方法不对 → 405
  res = mkRes();
  await handler(mkReq("PUT", []), res);
  assert.equal(res.code, 405);

  // ⑤ 信任检查命中 → 403
  rejection = 403;
  res = mkRes();
  await handler(mkReq("GET", []), res);
  assert.equal(res.code, 403);
  rejection = null;

  // ⑥ connection 缺失 → 503
  const routes2 = new Map();
  const { ctx: ctx2 } = hostCtx({ services: { webServer: { register: (r) => (routes2.set(r.path, r.handler), () => {}) } } });
  apply(ctx2, { dataDir: tempDir() });
  res = mkRes();
  await routes2.get("/dsh-model-failover/status")(mkReq("GET", []), res);
  assert.equal(res.code, 503);
});

test("/config POST {reset:true} 清空覆盖层", async () => {
  const routes = new Map();
  const dir = tempDir();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ maxSwitches: 3 }), "utf8");
  const { ctx } = hostCtx({
    services: { connection: { requestRejection: () => null }, webServer: { register: (r) => (routes.set(r.path, r.handler), () => {}) } }
  });
  apply(ctx, { dataDir: dir });
  const handler = routes.get("/dsh-model-failover/config");
  const req = new EventEmitter();
  req.method = "POST";
  req.resume = () => {};
  const res = {
    code: 0, body: "", writableEnded: false, headersSent: false,
    writeHead(c) { this.code = c; },
    end(b) { this.body = b ?? ""; this.writableEnded = true; }
  };
  queueMicrotask(() => { req.emit("data", Buffer.from(JSON.stringify({ reset: true }))); req.emit("end"); });
  await handler(req, res);
  assert.equal(res.code, 200, res.body);
  assert.deepEqual(JSON.parse(res.body).overrides, {}, "覆盖层清空");
});

test("applyConfigPatch：每个键的非法值都被拒且整体不写", () => {
  const cases = [
    [{ enabled: "yes" }, "enabled"],
    [{ autoChain: 1 }, "autoChain"],
    [{ maxSwitches: 1.5 }, "maxSwitches"],
    [{ maxSwitches: 51 }, "maxSwitches"],
    [{ breakerMinutes: -1 }, "breakerMinutes"],
    [{ excludeProviders: 42 }, "excludeProviders"],
    [{ ignoreCodes: 42 }, "ignoreCodes"],
    [{ contentFallback: { provider: "a" } }, "contentFallback"],
    [{ chain: "a/b" }, "chain"],
    [{ imageOffload: [] }, "imageOffload"],
    [{ imageOffload: { maxImages: 51 } }, "imageOffload"],
    [{ imageOffload: { maxBytes: 64 * 1024 * 1024 + 1 } }, "imageOffload"],
    [{ autoContinue: { maxContinues: 21 } }, "autoContinue"],
    [{ autoContinue: { enabled: 1 } }, "autoContinue"],
    [{ contentRescue: { enabled: 1 } }, "contentRescue"]
  ];
  for (const [patch, key] of cases) {
    const r = applyConfigPatch({ enabled: true }, patch);
    assert.equal(r.ok, false, `${JSON.stringify(patch)} 应被拒`);
    assert.deepEqual(r.rejected.map((x) => x.key), [key], `${JSON.stringify(patch)} 应只拒 ${key}`);
    assert.deepEqual(r.overrides, { enabled: true }, "一票否决：被拒时一个键都不写");
  }
  for (const ok of [
    { maxSwitches: 0 },
    { maxSwitches: 50 },
    { imageOffload: { maxImages: 0, maxBytes: 0 } },
    { autoContinue: { maxContinues: 0 } },
    { contentRescue: { enabled: false } }
  ]) {
    assert.equal(applyConfigPatch({}, ok).ok, true, `${JSON.stringify(ok)} 应被接受`);
  }
});

test("configToJson → resolveConfig 往返幂等（设置页读回来的形状能直接吃）", () => {
  const cases = [
    { chain: [{ provider: "a", model: "m" }], excludeProviders: ["x"], ignoreCodes: ["ABORTED"] },
    { contentFallback: null, autoContinue: { promptText: "接着写🙂", maxContinues: 0 } },
    { imageOffload: { enabled: false, maxImages: 0, maxBytes: 0 }, maxSwitches: 0 },
    { ignoreCodes: [1, null] },
    { chain: [{ provider: "a", model: "m" }, { provider: "a", model: "m" }] }
  ];
  for (const raw of cases) {
    const once = resolveConfig(raw);
    const twice = resolveConfig(configToJson(once));
    assert.deepEqual(configToJson(twice), configToJson(once), `往返不幂等：${JSON.stringify(raw)}`);
  }
});

test("readJsonSafe：BOM 照读，真损坏只备份一份且原件保留", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "config.json"), "\uFEFF" + JSON.stringify({ maxSwitches: 4 }), "utf8");
  const { ctx } = hostCtx({ services: {} });
  apply(ctx, { dataDir: dir });
  assert.equal(readdirSync(dir).filter((n) => n.includes(".bak")).length, 0, "BOM 不是损坏");

  const bad = tempDir();
  writeFileSync(join(bad, "config.json"), "{这不是 JSON", "utf8");
  const { ctx: ctx2 } = hostCtx({ services: {} });
  apply(ctx2, { dataDir: bad }); // 不许抛
  assert.equal(readdirSync(bad).filter((n) => n.includes(".bak")).length, 1, "只留一份备份");
  assert.equal(readdirSync(bad).includes("config.json"), true, "原件保留");
});

test("/status 会话表展示最近活跃的 20 条（新→旧）；空 POST {} 不改覆盖层（0.6.2 审查修）", async () => {
  const routes = new Map();
  const dir = tempDir();
  const { ctx, hooks } = hostCtx({
    services: {
      connection: { requestRejection: () => null },
      webServer: { register: (r) => (routes.set(r.path, r.handler), () => {}) },
    },
  });
  apply(ctx, { dataDir: dir });
  const mkRes = () => ({
    code: 0, body: "", writableEnded: false, headersSent: false,
    writeHead(c) { this.code = c; this.headersSent = true; },
    end(b) { this.body = b ?? ""; this.writableEnded = true; },
  });

  // 记账 25 个会话（agent/request 的监听只做记录）；agents 是 LRU，最近活跃在队尾
  for (let i = 1; i <= 25; i += 1) {
    const payload = { agent: hostAgent(`s${String(i).padStart(2, "0")}`), turn: 1 };
    for (const cb of hooks.get("agent/request") ?? []) await cb(payload, async () => ({ provider: "a", model: "m1" }));
  }
  const statusRes = mkRes();
  await routes.get("/dsh-model-failover/status")({ method: "GET" }, statusRes);
  assert.equal(statusRes.code, 200);
  const ids = JSON.parse(statusRes.body).agents.map((a) => a.id);
  assert.equal(ids.length, 20, "只展示 20 条");
  assert.equal(ids[0], "s25", "最近活跃的排最前（原来从头遍历，展示的是最久没动静的那批）");
  assert.equal(ids[19], "s06", "窗口里最老的也该是第 6 个，而不是第 1 个");

  // 空 POST {}：什么都不改——原实现会照写一遍覆盖层文件并记一条「改了配置」的误导日志
  const existedBefore = existsSync(join(dir, "config.json"));
  const req = new EventEmitter();
  req.method = "POST";
  req.resume = () => {};
  req.removeAllListeners = EventEmitter.prototype.removeAllListeners.bind(req);
  const res = mkRes();
  queueMicrotask(() => { req.emit("data", Buffer.from("{}")); req.emit("end"); });
  await routes.get("/dsh-model-failover/config")(req, res);
  assert.equal(res.code, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.deepEqual(body.accepted, [], "空补丁没有键被接受");
  assert.equal(existsSync(join(dir, "config.json")), existedBefore, "空补丁不落盘");
});
