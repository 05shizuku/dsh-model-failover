/**
 * dsh-model-failover 单测：假 ctx 复现 waterfall 洋葱，验证决策与状态机。
 * v0.3.2 契约（适配 DSH 2.0.23-next 的新守卫）：
 * - agent/request 只记账、绝不改写提案（改写一格就被守卫拒收整个回合）；
 * - agent/request-error 里记熔断 → 挑备选 → agent.model.select() 做会话级
 *   持久切换，返回值恒为 downstream（不再有 {kind:"retry"}）；
 * - 内容审查 422 走 contentFallback（终点救援，豁免本回合切换上限）；
 * - 普通失败受 maxSwitches 预算约束，预算尽不再切。
 * 跑法：node --test test/failover.test.mjs
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, applyConfigPatch, classifyFailure, configToJson, resolveConfig } from "../index.js";

/** 临时数据目录：让 apply 别读真机 ~/.dsh/.dsh-model-failover/config.json 的覆盖层。 */
const tempDirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mfo-test-"))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 干跑宏任务：不依赖机器快慢，比 sleep(20) 稳（后者在负载高的机器上会偶发红）。 */
const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0));
};

/** 造一个假 ctx：ctx.on 记录监听；调用方手动按洋葱顺序调用监听器。
 *  默认带一个 sessionController（2026-12-09 审查要求）：宿主真正的切换通道是
 *  `sessionController.selectModel`，`agent.model.select` 在真机上根本不存在——
 *  以前夹具自己造了那条幽灵通道，把「空转几个月」的洞盖住了。 */
function fakeCtx({ providers = [], models = {}, services = {} } = {}) {
  const hooks = new Map();
  const logs = [];
  const effects = [];
  const controller = {
    prompts: [],
    selectModel(args) {
      const agent = agentRegistry.get(args.sessionId);
      if (agent) agent.selects.push({ provider: args.provider, model: args.model });
      selections.push({ ...args });
      return Promise.resolve({ selected: { provider: args.provider, model: args.model } });
    },
    prompt(args, signal) {
      if (signal && typeof signal.throwIfAborted === "function") signal.throwIfAborted();
      controller.prompts.push(args);
      return Promise.resolve({ accepted: true });
    }
  };
  const merged = { sessionController: controller, ...services };
  const ctx = {
    logger: {
      info: (...a) => logs.push(a.join(" ")),
      warn: (...a) => logs.push("WARN " + a.join(" "))
    },
    llm: {
      listProviders: () => providers.map((id) => ({ id })),
      listModels: async (provider) => (models[provider] ?? []).map((id) => ({ id }))
    },
    get: (key) => merged[key] ?? null,
    effect(fn) {
      effects.push(fn);
      return fn();
    },
    on(name, cb) {
      if (!hooks.has(name)) hooks.set(name, []);
      hooks.get(name).push(cb);
    }
  };
  return { ctx, hooks, logs, controller, selections };
}

/** 假 agent：真机 Agent 只有 id + session，**没有** model / model.select。
 *  `selects` 是给断言用的记录器，由 fakeCtx 里的 sessionController 填。 */
const agentRegistry = new Map();
const selections = [];
function fakeAgent(id = "s1") {
  const agent = { id, session: { id }, selects: [] };
  agentRegistry.set(id, agent);
  return agent;
}
/** 每个用例自己清一次，避免跨用例串味 */
function resetAgents() {
  agentRegistry.clear();
  selections.length = 0;
}

const base = { provider: "a", model: "m1", temperature: 0.3 };
const CONTENT_FALLBACK = { provider: "deepseek-account", model: "deepseek-flash" };
const screening422 = (extra = {}) => ({
  code: "PI_AI_ERROR",
  status: 422,
  message: '422: {"message":"input rejected by content safety screening"}',
  ...extra
});

test("resolveConfig：默认值与非法值", () => {
  const cfg = resolveConfig();
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.autoChain, true);
  assert.equal(cfg.maxSwitches, 8);
  assert.equal(cfg.cooldownMinutes, 10);
  assert.equal(cfg.breakerMinutes, 5);
  assert.deepEqual(cfg.chain, []);
  assert.deepEqual(cfg.contentFallback, CONTENT_FALLBACK);
  assert.ok(cfg.ignoreCodes.has("ABORTED"));
  assert.ok(cfg.ignoreCodes.has("CONTEXT_WINDOW_EXCEEDED"));
  const cfg2 = resolveConfig({
    maxSwitches: -2,
    breakerMinutes: -1,
    chain: [{ provider: "p" }, { provider: "q", model: "m" }],
    ignoreCodes: ["X"],
    contentFallback: null
  });
  assert.equal(cfg2.maxSwitches, 8); // 负数视为没配，用默认
  assert.equal(cfg2.breakerMinutes, 5);
  assert.deepEqual(cfg2.chain, [{ provider: "q", model: "m" }]);
  /* 2026-12-09：默认保护只增不减——加自定义码不会把 ABORTED 一起丢掉（否则「按停止」
   * 会被当成失败去切模型）。 */
  assert.ok(cfg2.ignoreCodes.has("ABORTED"), "默认保护仍在");
  assert.ok(cfg2.ignoreCodes.has("X"), "自定义码也在");
  assert.equal(cfg2.contentFallback, null); // 显式 null = 关闭内容兜底
});

test("agent/request 只记账：永远原样放行，绝不改写提案", async () => {
  const { ctx, hooks } = fakeCtx({ providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] } });
  const agent = fakeAgent();
  apply(ctx, { dataDir: tempDir() });
  const req = hooks.get("agent/request")[0];
  const innerCfg = async () => ({ ...base, reasoningEffort: "high" });

  const r1 = await req({ agent, turn: 1, step: 1 }, innerCfg);
  assert.equal(r1.reasoningEffort, "high");
  assert.equal(r1.provider, "a");
  assert.equal(agent.selects.length, 0);
});

test("同模型换源：失败后 agent.model.select() 切到别的 provider 的同名模型", async () => {
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b", "c"],
    models: { a: ["m1"], b: ["m1", "m2"], c: ["m9"] }
  });
  const agent = fakeAgent();
  apply(ctx, { dataDir: tempDir() });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  const innerCfg = async () => ({ ...base });

  // 平时放行
  const r1 = await req({ agent, turn: 1, step: 1 }, innerCfg);
  assert.deepEqual(r1, base);

  // 同模型失败（llm-retry 已放弃：next 返回 undefined）→ select 到 b/m1；返回值恒为 downstream
  const act = await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "RATE_LIMIT", status: 429, message: "429" } },
    async () => undefined
  );
  assert.equal(act, undefined);
  assert.deepEqual(agent.selects, [{ provider: "b", model: "m1" }]);
  assert.ok(logs.some((l) => l.includes("已把会话切到 b/m1") && l.includes("同模型换源")));

  // 请求层永远不改写（新守卫禁止回合内换模型）
  const r2 = await req({ agent, turn: 1, step: 2 }, innerCfg);
  assert.deepEqual(r2, base);

  // b 也失败 → auto 只认同模型（c 只有 m9），a/m1 已试过 → 没有备选，不切
  await err(
    { agent, turn: 1, step: 2, provider: "b", failure: { code: "SERVER", status: 500, message: "500" } },
    async () => undefined
  );
  assert.equal(agent.selects.length, 1);
  assert.ok(logs.some((l) => l.includes("没有可用备选")));
});

test("select 只带 {provider, model}：不把主模型的 reasoningEffort 带进持久选择", async () => {
  const { ctx, hooks } = fakeCtx({ providers: ["a", "b"], models: { a: ["m1"], b: ["m1"] } });
  const agent = fakeAgent();
  apply(ctx, { dataDir: tempDir() });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];

  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base, reasoningEffort: "high" }));
  await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "RATE_LIMIT", status: 429, message: "429" } },
    async () => undefined
  );
  assert.deepEqual(agent.selects, [{ provider: "b", model: "m1" }]);
  assert.deepEqual(Object.keys(agent.selects[0]).sort(), ["model", "provider"]);
});

test("chain 优先于 autoChain；chain 用尽后不再切", async () => {
  const { ctx, hooks } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] }
  });
  const agent = fakeAgent();
  apply(ctx, { dataDir: tempDir(), chain: [{ provider: "c", model: "m9" }] });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  const innerCfg = async () => ({ ...base });

  await req({ agent, turn: 1, step: 1 }, innerCfg);
  await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "AUTH", message: "401" } },
    async () => undefined
  );
  assert.deepEqual(agent.selects, [{ provider: "c", model: "m9" }]);
  // 切换后下一次 request 按会话新选择解析为 c/m9（真实流程：先过 agent/request 记账）
  await req({ agent, turn: 1, step: 2 }, async () => ({ provider: "c", model: "m9", temperature: 0.3 }));
  await err(
    { agent, turn: 1, step: 2, provider: "c", failure: { code: "SERVER", message: "500" } },
    async () => undefined
  );
  assert.equal(agent.selects.length, 1); // c 挂后无备选（m9 只有 c 提供，a/b 只有 m1）
});

test("ignoreCodes 不切换；downstream 有决策时让位", async () => {
  const { ctx, hooks } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] }
  });
  const agent = fakeAgent();
  apply(ctx, { dataDir: tempDir() });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));

  for (const code of ["ABORTED", "CONTEXT_WINDOW_EXCEEDED", "INVALID_REQUEST"]) {
    const act = await err(
      { agent, turn: 1, step: 1, provider: "a", failure: { code, message: code } },
      async () => undefined
    );
    assert.equal(act, undefined, code);
  }
  assert.equal(agent.selects.length, 0);
  // 下游（未来更内层的插件）给出决策时，我们让位且不动手
  const act = await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "RATE_LIMIT", message: "429" } },
    async () => ({ kind: "retry" })
  );
  assert.deepEqual(act, { kind: "retry" });
  assert.equal(agent.selects.length, 0);
});

test("maxSwitches 预算：本回合用尽不再切；新回合重置；内容筛不在 step 内换源", async () => {
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b", "c"],
    models: { a: ["m1"], b: ["m1"], c: ["m1"] }
  });
  const agent = fakeAgent();
  apply(ctx, {
    dataDir: tempDir(),
    maxSwitches: 1,
    chain: [
      { provider: "b", model: "m1" },
      { provider: "c", model: "m1" }
    ]
  });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  const innerCfg = async () => ({ ...base });
  const fail = (turn, step, provider, failure) =>
    err({ agent, turn, step, provider, failure }, async () => undefined);

  await req({ agent, turn: 1, step: 1 }, innerCfg);
  await fail(1, 1, "a", { code: "RATE_LIMIT", status: 429, message: "429" }); // select b（预算 1 用掉）
  assert.deepEqual(agent.selects, [{ provider: "b", model: "m1" }]);
  await fail(1, 2, "b", { code: "SERVER", status: 500, message: "500" }); // 预算尽 → 不切
  assert.equal(agent.selects.length, 1);
  assert.ok(logs.some((l) => l.includes("不再切换") && l.includes("上限 1")));

  // 2026-12-09 架构：422 在 step 内只剥图（这里没有 sessions，剥不动）→ 交给 turn 级救援，
  // 不在这一层换源（换了也不生效：retry 用的是本 step 开头快照的 selection.assembled）
  await fail(1, 3, "b", screening422());
  assert.equal(agent.selects.length, 1, "step 内不换源");
  assert.ok(logs.some((l) => l.includes("交给 turn 级救援")), "日志说明归属");

  // 新回合预算重置，普通失败又能切（b/c 都在熔断里 → 赌一把挑链首 b）
  await fail(2, 1, "c", { code: "SERVER", status: 500, message: "500" });
  assert.equal(agent.selects.length, 2);
  assert.deepEqual(agent.selects[1], { provider: "b", model: "m1" });
  assert.ok(logs.some((l) => l.includes("赌一把")));
});

test("内容审查 422 在 step 内不换模型（换源归 turn 级），普通失败仍换", async () => {
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["z-ai/glm-5.3-flash"] }
  });
  const agent = fakeAgent();
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "b", model: "z-ai/glm-5.3-flash" }]
  });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const act = await err(
    { agent, turn: 1, step: 1, provider: "a", failure: screening422() },
    async () => undefined
  );
  assert.equal(act, undefined, "不返回 retry（没得剥就别白烧一次请求）");
  assert.equal(agent.selects.length, 0, "step 内不换源");
  assert.ok(logs.some((l) => l.includes("交给 turn 级救援")));
});

test("兜底路由与故障路由相同时不空转切换（turn 级救援）", async () => {
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a"],
    models: { a: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), contentFallback: { provider: "a", model: "m1" }, imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const emit = makeEmitter(hooks, agent);
  emit("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.equal(controller.selections.length, 0, "兜底就是自己 → 不写选择");
  assert.equal(controller.prompts.length, 0, "没救成就不递继续");
  assert.ok(logs.some((l) => l.includes("没有能切成功的候选")), "日志说明收敛原因");
});

test("上游换路由（用户手动换模型）放弃已选备选，从新路由重新出发", async () => {
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] }
  });
  const agent = fakeAgent();
  apply(ctx, { dataDir: tempDir(), chain: [{ provider: "b", model: "m1" }] });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];

  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "RATE_LIMIT", message: "429" } },
    async () => undefined
  );
  assert.deepEqual(agent.selects, [{ provider: "b", model: "m1" }]);

  // 用户手动换模型：下一次 request 解析出不同路由 → 放弃备选
  await req({ agent, turn: 1, step: 2 }, async () => ({ provider: "a", model: "m-other", temperature: 0.3 }));
  assert.ok(logs.some((l) => l.includes("放弃已选备选 b/m1")));

  // 新路由再失败：链头 b/m1 仍可用（tried 已随换路由重置）
  await err(
    { agent, turn: 1, step: 3, provider: "a", failure: { code: "SERVER", message: "500" } },
    async () => undefined
  );
  assert.equal(agent.selects.length, 2);
  assert.deepEqual(agent.selects[1], { provider: "b", model: "m1" });
});

test("applyConfigPatch：设置页补丁的校验、null 回落与整体拒绝", () => {
  // 合法补丁：字符串拆列表、"provider/model" 拆链、小写码转大写
  const r1 = applyConfigPatch(
    { enabled: true },
    {
      enabled: false,
      maxSwitches: 7,
      cooldownMinutes: 3,
      excludeProviders: "x、y",
      ignoreCodes: "rate_limit",
      chain: ["a/b/c", { provider: "p", model: "m" }],
    }
  );
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.overrides, {
    enabled: false,
    maxSwitches: 7,
    cooldownMinutes: 3,
    excludeProviders: ["x", "y"],
    ignoreCodes: ["RATE_LIMIT"],
    chain: [
      { provider: "a", model: "b/c" },
      { provider: "p", model: "m" }
    ]
  });

  // null = 删键回落默认（contentFallback 的 null 是显式关闭）
  const r2 = applyConfigPatch({ enabled: false, autoChain: false }, { enabled: null });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.overrides, { autoChain: false });

  // 非法键/非法值：一个都不写
  const r3 = applyConfigPatch({ enabled: true }, { nope: 1, dataDir: "C:/x", maxSwitches: -1 });
  assert.equal(r3.ok, false);
  assert.deepEqual(r3.overrides, { enabled: true });
  assert.deepEqual(r3.rejected.map((x) => x.key), ["nope", "dataDir", "maxSwitches"]);

  // 勾选界面交上来的是数组形状（带首尾空格也裁掉；chain 空数组 = 全不勾）
  const r4 = applyConfigPatch({}, { excludeProviders: ["p1", " p2 "], chain: [] });
  assert.equal(r4.ok, true);
  assert.deepEqual(r4.overrides.excludeProviders, ["p1", "p2"]);
  assert.deepEqual(r4.overrides.chain, []);

  // breakerMinutes 也是可覆盖键，超上限整体拒绝
  const r5 = applyConfigPatch({}, { breakerMinutes: 721 });
  assert.equal(r5.ok, false);
  assert.deepEqual(r5.rejected.map((x) => x.key), ["breakerMinutes"]);
  const r6 = applyConfigPatch({}, { breakerMinutes: 30 });
  assert.equal(r6.ok, true);
  assert.deepEqual(r6.overrides, { breakerMinutes: 30 });
});

test("configToJson：Set 摊平成数组，给设置页看", () => {
  const cfg = resolveConfig({ excludeProviders: ["x"], ignoreCodes: ["ABORTED", "X"] });
  const j = configToJson(cfg);
  assert.deepEqual(j.excludeProviders, ["x"]);
  assert.ok(Array.isArray(j.ignoreCodes));
  assert.deepEqual(j.chain, []);
  assert.deepEqual(j.contentFallback, CONTENT_FALLBACK);
});

test("设置页 /models：按 provider 列模型目录，供勾选界面用", async () => {
  const routes = new Map();
  const { ctx } = fakeCtx({
    providers: ["a", "b", "c"],
    models: { a: ["m1", "m2"], b: [], c: ["z-ai/glm-5.3-flash"] },
    services: {
      connection: { requestRejection: () => null },
      webServer: {
        register: (r) => {
          routes.set(r.path, r.handler);
          return () => {};
        }
      }
    }
  });
  apply(ctx, { dataDir: tempDir() });

  const modelsHandler = routes.get("/dsh-model-failover/models");
  assert.ok(modelsHandler, "/models 路由没挂上");
  const res = {
    writableEnded: false,
    code: 0,
    body: "",
    writeHead(code) {
      this.code = code;
    },
    end(body) {
      this.body = body ?? "";
      this.writableEnded = true;
    }
  };
  await modelsHandler({ method: "GET" }, res);
  assert.equal(res.code, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  const a = j.providers.find((p) => p.provider === "a");
  assert.deepEqual(a.models, ["m1", "m2"]);
  const b = j.providers.find((p) => p.provider === "b");
  assert.deepEqual(b.models, []);
  // model 本身带 '/' 的也能整条报出来（勾选键靠 provider 拆分，不吃亏）
  const c = j.providers.find((p) => p.provider === "c");
  assert.deepEqual(c.models, ["z-ai/glm-5.3-flash"]);
});

test("跨回合熔断：歇着的候选不进轮；全歇着赌一把挑链首；到期自动恢复", async () => {
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b", "c"],
    models: { a: ["m1"], b: ["m1"], c: ["m1"] }
  });
  const agent = fakeAgent();
  apply(ctx, {
    dataDir: tempDir(),
    chain: [
      { provider: "b", model: "m1" },
      { provider: "c", model: "m1" }
    ],
    cooldownMinutes: 0,
    breakerMinutes: 5
  });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  const innerCfg = async () => ({ ...base });
  const fail = (turn, step, provider) =>
    err({ agent, turn, step, provider, failure: { code: "SERVER", status: 500, message: "500" } }, async () => undefined);

  // 回合 1：a 挂 → 链首选 b；b 挂 → 链次选 c
  await req({ agent, turn: 1, step: 1 }, innerCfg);
  await fail(1, 1, "a");
  assert.deepEqual(agent.selects[0], { provider: "b", model: "m1" });
  await fail(1, 2, "b");
  assert.deepEqual(agent.selects[1], { provider: "c", model: "m1" });

  // 回合 2（tried 清零）：c 也挂 → a/b 全在熔断里 → 赌一把挑链首 b，不白撞 a
  await fail(2, 1, "c");
  assert.deepEqual(agent.selects[2], { provider: "b", model: "m1" });
  assert.ok(logs.some((l) => l.includes("熔断") && l.includes("赌一把")), "该有一句赌一把");

  // 6 分钟后熔断到期：同样的失败直接按链序回 b，不再赌
  logs.length = 0;
  const mock = new Date(Date.now() + 6 * 60_000);
  const realNow = Date.now;
  Date.now = () => mock.getTime();
  try {
    await fail(3, 1, "c");
    assert.ok(!logs.some((l) => l.includes("赌一把")), "到期后不该再赌");
    assert.equal(agent.selects.length, 4);
    assert.deepEqual(agent.selects[3], { provider: "b", model: "m1" });
  } finally {
    Date.now = realNow;
  }
});

test("熔断按 provider+model 记；/status 报冷却中的候选；retryAfter 扩延封顶 30 分钟", async () => {
  const routes = new Map();
  const { ctx, hooks } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] },
    services: {
      connection: { requestRejection: () => null },
      webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {}; } }
    }
  });
  const agent = fakeAgent();
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "b", model: "m1" }],
    breakerMinutes: 5
  });
  const req = hooks.get("agent/request")[0];
  const err = hooks.get("agent/request-error")[0];
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  // a/m1 挂，带 40 分钟的 retryAfter（离谱值）→ 熔断扩延被封顶在 30 分钟
  await err(
    {
      agent,
      turn: 1,
      step: 1,
      provider: "a",
      failure: { code: "RATE_LIMIT", status: 429, message: "429", providerRetryAfterMs: 40 * 60_000 }
    },
    async () => undefined
  );
  assert.deepEqual(agent.selects, [{ provider: "b", model: "m1" }]);
  const res = {
    writableEnded: false, code: 0, body: "",
    writeHead(code) { this.code = code; },
    end(body) { this.body = body ?? ""; this.writableEnded = true; }
  };
  await routes.get("/dsh-model-failover/status")({ method: "GET" }, res);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  const rows = j.breakers ?? [];
  assert.equal(rows.length, 1);
  assert.equal(`${rows[0].provider}/${rows[0].model}`, "a/m1");
  assert.ok(rows[0].restMs > 29 * 60_000 && rows[0].restMs <= 30 * 60_000, `扩延应封顶 30 分钟，实际 ${rows[0].restMs}`);
  assert.equal(rows[0].code, "RATE_LIMIT");
});

test("isContentScreeningFailure：识别 pi-ai/422 审查文案，放过普通错误", async () => {
  const mod = await import("../index.js");
  const { isContentScreeningFailure } = mod;
  assert.equal(isContentScreeningFailure({ code: "PI_AI_ERROR", message: '422: {"message":"input rejected by content safety screening"}' }), true);
  assert.equal(isContentScreeningFailure({ message: "422 input rejected by content safety screening" }), true);
  assert.equal(isContentScreeningFailure({ code: "RATE_LIMIT", message: "429 too many requests" }), false);
  assert.equal(isContentScreeningFailure({ code: "SERVER", message: "500 internal" }), false);
  assert.equal(isContentScreeningFailure({}), false);
});

/* ---------------- 内容筛（422）turn 级救援（2026-12-09，v0.5.0） ----------------
 * 真机取证：step 内（agent/request-error 时机）写路由选择会被新版 agent-loop 的
 * selection 守卫拒收，而 agent.model.select() 在宿主根本不存在（旧补丁一直空转）；
 * 合法时机是 turn/end 落完、会话空闲之后 —— 用宿主公开的
 * sessionController.selectModel() 切路由，再往会话递一条「继续」把回合接上。 */

/** 假会话：快照事件 + append 记 image/offload 并回写 offloaded 标记（模拟官方投影）。 */
function fakeSession(imagesPerMessage = 6, bytesEach = 200000, id = "s1") {
  const content = [];
  for (let i = 0; i < imagesPerMessage; i++) content.push({ type: "image", attachment: { id: `img-${i}`, bytes: bytesEach } });
  const events = [{ type: "user/message", seq: 0, data: { content } }];
  const appends = [];
  return {
    id,
    header: {},
    appends,
    snapshotEvents: () => events,
    deriveEventMessage: (ev) => ev.data,
    append(type, data) {
      appends.push({ type, data });
      if (type === "image/offload") {
        for (const t of data.targets) {
          const ev = events.find((e) => e.seq === t.seq);
          const imageBlocks = ev.data.content.filter((b) => b.type === "image");
          for (const idx of t.imageIndexes) imageBlocks[idx].offloaded = true;
        }
      }
    }
  };
}

/** 假 sessionController：selectModel + prompt 双记录器。 */
function fakeSessionController({ withSelect = true } = {}) {
  const prompts = [];
  const selections = [];
  const controller = {
    prompts,
    selections,
    prompt(args) {
      prompts.push(args);
      return Promise.resolve({ ok: true });
    }
  };
  if (withSelect) {
    controller.selectModel = async (args) => {
      selections.push({ ...args });
      return { selected: { provider: args.provider, model: args.model } };
    };
  }
  return controller;
}

/** 假 agent 注册表：只认一个 id（真机上 agents.get(sessionId) 就是这条通道）。 */
const fakeAgents = (agent) => ({ get: (id) => (id === agent.id ? agent : null) });

const routeOf = (s) => `${s.provider}/${s.model}`;

test("turn 级 422 救援：同模型换源优先，切完自动递「继续」", async () => {
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  const req = hooks.get("agent/request")[0];
  await req({ agent, turn: 5, step: 1 }, async () => ({ provider: "a", model: "m1" }));
  const emit = makeEmitter(hooks, agent);

  emit("turn/end", { turn: 5, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.deepEqual(controller.selections.map(routeOf), ["b/m1"], "同模型的另一个源（换个 key 有活路）");
  assert.equal(controller.selections[0].sessionId, "s1", "走会话级选择通道");
  assert.equal(controller.prompts.length, 1, "切完递一条「继续」把回合接上");
  assert.equal(controller.prompts[0].sessionId, "s1");
  /* 正文只发配置那句（默认「继续」）：这条会永久写进账本，不能带救援前缀 */
  assert.equal(controller.prompts[0].content[0].text, "继续", "续写指令走配置原文、无前缀");
  assert.ok(logs.some((l) => l.includes("已把会话切到 b/m1")), "日志说明切换");
  assert.ok(logs.some((l) => l.includes("同模型换源")), "日志说明走的是同模型换源档");
});

test("turn 级 422 救援：没有同模型备源 → contentFallback 终点兜底", async () => {
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a"],
    models: { a: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 3, step: 90 }, async () => ({ ...base }));
  const emit = makeEmitter(hooks, agent);

  emit("turn/end", { turn: 3, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.deepEqual(controller.selections.map(routeOf), [routeOf(CONTENT_FALLBACK)]);
  assert.equal(controller.prompts[0].content[0].text, "继续");
  assert.ok(logs.some((l) => l.includes("内容审查兜底")), "日志说明落到了兜底档");
});

test("turn 级 422 救援：已经在兜底上还被筛 → 不空转（挑中自己就不切）", async () => {
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a"],
    models: { a: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const emit = makeEmitter(hooks, agent);
  emit("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.equal(controller.selections.length, 1);
  // 兜底路由轮到自己被筛：from == contentFallback → 不再写 selection、不再递继续
  emit("turn/end", { turn: 2, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.equal(controller.selections.length, 1, "不重复写选择");
  assert.ok(logs.some((l) => l.includes("没有能切成功的候选")), "日志说明收敛");
});

test("turn 级 422 救援：图片超限时先剥最旧的图保住原模型，并递「继续」", async () => {
  const session = fakeSession(6);
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a"],
    models: { a: ["m1"] },
    services: { sessions: { get: () => session }, sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { maxImages: 4, maxBytes: 512 * 1024 } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const emit = makeEmitter(hooks, session);
  emit("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.equal(session.appends.length, 1, "写了一条 image/offload");
  assert.equal(session.appends[0].type, "image/offload");
  // 6 张 × 200KB = 1.2MB：剥到剩 2 张（0.4MB ≤ 512KB 且 2 ≤ 4）→ 剥最旧的 4 张
  assert.deepEqual(session.appends[0].data.targets, [{ seq: 0, imageIndexes: [0, 1, 2, 3] }], "张数与字节双预算：剥最旧的 4 张");
  assert.equal(controller.selections.length, 0, "模型保住了，不切");
  assert.equal(controller.prompts.length, 1, "剥完递「继续」在原模型上接着跑");
  assert.equal(controller.prompts[0].content[0].text, "继续");
  assert.ok(logs.some((l) => l.includes("在原模型上接着跑")), "日志说明保住原模型、只剥图");
  assert.ok(logs.some((l) => l.includes("剥掉最旧的 4 张")), "日志说明剥图");
});

test("turn 级 422 救援：剥到上限仍被筛 → 退回换模型", async () => {
  const session = fakeSession(6);
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks } = fakeCtx({
    providers: ["a"],
    models: { a: ["m1"] },
    services: { sessions: { get: () => session }, sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { maxImages: 4, maxBytes: 512 * 1024 } });
  const req = hooks.get("agent/request")[0];
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const emit = makeEmitter(hooks, session);
  emit("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } }); // 6→2，保住模型
  await flush();
  await req({ agent, turn: 2, step: 1 }, async () => ({ ...base }));
  emit("turn/end", { turn: 2, reason: { kind: "error", error: screening422() } }); // 已在预算内，没得剥 → 切模型
  await flush();
  assert.equal(session.appends.length, 1, "只剥了一次（第二次已在上限内）");
  assert.deepEqual(controller.selections.map(routeOf), [routeOf(CONTENT_FALLBACK)], "第二次退到换模型");
  assert.equal(controller.prompts.length, 2, "两次都递了「继续」");
});

test("turn 级 422 救援：拿不到会话模型切换通道时只告警不崩", async () => {
  const controller = fakeSessionController({ withSelect: false });
  const agent = fakeAgent("s1");
  agent.model = null;
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a"],
    models: { a: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const emit = makeEmitter(hooks, agent);
  emit("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } });
  await flush();
  assert.ok(logs.some((l) => l.includes("没能切到")), "给出可操作告警");
  assert.ok(
    logs.some((l) => l.includes("宿主没有")),
    "告警要说清是「宿主没有这条通道」而不是「模型不可用」（两者排障方向不同）",
  );
  assert.equal(controller.prompts.length, 0, "没切成功就不递继续（避免原地重复 422）");
});

test("turn 级 422 救援：子代理会话与普通错误都不动", async () => {
  const controller = fakeSessionController();
  const agent = fakeAgent("sub-1");
  const { ctx, hooks } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false } });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const sub = { id: "sub-1", header: { origin: "subagent" } };
  const emitSub = makeEmitter(hooks, sub);
  emitSub("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } });
  // 普通错误（非内容筛）也不该触发救援
  const emitMain = makeEmitter(hooks, agent);
  emitMain("turn/end", { turn: 1, reason: { kind: "error", error: { code: "SERVER", message: "500" } } });
  await flush();
  assert.equal(controller.selections.length, 0, "子代理不换源");
  assert.equal(controller.prompts.length, 0, "普通错误不递继续");
});

test("turn 级 422 救援：连续救援有硬顶，达上限后停手", async () => {
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b", "c"],
    models: { a: ["m1"], b: ["m1"], c: ["m1"] },
    services: { sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: false }, maxSwitches: 1 }); // 硬顶 = 1 + 2 = 3
  const req = hooks.get("agent/request")[0];
  const emit = makeEmitter(hooks, agent);
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  emit("turn/end", { turn: 1, reason: { kind: "error", error: screening422() } }); // → b/m1
  await flush();
  await req({ agent, turn: 2, step: 1 }, async () => ({ ...base }));
  emit("turn/end", { turn: 2, reason: { kind: "error", error: screening422() } }); // → c/m1
  await flush();
  await req({ agent, turn: 3, step: 1 }, async () => ({ ...base }));
  emit("turn/end", { turn: 3, reason: { kind: "error", error: screening422() } }); // → 兜底
  await flush();
  assert.deepEqual(controller.selections.map(routeOf), ["b/m1", "c/m1", routeOf(CONTENT_FALLBACK)]);
  await req({ agent, turn: 4, step: 1 }, async () => ({ ...base }));
  emit("turn/end", { turn: 4, reason: { kind: "error", error: screening422() } }); // 第 4 次被硬顶挡住
  await flush();
  assert.equal(controller.selections.length, 3, "达上限后不再切");
  assert.ok(logs.some((l) => l.includes("停止自动救援")), "日志说明硬顶");
});

/* ---------------- 输出截断自动续写（2026-12-05 并入，v0.4.0） ---------------- */

/** 假 sessionController：prompt 记录。 */
function fakePromptController() {
  const prompts = [];
  return {
    prompts,
    prompt(args) { prompts.push(args); return Promise.resolve({ ok: true }) }
  };
}
/** 假会话事件发射：喂给全部 session/event 监听器。 */
function makeEmitter(hooks, session) {
  return (type, data) => {
    const ev = { type, data, time: Date.now(), seq: 9999 }
    for (const cb of hooks.get("session/event") ?? []) cb(session, ev)
  }
}

test("输出截断（max-tokens）→ 自动递「继续」（正文无前缀）", async () => {
  const controller = fakePromptController()
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 10, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 1, "递了一条续写")
  assert.equal(controller.prompts[0].sessionId, agent.id)
  assert.equal(controller.prompts[0].content[0].text, "继续", "正文只发配置那句（它会永久进上下文）")
})

test("连续截断 3 次后停止（防循环上限）", async () => {
  const controller = fakePromptController()
  const { ctx, hooks, logs } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  emit("turn/end", { turn: 2, reason: { kind: "max-tokens" } })
  emit("turn/end", { turn: 3, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 3, "递满 3 条")
  emit("turn/end", { turn: 4, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 3, "第 4 次被上限挡住")
  assert.ok(logs.some((l) => l.includes("停止续写")), "日志说明已达上限")
})

test("正常完成清零计数：截断→续→完成→再截断重新计", async () => {
  const controller = fakePromptController()
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  emit("turn/end", { turn: 2, reason: { kind: "completed" } })
  await flush()
  emit("turn/end", { turn: 3, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 2, "清零后重新计")
  assert.equal(controller.prompts[1].content[0].text, "继续", "第二段还是同一句指令")
})

test("error / aborted / 无关事件不触发", async () => {
  const controller = fakePromptController()
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 1, reason: { kind: "error", error: { message: "x" } } })
  emit("turn/end", { turn: 2, reason: { kind: "aborted", reason: { kind: "user" } } })
  emit("turn/end", { turn: 3, reason: { kind: "completed" } })
  emit("assistant/message", { turn: 4 })
  emit("model/selection", { provider: "a" })
  await flush()
  assert.equal(controller.prompts.length, 0, "只有 max-tokens 才续写")
})

test("递送失败不占额度，enabled=false 关掉不触发", async () => {
  let fail = true
  const controller = { prompts: [], prompt(args) { if (fail) return Promise.reject(new Error("递送失败")); controller.prompts.push(args); return Promise.resolve({ ok: true }) } }
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 0, "失败的递送不算")
  fail = false
  emit("turn/end", { turn: 2, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 1, "额度没被失败占用，第二次递出")
  // enabled=false（覆盖层）
  const cfgFile = join(tempDir(), "config.json")
  const { writeFileSync } = await import("node:fs")
  writeFileSync(cfgFile, JSON.stringify({ autoContinue: { enabled: false } }))
  const { ctx: ctx2, hooks: hooks2 } = fakeCtx({ services: { sessionController: fakePromptController() } })
  const agent2 = fakeAgent()
  apply(ctx2, { dataDir: join(cfgFile, "..") })
  const emit2 = makeEmitter(hooks2, agent2)
  emit2("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(ctx2.get("sessionController").prompts.length, 0, "enabled=false 不触发")
})

test("不同会话的续写计数互不干扰；/status 带 autoContinue 状态", async () => {
  const controller = fakePromptController()
  /* webServer 必须在 apply 之前就位：注册发生在 apply 里，事后塞进去是挂不上的
     （以前这段用 `if (st)` 兜着，等于整段没跑——2026-12-09 复审抓的假绿）。 */
  const routes = new Map()
  const { ctx, hooks } = fakeCtx({
    services: {
      sessionController: controller,
      connection: { requestRejection: () => null },
      webServer: { register: (r) => (routes.set(r.path, r), () => {}) },
    },
  })
  const agentA = fakeAgent("session-a")
  const agentB = fakeAgent("session-b")
  apply(ctx, { dataDir: tempDir() })
  const emitA = makeEmitter(hooks, agentA)
  const emitB = makeEmitter(hooks, agentB)
  emitA("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  emitB("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 2, "两个会话各自 1 次")
  assert.deepEqual(controller.prompts.map((p) => p.sessionId).sort(), ["session-a", "session-b"])

  const st = routes.get("/dsh-model-failover/status")
  assert.ok(st, "/status 路由挂上了")
  const fakeRes = { statusCode: 0, body: "", headersSent: false, writableEnded: false, writeHead() { this.headersSent = true }, end(b) { this.body = b; this.writableEnded = true } }
  await st.handler({ method: "GET" }, fakeRes)
  const body = JSON.parse(fakeRes.body)
  assert.equal(body.autoContinue.enabled, true)
  assert.equal(body.autoContinue.maxContinues, 3)
  assert.equal(body.autoContinue.promptText, "继续")
  assert.deepEqual(body.autoContinue.actives.map((a) => a.sessionId).sort(), ["session-a", "session-b"])
})

test("剥图投影可用性钉：image/offload 事件写入后消息块的 offloaded 标记被真实投影处理（防 helper 再丢）", async () => {
  // 会话里写过 offload 事件且投影真注册了——宿主 deriveMessages 才会把图换占位。
  // 这条钉的是「投影实现完整」：如果 offloadMessageImages helper 再次缺失，
  // 假 session 的 append 会因投影抛错而失败，此测试红。
  const controller = fakePromptController()
  const { ctx, hooks } = fakeCtx({
    services: {
      sessionController: controller,
      sessions: {
        registerMessageProjection(proj) {
          // 记录注册的投影，测试末尾直接调它验证行为
          ctx.__projection = proj
          return () => {}
        },
      },
    }
  })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const proj = ctx.__projection
  assert.ok(proj, "剥图投影已注册")
  assert.equal(proj.type, "image/offload")
  // 真实形状的消息（两条 image 块）+ 一个 offload 事件
  const seq = 221
  const message = { role: "user", content: [
    { type: "image", attachment: { id: "a", bytes: 1000 } },
    { type: "text", text: "截图" },
    { type: "image", attachment: { id: "b", bytes: 2000 } },
  ] }
  const context = { events: [{ type: "user/message", seq, data: message }], baseSeq: seq, nodes: new Set([seq]), messages: new Map() }
  const out = proj.project({ type: "image/offload", data: { targets: [{ seq, imageIndexes: [1] }] } }, context)
  const projected = out.get(seq)
  assert.ok(projected, "投影返回该 seq 的消息")
  assert.equal(projected.content[2].offloaded, true, "第 2 个图片块被标记 offloaded")
  assert.equal(projected.content[0].offloaded, undefined, "第 1 个图片块不受影响")
  assert.equal(projected.content[1].type, "text", "文本块原样")
  // 输入消息已带 offloaded 标记（重复剥同一张）→ 官方同款校验要抛
  const preMarked = new Map()
  preMarked.set(seq, { ...message, content: message.content.map((b, i) => (i === 2 ? { ...b, offloaded: true } : b)) })
  assert.throws(
    () => proj.project({ type: "image/offload", data: { targets: [{ seq, imageIndexes: [1] }] } }, { ...context, messages: preMarked }),
    /already offloaded/,
    "对已 offloaded 的图重复剥要抛错"
  )
  // 幂等重放：同一事件多次 project（宿主恢复时重放），每次从原始消息出发都成功
  const again = proj.project({ type: "image/offload", data: { targets: [{ seq, imageIndexes: [1] }] } }, context)
  assert.equal(again.get(seq).content[2].offloaded, true, "纯函数重放幂等")
})

/* ---------------- 第二轮修复的钉（审查轮发现的问题逐条回收） ---------------- */

test("ignoreCodes 清空 = 回落默认保护（不再存全不忽略）", () => {
  const r = applyConfigPatch({ ignoreCodes: ["ABORTED"] }, { ignoreCodes: "" })
  assert.equal(r.ok, true)
  assert.equal("ignoreCodes" in r.overrides, false, "空串删覆盖层键，回落补丁默认")
  const r2 = applyConfigPatch({}, { ignoreCodes: [] })
  assert.equal("ignoreCodes" in r2.overrides, false, "空数组同款")
  const r3 = applyConfigPatch({}, { ignoreCodes: ["SERVER"] })
  assert.deepEqual(r3.overrides.ignoreCodes, ["SERVER"], "非空照常存")
})

test("readJsonSafe：损坏的 config.json 复制一份 .bak、原件保留，且错误可见", async () => {
  const { mkdtempSync, writeFileSync, readdirSync, existsSync, readFileSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), "ac-bak-"))
  const file = join(dir, "config.json")
  writeFileSync(file, "{这不是 JSON")
  const { apply } = await import("../index.js")
  const { ctx, hooks } = fakeCtx({ services: {} })
  apply(ctx, { dataDir: dir })
  const baks = readdirSync(dir).filter((n) => n.startsWith("config.json") && n.includes(".bak"))
  assert.equal(baks.length, 1, "损坏内容被复制成 .bak")
  assert.equal(existsSync(file), true, "原件保留（隔离不能变成唯一副本）")
  assert.equal(readFileSync(file, "utf8"), "{这不是 JSON", "原件内容原样")
})

test("readJsonSafe：带 BOM 的 config.json 照常读出（PowerShell 5.1 就写 BOM）", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), "ac-bom-"))
  const file = join(dir, "config.json")
  writeFileSync(file, "\uFEFF" + JSON.stringify({ autoContinue: { promptText: "继续" } }), "utf8")
  const { apply } = await import("../index.js")
  const { ctx, hooks } = fakeCtx({ services: {} })
  apply(ctx, { dataDir: dir })
  // 不刷 warn、不隔离：BOM 是合法的可剥离前缀
  const { readdirSync } = await import("node:fs")
  const baks = readdirSync(dir).filter((n) => n.includes(".bak"))
  assert.equal(baks.length, 0, "BOM 不该被当成损坏")
})

test("截断续写的 turn 级幂等：同一回合重复投递不双递", async () => {
  const controller = fakePromptController()
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 10, reason: { kind: "max-tokens" } })
  emit("turn/end", { turn: 10, reason: { kind: "max-tokens" } }) // 事件重放防护
  await flush()
  assert.equal(controller.prompts.length, 1, "同回合重复投递幂等跳过")
  emit("turn/end", { turn: 11, reason: { kind: "max-tokens" } }) // 新回合正常再续
  await flush()
  assert.equal(controller.prompts.length, 2, "新回合的截断照常续写")
})

test("prompt 同步抛错不占额度（与异步 reject 同款退款）", async () => {
  let syncThrow = true
  const controller = { prompts: [], prompt(args) { if (syncThrow) throw new Error("同步炸"); controller.prompts.push(args); return Promise.resolve({ ok: true }) } }
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const emit = makeEmitter(hooks, agent)
  emit("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  syncThrow = false
  emit("turn/end", { turn: 2, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 1, "同步炸没占额度，第二次递出")
  assert.ok(true)
})

test("子代理（subagent origin）会话的截断不自动续写（父代理已拿部分结果，续写错位）", async () => {
  const controller = fakePromptController()
  const { ctx, hooks } = fakeCtx({ services: { sessionController: controller } })
  const agent = fakeAgent()
  apply(ctx, { dataDir: tempDir() })
  const sub = { id: "session-sub", header: { origin: "subagent" } }
  const emitSub = (type, data) => {
    const ev = { type, data, time: Date.now(), seq: 9998 }
    for (const cb of hooks.get("session/event") ?? []) cb(sub, ev)
  }
  const emit = makeEmitter(hooks, agent)
  emitSub("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 0, "子代理会话不递「继续」")
  emit("turn/end", { turn: 1, reason: { kind: "max-tokens" } })
  await flush()
  assert.equal(controller.prompts.length, 1, "主会话照常续写")
})

/* ---------------------------------------------------------------- 延迟探测（0.7.0） */

/** 带 webServer/connection 的 fakeCtx：路由被收进 Map（与 /models 用例同款）。 */
function routeCtx(extra = {}) {
  const routes = new Map();
  const base = fakeCtx({
    ...extra,
    services: {
      connection: { requestRejection: () => null },
      webServer: {
        register: (r) => {
          routes.set(r.path, r.handler);
          return () => {};
        },
      },
      ...(extra.services ?? {}),
    },
  });
  return { ...base, routes };
}

function fakeRes() {
  return {
    writableEnded: false,
    code: 0,
    body: "",
    writeHead(code) {
      this.code = code;
    },
    end(body) {
      this.body = body ?? "";
      this.writableEnded = true;
    },
  };
}

test("resolveConfig：latency 默认值与非法值回落", () => {
  assert.deepEqual(resolveConfig().latency, { enabled: false, timeoutMs: 8000, mode: "call", intervalMinutes: 0 });
  const cfg = resolveConfig({ latency: { enabled: true, timeoutMs: 99, mode: "nope", intervalMinutes: -3 } });
  assert.equal(cfg.latency.enabled, true);
  assert.equal(cfg.latency.timeoutMs, 8000, "超范围 timeoutMs 回默认");
  assert.equal(cfg.latency.mode, "call", "非法 mode 回默认");
  assert.equal(cfg.latency.intervalMinutes, 0, "负间隔回默认");
});

test("applyConfigPatch：latency 校验（整键拒绝、null 回落）", () => {
  const ok = applyConfigPatch({}, { latency: { enabled: true, timeoutMs: 5000, mode: "catalog", intervalMinutes: 30 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.overrides.latency, { enabled: true, timeoutMs: 5000, mode: "catalog", intervalMinutes: 30 });
  const bad = applyConfigPatch({}, { latency: { timeoutMs: 5000, mode: "nope", intervalMinutes: 30 } });
  assert.equal(bad.ok, false, "非法 mode 整键拒绝（一个都不写）");
  assert.deepEqual(bad.rejected, [{ key: "latency", why: "latency.mode 要 call 或 catalog" }]);
  assert.equal("latency" in bad.overrides, false);
  const reset = applyConfigPatch({ latency: { enabled: true, timeoutMs: 5000, mode: "call", intervalMinutes: 1 } }, { latency: null });
  assert.equal(reset.ok, true);
  assert.equal("latency" in reset.overrides, false, "null = 删键回落默认");
});

test("延迟探测 /probe：真实请求取首个 chunk 停表；/status 带 latency 形状", async () => {
  const streams = [];
  const { ctx, routes } = routeCtx({ providers: ["a"] });
  ctx.llm.stream = async function* (opts) {
    streams.push(opts);
    await sleep(15);
    yield { type: "text-delta", index: 0, text: "ok" };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "a", model: "m1" }],
    contentFallback: null,
    latency: { enabled: false, timeoutMs: 5000, mode: "call", intervalMinutes: 0 },
  });

  const res = fakeRes();
  await routes.get("/dsh-model-failover/probe")({ method: "POST" }, res);
  assert.equal(res.code, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.equal(j.started, true);
  const row = j.latency.rows[0];
  assert.equal(row.provider, "a");
  assert.equal(row.model, "m1");
  assert.equal(row.ok, true);
  assert.ok(Number.isFinite(row.ms) && row.ms >= 0, "首响应毫秒数");
  assert.equal(row.mode, "call");
  assert.equal(streams.length, 1, "一条目标一个探测请求");
  assert.equal(streams[0].maxTokens, 1, "探测请求 maxTokens=1（成本压到最低）");
  assert.equal(streams[0].model, "m1");

  const statusRes = fakeRes();
  await routes.get("/dsh-model-failover/status")({ method: "GET" }, statusRes);
  const st = JSON.parse(statusRes.body);
  assert.equal(st.latency.running, false, "跑完就不在 running");
  assert.ok(st.latency.lastRun, "lastRun 有值");
  assert.equal(st.latency.rows[0].ok, true);
});

test("延迟探测：流内 finish error 算失败并带出原因（不假装是通的）", async () => {
  const { ctx, routes } = routeCtx({ providers: ["a"] });
  ctx.llm.stream = async function* () {
    yield { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR", message: "422: rejected by content safety screening" } } };
  };
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "a", model: "m1" }],
    contentFallback: null,
    latency: { enabled: false, timeoutMs: 5000, mode: "call", intervalMinutes: 0 },
  });
  const res = fakeRes();
  await routes.get("/dsh-model-failover/probe")({ method: "POST" }, res);
  const j = JSON.parse(res.body);
  const row = j.latency.rows[0];
  assert.equal(row.ok, false);
  assert.ok(/PI_AI_ERROR/.test(row.error), "错误里带上游失败码");
  assert.ok(/content safety/.test(row.error), "错误里带上游消息");
  assert.equal(row.ms, null, "失败行没有毫秒数");
});

test("延迟探测：链与兜底都空 + autoChain 开 → 逐 provider 测目录（catalog，不发真实请求）", async () => {
  const { ctx, routes } = routeCtx({ providers: ["a", "b"], models: { a: ["m1"] } });
  let streamCalled = 0;
  ctx.llm.stream = () => {
    streamCalled += 1;
    return (async function* () {});
  };
  apply(ctx, {
    dataDir: tempDir(),
    chain: [],
    contentFallback: null,
    autoChain: true,
    latency: { enabled: false, timeoutMs: 5000, mode: "call", intervalMinutes: 0 },
  });
  const res = fakeRes();
  await routes.get("/dsh-model-failover/probe")({ method: "POST" }, res);
  const j = JSON.parse(res.body);
  assert.equal(j.latency.rows.length, 2, "a、b 各一条目录目标");
  for (const row of j.latency.rows) {
    assert.equal(row.model, null);
    assert.equal(row.mode, "catalog", "没有模型粒度的目标只能测目录");
    assert.equal(row.ok, true);
  }
  const a = j.latency.rows.find((r) => r.provider === "a");
  const b = j.latency.rows.find((r) => r.provider === "b");
  assert.ok(a.ms <= b.ms + 5, "通的目录按快慢排序（a 列出了模型，b 也通）");
  assert.equal(streamCalled, 0, "catalog 目标绝不发真实推理请求");
});

test("延迟探测：挂死的流走硬顶超时；期间再点不重复跑（started=false）", async () => {
  const { ctx, routes } = routeCtx({ providers: ["a"] });
  /* 永不产出也永不结束的流（适配器不接 signal 的最坏情形）：靠外层硬顶兜底收场 */
  ctx.llm.stream = () => ({
    [Symbol.asyncIterator]() {
      return { next: () => new Promise(() => {}) };
    },
  });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "a", model: "m1" }],
    contentFallback: null,
    latency: { enabled: false, timeoutMs: 1000, mode: "call", intervalMinutes: 0 },
  });
  const probe = routes.get("/dsh-model-failover/probe");
  const res1 = fakeRes();
  const p1 = probe({ method: "POST" }, res1);
  await flush();
  const res2 = fakeRes();
  await probe({ method: "POST" }, res2);
  const j2 = JSON.parse(res2.body);
  assert.equal(j2.started, false, "上一轮还在跑：不再并发开第二轮");
  assert.ok(j2.note, "给按钮一个能看见的解释");
  await p1;
  const j1 = JSON.parse(res1.body);
  assert.equal(j1.ok, true);
  const row = j1.latency.rows[0];
  assert.equal(row.ok, false);
  assert.ok(/硬顶兜底/.test(row.error), `挂死流按外层硬顶收场（实际：${row.error}）`);
});

test("延迟探测接口形状：GET /latency 只读；GET /probe 405", async () => {
  const { ctx, routes } = routeCtx({ providers: ["a"] });
  apply(ctx, { dataDir: tempDir(), chain: [], contentFallback: null, autoChain: false });
  const res = fakeRes();
  await routes.get("/dsh-model-failover/latency")({ method: "GET" }, res);
  assert.equal(res.code, 200);
  const j = JSON.parse(res.body);
  assert.equal(j.ok, true);
  assert.deepEqual(j.latency, { running: false, lastRun: null, rows: [] }, "没测过时是干净的空状态");
  assert.deepEqual(j.config, { enabled: false, timeoutMs: 8000, mode: "call", intervalMinutes: 0 }, "顺带回当前生效的 latency 配置");
  const res405 = fakeRes();
  await routes.get("/dsh-model-failover/probe")({ method: "GET" }, res405);
  assert.equal(res405.code, 405, "探测只接受 POST");
});

/* ---------------------------------------------------------------- 延迟巡检自动切换（0.8.0） */

/** 按 provider 分流的假流：a 必死（流内 finish error），b 12ms、c 70ms 活；记录每次调用。 */
function streamSpy() {
  const calls = [];
  const fn = async function* (opts) {
    calls.push({ ...opts });
    if (opts.provider === "a") {
      yield { type: "finish", reason: { kind: "error", failure: { code: "TIMEOUT", message: "upstream timeout" } } };
      return;
    }
    await sleep(opts.provider === "b" ? 12 : 70);
    yield { type: "text-delta", index: 0, text: "pong" };
  };
  fn.calls = calls;
  return fn;
}

/** 巡检用例公共装置：会话 s1 通过 agent/request 记账把 currentRoute 钉在指定路由上。 */
function shiftFixture({ chain, autoShift, excludeProviders = [], route = { provider: "a", model: "mDead" }, agentStatus } = {}) {
  resetAgents();
  const agent = fakeAgent("s1");
  if (agentStatus) agent.status = agentStatus;
  const stream = streamSpy();
  const { ctx, hooks, routes } = routeCtx({ services: { agents: { get: (id) => (id === "s1" ? agent : null) } } });
  ctx.llm.stream = stream;
  apply(ctx, {
    dataDir: tempDir(),
    chain,
    contentFallback: null,
    autoChain: false,
    autoShift,
    latency: { enabled: false, timeoutMs: 5000, mode: "call", intervalMinutes: 0 },
    ...(excludeProviders.length ? { excludeProviders } : {}),
  });
  const setRoute = async (to, turn = 1) => {
    await hooks.get("agent/request")[0]({ agent, turn, step: 1 }, async () => ({ ...to }));
  };
  const probe = async () => {
    const res = fakeRes();
    await routes.get("/dsh-model-failover/probe")({ method: "POST" }, res);
    return JSON.parse(res.body);
  };
  const status = async () => {
    const res = fakeRes();
    await routes.get("/dsh-model-failover/status")({ method: "GET" }, res);
    return JSON.parse(res.body);
  };
  return { agent, stream, setRoute, probe, status };
}

test("延迟巡检：会话踩在死路上 → 自动切到实测最快的健康备选（不是链首）", async () => {
  const { agent, stream, setRoute, probe, status } = shiftFixture({
    chain: [{ provider: "b", model: "m2" }, { provider: "c", model: "m3" }],
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 5 },
  });
  await setRoute({ provider: "a", model: "mDead" });
  const j = await probe();

  assert.equal(agent.selects.length, 1, "切了一次");
  assert.deepEqual(agent.selects[0], { provider: "b", model: "m2" }, "切到实测最快的 b（12ms）——链首语义在这里让位给实测延迟");
  assert.ok(j.latency.rows.some((r) => r.provider === "a" && r.model === "mDead"), "会话当前路线被纳入探测目标（否则死路永远测不到）");
  assert.ok(stream.calls.every((c) => c.maxTokens === 1), "探测请求保持 maxTokens=1");
  const st = await status();
  assert.equal(st.autoShift.enabled, true);
  assert.equal(st.autoShift.cooldowns.length, 1, "冷却登记");
  assert.equal(st.recent[0].from, "a/mDead");
  assert.match(st.recent[0].why, /延迟巡检/, "切换记录可归因");
});

test("延迟巡检：健康路线延迟再高也不碰（延迟不是切换理由）", async () => {
  const { agent, setRoute, probe } = shiftFixture({
    chain: [{ provider: "b", model: "m2" }, { provider: "c", model: "m3" }],
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 5 },
  });
  await setRoute({ provider: "c", model: "m3" }); // c 探测是通的（70ms，慢但活）
  await probe();
  assert.equal(agent.selects.length, 0, "健康的当前路线不许动——否则每 5 分钟乒乓一次");
});

test("延迟巡检：冷却期内不重复切", async () => {
  const { agent, setRoute, probe } = shiftFixture({
    chain: [{ provider: "b", model: "m2" }],
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 5 },
  });
  await setRoute({ provider: "a", model: "mDead" });
  await probe();
  assert.equal(agent.selects.length, 1);
  await setRoute({ provider: "a", model: "mDead" }, 2); // 又被弄回死路
  await probe();
  assert.equal(agent.selects.length, 1, "30 分钟冷却内第二次探测不再切（防乒乓）");
});

test("延迟巡检：agent 回合中（非 idle）跳过，不中途写持久选择", async () => {
  const { agent, setRoute, probe } = shiftFixture({
    chain: [{ provider: "b", model: "m2" }],
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 5 },
    agentStatus: "running",
  });
  await setRoute({ provider: "a", model: "mDead" });
  await probe();
  assert.equal(agent.selects.length, 0, "回合中途写选择会和 llm-retry/救援链打架");
});

test("延迟巡检：maxPerRound 上限——上游大面积挂时不雪崩连切", async () => {
  resetAgents();
  const a1 = fakeAgent("s1");
  const a2 = fakeAgent("s2");
  const stream = streamSpy();
  const { ctx, hooks, routes } = routeCtx({ services: { agents: { get: (id) => (id === "s1" ? a1 : id === "s2" ? a2 : null) } } });
  ctx.llm.stream = stream;
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "b", model: "m2" }],
    contentFallback: null,
    autoChain: false,
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 1 },
    latency: { enabled: false, timeoutMs: 5000, mode: "call", intervalMinutes: 0 },
  });
  const req = hooks.get("agent/request")[0];
  await req({ agent: a1, turn: 1, step: 1 }, async () => ({ provider: "a", model: "mDead" }));
  await req({ agent: a2, turn: 1, step: 1 }, async () => ({ provider: "a", model: "mDead" }));
  const res = fakeRes();
  await routes.get("/dsh-model-failover/probe")({ method: "POST" }, res);
  assert.equal(a1.selects.length + a2.selects.length, 1, "两个死会话只切了一个（LRU 倒序先照顾最新的）");
});

test("延迟巡检：excludeProviders 挡住唯一健康候选时不硬切", async () => {
  const { agent, setRoute, probe } = shiftFixture({
    chain: [{ provider: "b", model: "m2" }],
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 5 },
    excludeProviders: ["b"],
  });
  await setRoute({ provider: "a", model: "mDead" });
  await probe();
  assert.equal(agent.selects.length, 0, "用户排除的 provider 不进巡检目的地，留给失败驱动的老路");
});

test("延迟巡检：总闸关着时啥也不动，会话路线也不进探测目标", async () => {
  const { agent, stream, setRoute, probe } = shiftFixture({
    chain: [{ provider: "b", model: "m2" }],
    autoShift: {}, // 缺省 = enabled false（默认关）
  });
  await setRoute({ provider: "a", model: "mDead" });
  const j = await probe();
  assert.equal(agent.selects.length, 0, "默认关：一次都不切");
  assert.ok(!stream.calls.some((c) => c.provider === "a" && c.model === "mDead"), "会话路线不进探测目标（没开巡检就别多测）");
  assert.ok(j.latency.rows.every((r) => r.provider === "b"), "只测配置链");
});

/* ---------------------------------------------------------------- 429 限流感知（0.9.1） */

/** 假流：给定每个 provider 的行为（"ok" | "rate429" | 毫秒数），返回 stream 函数。 */
function behaviorStream(behavior) {
  return async function* (opts) {
    const b = behavior[opts.provider] ?? "ok";
    if (b === "rate429") {
      yield { type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMIT", message: "429 Too Many Requests" } } };
      return;
    }
    if (typeof b === "number") await sleep(b);
    yield { type: "text-delta", index: 0, text: "pong" };
  };
}

/** 触发 request-error（waterfall 语义：下游为空时插件处理）。 */
async function fireRequestError(hooks, { agent, turn, provider, failure = {} }) {
  return hooks.get("agent/request-error")[0](
    { agent, turn, step: 1, provider, failure: { code: "RATE_LIMIT", status: 429, message: "429", ...failure } },
    async () => undefined
  );
}

test("429：request-error 的补数据探测不再触发巡检双切（一次失败只切一次）", async () => {
  resetAgents();
  const agent = fakeAgent("s1");
  const { ctx, hooks } = fakeCtx({ services: { agents: { get: (id) => (id === "s1" ? agent : null) } } });
  /* 会话当前路线 nvidia6 探测必失败（巡检查出来会想切）；nvidia5/nvidia3 健康。
   * 巡检若在 request-error 补数据时被触发，会先切一次，主流程再切一次 → 双切。 */
  ctx.llm.stream = behaviorStream({ nvidia6: "rate429", nvidia5: 10, nvidia3: 20 });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia5", model: "m" }, { provider: "nvidia3", model: "m" }],
    contentFallback: null,
    autoChain: false,
    autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 5 },
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia6" });
  assert.equal(agent.selects.length, 1, "一次 429 只许切一次（巡检不得在失败处理里抢切）");
  assert.equal(agent.selects[0].provider, "nvidia5", "切到延迟最优的健康候选");
});

test("429 感知：撞过限流的端点即使延迟最优也不选（延迟数据让位真实失败）", async () => {
  resetAgents();
  const agent = fakeAgent("s1");
  const { ctx, hooks, routes } = routeCtx({ services: { agents: { get: (id) => (id === "s1" ? agent : null) } } });
  /* nvidia6 探测最快（0ms），nvidia5/nvidia3 慢一些——正常情况下延迟排序会优先 nvidia6 */
  ctx.llm.stream = behaviorStream({ nvidia6: 0, nvidia5: 30, nvidia3: 60 });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia6", model: "m" }, { provider: "nvidia5", model: "m" }, { provider: "nvidia3", model: "m" }],
    contentFallback: null,
    autoChain: false,
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  // 1) 手动探测一轮：nvidia6 0ms 排第一
  const res = fakeRes();
  await routes.get("/dsh-model-failover/probe")({ method: "POST" }, res);

  // 2) 从 nvidia6 发起 429 失败 → 候选 nvidia5（nvidia6 被排除）
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia6" });
  assert.equal(agent.selects[0].provider, "nvidia5", "第一次失败切到 nvidia5");
  assert.equal(agent.selects.length, 1);

  // 3) 再从「无关路由 a」失败：nvidia6 延迟最优但刚 429 过 → 必须跳过它，选 nvidia5
  await hooks.get("agent/request")[0]({ agent, turn: 3, step: 1 }, async () => ({ provider: "a", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 3, provider: "a" });
  assert.equal(agent.selects.length, 2);
  assert.equal(agent.selects[1].provider, "nvidia5", "429 过的 nvidia6 即便延迟最优也不选——延迟数据让位真实失败");
});

test("熔断兜底：全都歇着时挑最早解除的，不再永远赌链首", async () => {
  resetAgents();
  const agent = fakeAgent("s1");
  const { ctx, hooks } = fakeCtx({ services: { agents: { get: (id) => (id === "s1" ? agent : null) } } });
  ctx.llm.stream = behaviorStream({ nvidia5: 0, nvidia6: 0, a: 0 });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia5", model: "m" }, { provider: "nvidia6", model: "m" }],
    contentFallback: null,
    autoChain: false,
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  // 1) 从 nvidia6 失败 → 切 nvidia5（链首）
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia6" });
  assert.equal(agent.selects[0].provider, "nvidia5");
  // 2) nvidia5 失败且 provider 要求等 30 分钟 → nvidia5 熔断到 30 分钟后
  await hooks.get("agent/request")[0]({ agent, turn: 2, step: 1 }, async () => ({ provider: "nvidia5", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 2, provider: "nvidia5", failure: { providerRetryAfterMs: 30 * 60_000 } });
  assert.equal(agent.selects[1].provider, "nvidia6", "nvidia6 5 分钟就解禁，属最早解除");
  // 3) 再从 a 失败：nvidia5（30min）与 nvidia6（5min）都在熔断 → 赌最早解除的 nvidia6
  await hooks.get("agent/request")[0]({ agent, turn: 3, step: 1 }, async () => ({ provider: "a", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 3, provider: "a" });
  assert.equal(agent.selects[2].provider, "nvidia6", "兜底不再固定赌链首 nvidia5");
});

/* ---------------------------------------------------------------- 请求节流（0.10.0） */

test("请求节流：窗口满时排队等滑出（第 rpm+1 个请求被延后，关掉则不排队）", async () => {
  const runProbe = async (throttle) => {
    const { ctx, hooks } = fakeCtx({});
    apply(ctx, { dataDir: tempDir(), throttle });
    const listener = hooks.get("llm/stream")[0];
    assert.ok(listener, "llm/stream 监听挂上了");
    const starts = [];
    const fire = () => {
      const stream = listener({ provider: "p", model: "m" }, async function* () {
        starts.push(Date.now());
        yield { type: "finish", reason: { kind: "stop" } };
      });
      return (async () => {
        for await (const _ of stream) { /* consume */ }
      })();
    };
    const t0 = Date.now();
    await fire(); await fire(); await fire();
    return { starts, elapsed: starts[2] - t0 };
  };

  const on = await runProbe({ enabled: true, scope: "provider", rpm: 2, windowMs: 200, maxWaitMs: 5000 });
  assert.ok(on.elapsed >= 150, `第三个请求被节流排队（实际 ${on.elapsed}ms）`);

  const off = await runProbe({ enabled: false });
  assert.ok(off.elapsed < 100, "关着时不排队");
});

test("请求节流：global 口径让不同 provider 共享同一个窗口", async () => {
  const { ctx, hooks } = fakeCtx({});
  apply(ctx, { dataDir: tempDir(), throttle: { enabled: true, scope: "global", rpm: 2, windowMs: 200, maxWaitMs: 5000 } });
  const listener = hooks.get("llm/stream")[0];
  const starts = [];
  const fire = (provider) => {
    const stream = listener({ provider, model: "m" }, async function* () {
      starts.push(Date.now());
      yield { type: "finish", reason: { kind: "stop" } };
    });
    return (async () => { for await (const _ of stream) {} })();
  };
  const t0 = Date.now();
  await fire("a"); await fire("b"); await fire("a"); // 第三个跨 provider 共享窗口 → 排队
  assert.equal(starts.length, 3);
  assert.ok(starts[2] - t0 >= 150, `共享窗口下跨 provider 也排队（实际 ${starts[2] - t0}ms）`);
});

test("resolveConfig：throttle 默认与非法值回落", () => {
  assert.deepEqual(resolveConfig().throttle, { enabled: false, scope: "provider", rpm: 40, windowMs: 60000, maxWaitMs: 15000 }, "默认关、按 provider、40 次/分钟");
  const cfg = resolveConfig({ throttle: { enabled: true, scope: "global", rpm: 0, windowMs: 500, maxWaitMs: 999999 } });
  assert.equal(cfg.throttle.enabled, true);
  assert.equal(cfg.throttle.scope, "global");
  assert.equal(cfg.throttle.rpm, 40, "rpm 0 回默认");
  assert.equal(cfg.throttle.windowMs, 500, "resolveConfig 对正数宽松（下界由 applyConfigPatch 把关）");
  assert.equal(cfg.throttle.maxWaitMs, 999999, "同上：宽松层只拦负数，上界由设置页校验挡");
});

test("applyConfigPatch：throttle 校验（非法 scope 整键拒绝、合法值收下）", () => {
  const ok = applyConfigPatch({}, { throttle: { enabled: true, scope: "global", rpm: 30, windowMs: 60000, maxWaitMs: 8000 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.overrides.throttle, { enabled: true, scope: "global", rpm: 30, windowMs: 60000, maxWaitMs: 8000 });
  const bad = applyConfigPatch({}, { throttle: { enabled: true, scope: "nope", rpm: 30, windowMs: 60000, maxWaitMs: 8000 } });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.rejected, [{ key: "throttle", why: "throttle.scope 要 provider 或 global" }]);
  const reset = applyConfigPatch({ throttle: { enabled: true, scope: "global", rpm: 30, windowMs: 60000, maxWaitMs: 8000 } }, { throttle: null });
  assert.equal(reset.ok, true);
  assert.equal("throttle" in reset.overrides, false, "null = 删键回落默认（默认关）");
});

/* ---------------------------------------------------------------- 0.13.0：普通失败自动续跑 */

function failureFixture() {
  resetAgents();
  const agent = fakeAgent("s1");
  /* 用 fakeCtx 自带的 sessionController（同时有 selectModel 和 prompt）——
   * fakePromptController 只有 prompt，覆盖它会让切换通道消失（切换直接失败）。 */
  const { ctx, hooks, controller } = fakeCtx({
    services: { agents: { get: (id) => (id === "s1" ? agent : null) } },
  });
  ctx.llm.stream = behaviorStream({ nvidia6: "rate429", nvidia5: "ok" });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia5", model: "m" }],
    contentFallback: null,
    autoChain: false,
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  return { agent, controller, hooks };
}

test("普通失败自动续跑：429 切好路由后 turn/end 代发「继续」，不用手动重发", async () => {
  const { agent, controller, hooks } = failureFixture();
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia6" });
  assert.equal(agent.selects.length, 1, "request-error 已切到 nvidia5");
  makeEmitter(hooks, agent)("turn/end", { turn: 1, reason: { kind: "error", error: { code: "RATE_LIMIT", status: 429, message: '429 {"title":"Too Many Requests"}' } } });
  await flush();
  assert.equal(controller.prompts.length, 1, "自动代发一条「继续」");
  assert.equal(controller.prompts[0].content[0].text, "继续", "正文只有配置那句");
});

test("普通失败自动续跑：没切过路由（没有备选）时不代发", async () => {
  const { agent, controller, hooks } = failureFixture();
  makeEmitter(hooks, agent)("turn/end", { turn: 1, reason: { kind: "error", error: { code: "RATE_LIMIT", status: 429, message: "429" } } });
  await flush();
  assert.equal(controller.prompts.length, 0, "没有 override 就原地撞墙，不代发");
});

test("普通失败自动续跑：连续失败救援上限 3 次，之后停手", async () => {
  const { agent, controller, hooks } = failureFixture();
  for (let turn = 1; turn <= 4; turn += 1) {
    await hooks.get("agent/request")[0]({ agent, turn, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
    await fireRequestError(hooks, { agent, turn, provider: "nvidia6" });
    makeEmitter(hooks, agent)("turn/end", { turn, reason: { kind: "error", error: { code: "RATE_LIMIT", status: 429, message: "429" } } });
    await flush();
  }
  assert.equal(controller.prompts.length, 3, "最多代发 3 次（防循环）");
});

test("普通失败自动续跑：子代理会话不代发（父代理已消费结果）", async () => {
  const { controller, hooks } = failureFixture();
  const sub = { id: "s1", header: { origin: "subagent" } };
  makeEmitter(hooks, sub)("turn/end", { turn: 1, reason: { kind: "error", error: { code: "RATE_LIMIT", status: 429, message: "429" } } });
  await flush();
  assert.equal(controller.prompts.length, 0, "子代理不自救");
});

/* ---------------------------------------------------------------- 0.12.0：分类 / 组 / 状态机 / 被动统计 */

test("classifyFailure：429 细分 rpm/tpm/并发，402 归 account，401 归 auth", () => {
  assert.equal(classifyFailure({ code: "RATE_LIMIT", status: 429, message: '429 {"title":"Too Many Requests"}' }).kind, "rpm");
  assert.equal(classifyFailure({ code: "RATE_LIMIT", status: 429, message: "tokens per minute exceeded (TPM)" }).kind, "tpm");
  assert.equal(classifyFailure({ code: "RATE_LIMIT", status: 429, message: "too many concurrent requests" }).kind, "concurrency");
  assert.equal(classifyFailure({ code: "ACCOUNT_QUOTA", status: 402, message: "Insufficient Balance" }).kind, "account");
  assert.equal(classifyFailure({ code: "AUTH", status: 401, message: "invalid api key" }).kind, "auth");
  assert.equal(classifyFailure({ code: "SERVER", status: 500, message: "500" }).kind, "server");
  assert.equal(classifyFailure({ code: "TIMEOUT", message: "ETIMEDOUT" }).kind, "timeout");
});

test("providerGroups：account 级失败整组冷却（同账户多 key 不再轮流撞墙）", async () => {
  resetAgents();
  const agent = fakeAgent("s1");
  const { ctx, hooks, routes } = routeCtx({ services: { agents: { get: (id) => (id === "s1" ? agent : null) } } });
  ctx.llm.stream = behaviorStream({ nvidia5: "ok", nvidia6: "ok", a: "ok" });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia5", model: "m" }],
    contentFallback: null,
    autoChain: false,
    providerGroups: [["nvidia5", "nvidia6"]],
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia5", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia5", failure: { code: "ACCOUNT_QUOTA", status: 402, message: "Insufficient Balance" } });
  const res = fakeRes();
  await routes.get("/dsh-model-failover/status")({ method: "GET" }, res);
  const st = JSON.parse(res.body);
  const p5 = st.breakers.find((b) => b.provider === "nvidia5");
  const p6 = st.breakers.find((b) => b.provider === "nvidia6");
  assert.ok(p5 && p6, "组内兄弟 provider 一起进冷却");
  assert.ok(p5.restMs > 29 * 60_000, "account 级冷却至少 30 分钟");
});

test("被动统计：真实请求的 TTFT/成败进样本，状态机据此判 healthy/rate_limited", async () => {
  const { ctx, hooks, routes } = routeCtx({});
  apply(ctx, { dataDir: tempDir(), chain: [], contentFallback: null, autoChain: false });
  const listener = hooks.get("llm/stream")[0];
  assert.ok(listener, "llm/stream 监听挂上了");
  const consume = (provider, model, gen) => (async () => {
    const stream = listener({ provider, model }, gen);
    for await (const _ of stream) { /* consume */ }
  })();
  await consume("nvidia6", "m", async function* () {
    yield { type: "text-delta", index: 0, text: "p" };
    yield { type: "finish", reason: { kind: "stop" } };
  });
  const res1 = fakeRes();
  await routes.get("/dsh-model-failover/status")({ method: "GET" }, res1);
  const st1 = JSON.parse(res1.body);
  const sample = st1.samples.find((s) => s.provider === "nvidia6");
  assert.ok(sample, "样本进账");
  assert.equal(sample.ok, 1);
  assert.ok(Number.isFinite(sample.medianTtftMs), "TTFT 中位数有值");
  const state1 = st1.states.find((s) => s.provider === "nvidia6");
  assert.equal(state1.state, "healthy", "有成功样本 = healthy");

  // 429 后：rate_limited
  const { ctx: c2, hooks: h2, routes: r2 } = routeCtx({});
  const agent = fakeAgent("s1");
  c2.llm.stream = behaviorStream({ nvidia6: "ok", nvidia5: "ok" });
  apply(c2, { dataDir: tempDir(), chain: [{ provider: "nvidia5", model: "m" }], contentFallback: null, autoChain: false, latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 } });
  await h2.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(h2, { agent, turn: 1, provider: "nvidia6" });
  const res2 = fakeRes();
  await r2.get("/dsh-model-failover/status")({ method: "GET" }, res2);
  const st2 = JSON.parse(res2.body);
  const state2 = st2.states.find((s) => s.provider === "nvidia6");
  assert.equal(state2.state, "rate_limited", "429 冷却中 = rate_limited");
});

test("阶梯熔断：同一端点连续 429 递增冷却（2min→10min→1h），成功一次清零", async () => {
  resetAgents();
  const agent = fakeAgent("s1");
  const { ctx, hooks, routes } = routeCtx({ services: { agents: { get: (id) => (id === "s1" ? agent : null) } } });
  ctx.llm.stream = behaviorStream({ nvidia6: "ok", nvidia5: "ok" });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia5", model: "m" }],
    contentFallback: null,
    autoChain: false,
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  const statusOf = async () => {
    const res = fakeRes();
    await routes.get("/dsh-model-failover/status")({ method: "GET" }, res);
    return JSON.parse(res.body);
  };
  // 第一次 429：nvidia6 熔断 = max(5min 配置, 2min 阶梯) = 5 分钟
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia6" });
  const first = (await statusOf()).breakers.find((b) => b.provider === "nvidia6");
  assert.ok(first, "第一次 429 记了熔断");
  // 第二次 429：阶梯升到 10 分钟
  await hooks.get("agent/request")[0]({ agent, turn: 2, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 2, provider: "nvidia6" });
  const second = (await statusOf()).breakers.find((b) => b.provider === "nvidia6");
  assert.equal(second.hits, 2, "连续命中 2 次");
  assert.ok(second.restMs > 9 * 60_000, `阶梯升到 10 分钟（实际 ${Math.round(second.restMs / 60000)} 分钟）`);

  // 成功请求（流正常结束）清零阶梯
  const listener = hooks.get("llm/stream")[0];
  const stream = listener({ provider: "nvidia6", model: "m" }, async function* () {
    yield { type: "finish", reason: { kind: "stop" } };
  });
  for await (const _ of stream) { /* consume */ }
  const after = (await statusOf()).breakers.find((b) => b.provider === "nvidia6");
  assert.equal(after, undefined, "成功一次即清零，不再挂在熔断里");
});

test("429 冷却中不代发「继续」：那一发就是给上游阶梯 +1", async () => {
  resetAgents();
  const agent = fakeAgent("s1");
  /* 用 fakeCtx 自带的 sessionController（同时有 selectModel 和 prompt）——
   * fakePromptController 只有 prompt，覆盖它会让切换通道消失（切换直接失败）。 */
  const { ctx, hooks, controller } = fakeCtx({
    services: { agents: { get: (id) => (id === "s1" ? agent : null) } },
  });
  ctx.llm.stream = behaviorStream({ nvidia6: "ok", nvidia5: "ok" });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "nvidia5", model: "m" }],
    contentFallback: null,
    autoChain: false,
    latency: { enabled: false, timeoutMs: 3000, mode: "call", intervalMinutes: 0 },
  });
  // 制造 nvidia6 的 429 冷却
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ provider: "nvidia6", model: "m" }));
  await fireRequestError(hooks, { agent, turn: 1, provider: "nvidia6" });

  // 当前路由仍是 nvidia6（requestHeader 是落盘的权威归因）→ 截断续写不许代发
  const coolingSession = { id: "s1", header: {}, requestHeader: () => ({ config: { provider: "nvidia6", model: "m" } }) };
  makeEmitter(hooks, coolingSession)("turn/end", { turn: 2, reason: { kind: "max-tokens" } });
  await flush();
  assert.equal(controller.prompts.length, 0, "冷却中不代发（否则给阶梯 +1 命中）");

  // 健康路由照常续写
  const healthySession = { id: "s1", header: {}, requestHeader: () => ({ config: { provider: "nvidia5", model: "m" } }) };
  makeEmitter(hooks, healthySession)("turn/end", { turn: 3, reason: { kind: "max-tokens" } });
  await flush();
  assert.equal(controller.prompts.length, 1, "健康路由照常续写");
});

test("resolveConfig：autoShift 默认与非法值回落", () => {
  assert.deepEqual(resolveConfig().autoShift, { enabled: false, cooldownMinutes: 30, maxPerRound: 3 }, "默认关");
  const cfg = resolveConfig({ autoShift: { enabled: true, cooldownMinutes: -5, maxPerRound: 999 } });
  assert.equal(cfg.autoShift.enabled, true);
  assert.equal(cfg.autoShift.cooldownMinutes, 30, "负冷却回默认");
  assert.equal(cfg.autoShift.maxPerRound, 999, "resolveConfig 对正数宽松（与 maxSwitches 同款约定），上限由设置页 applyConfigPatch 把关");
});

test("applyConfigPatch：autoShift 校验（整键拒绝、null 回落）", () => {
  const ok = applyConfigPatch({}, { autoShift: { enabled: true, cooldownMinutes: 15, maxPerRound: 2 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.overrides.autoShift, { enabled: true, cooldownMinutes: 15, maxPerRound: 2 });
  const bad = applyConfigPatch({}, { autoShift: { enabled: "yes" } });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.rejected, [{ key: "autoShift", why: "autoShift.enabled 要 true / false" }]);
  const cap = applyConfigPatch({}, { autoShift: { enabled: true, cooldownMinutes: 1441, maxPerRound: 51 } });
  assert.equal(cap.ok, false, "设置页输入超上限整键拒绝");
  assert.deepEqual(cap.rejected, [{ key: "autoShift", why: "autoShift.cooldownMinutes 要 0–1440 的整数（分钟）" }]);
  const reset = applyConfigPatch({ autoShift: { enabled: true, cooldownMinutes: 15, maxPerRound: 2 } }, { autoShift: null });
  assert.equal(reset.ok, true);
  assert.equal("autoShift" in reset.overrides, false, "null = 删键回落默认（默认是关）");
});

/* ---------------- 超时 + 图片挂死救援（2026-12-12） ----------------
 * 真机取证：nvidia 的 glm 带图请求会挂住（不报错不返回），宿主 5 分钟 idle 超时后
 * 才变成 TIMEOUT 失败。原逻辑直接换源，而链上其余 nvidia 账号同样挂在图上 → 逐个
 * 烧 5 分钟 → 回合拖成十几到几十分钟。新分支：超时 + 会话里有图 → 先剥图、同路由
 * 重试一次；没图可剥才走普通换源。 */

test("超时救援：会话里有图 → 先剥图、同路由重试，不换源", async () => {
  const session = fakeSession(6);
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks, logs } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] },
    services: { sessions: { get: () => session }, sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, {
    dataDir: tempDir(),
    chain: [{ provider: "a", model: "m1" }, { provider: "b", model: "m1" }],
    imageOffload: { maxImages: 4, maxBytes: 512 * 1024 }
  });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const err = hooks.get("agent/request-error")[0];
  const result = await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "TIMEOUT", status: 408, message: "stream idle timeout" } },
    async () => undefined,
  );
  await flush();
  assert.deepEqual(result, { kind: "retry" }, "超时且能剥图 → 同路由重试（{kind:retry}）");
  assert.equal(session.appends.length, 1, "写了一条 image/offload");
  assert.equal(session.appends[0].type, "image/offload");
  assert.equal(controller.selections.length, 0, "模型保住了，不换源");
  assert.ok(logs.some((l) => l.includes("请求超时") && l.includes("剥掉最旧的 4 张")), "日志说明超时剥图");
});

test("超时救援：会话里没图 → 照常换源", async () => {
  const session = fakeSession(0);
  const controller = fakeSessionController();
  const agent = fakeAgent("s1");
  const { ctx, hooks } = fakeCtx({
    providers: ["a", "b"],
    models: { a: ["m1"], b: ["m1"] },
    services: { sessions: { get: () => session }, sessionController: controller, agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), chain: [{ provider: "a", model: "m1" }, { provider: "b", model: "m1" }] });
  await hooks.get("agent/request")[0]({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  const err = hooks.get("agent/request-error")[0];
  await err(
    { agent, turn: 1, step: 1, provider: "a", failure: { code: "TIMEOUT", status: 408, message: "stream idle timeout" } },
    async () => undefined,
  );
  await flush();
  assert.deepEqual(controller.selections.map(routeOf), ["b/m1"], "没图可剥 → 正常换源");
});

/* ---------------- 主动剥图（2026-12-13，猫猫：每次会话清除上下文图片）----------------
 * GLM 视觉路径挂死（裸调实测 text 571ms / 带图 45s 超时）。proactive=true 时在每个
 * 请求构造前剥到 maxImages；maxImages=0 = 请求永远不带图。 */

test('主动剥图：proactive=true 时请求前剥到 maxImages，maxImages=0 全剥', async () => {
  const session = fakeSession(6);
  const agent = fakeAgent('s1');
  const { ctx, hooks, logs } = fakeCtx({
    providers: ['a'],
    models: { a: ['m1'] },
    services: { sessions: { get: () => session }, sessionController: fakeSessionController(), agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir(), imageOffload: { enabled: true, maxImages: 0, maxBytes: 512 * 1024, proactive: true } });
  const req = hooks.get('agent/request')[0];
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  await flush();
  assert.equal(session.appends.length, 1, '请求前剥了一次');
  assert.equal(session.appends[0].type, 'image/offload');
  assert.equal(session.appends[0].data.targets[0].imageIndexes.length, 6, 'maxImages=0 全部 6 张剥掉');
  assert.ok(logs.some((l) => l.includes('主动剥图')), '日志说明主动剥图');
});

test('主动剥图：proactive=false（默认）不动图片', async () => {
  const session = fakeSession(6);
  const agent = fakeAgent('s1');
  const { ctx, hooks } = fakeCtx({
    providers: ['a'],
    models: { a: ['m1'] },
    services: { sessions: { get: () => session }, sessionController: fakeSessionController(), agents: fakeAgents(agent) }
  });
  apply(ctx, { dataDir: tempDir() });
  const req = hooks.get('agent/request')[0];
  await req({ agent, turn: 1, step: 1 }, async () => ({ ...base }));
  await flush();
  assert.equal(session.appends.length, 0, '默认不动图片（行为不变）');
});

test('imageOffload.proactive 校验：非布尔整键拒绝', () => {
  const bad = applyConfigPatch({}, { imageOffload: { proactive: 'yes' } });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.rejected, [{ key: 'imageOffload', why: 'imageOffload.proactive 要 true / false' }]);
  const ok = applyConfigPatch({}, { imageOffload: { proactive: true, maxImages: 0 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.overrides.imageOffload.proactive, true);
});
