/**
 * dsh-model-failover · 设置页（client.js）冒烟测试
 *
 * 为什么要有这个文件：client.js 以前一条测试都没有，而设置页最典型的故障是
 * 「渲染时才炸」——引用了后置 const（TDZ）、读到 undefined 再取属性、新增开关
 * 忘了进 payload。这类 bug 语法检查抓不到，只有真渲染一次才会暴露。
 *
 * 做法：桩掉 window.__ModuleLoader__.load 拿到 factory，用极简 React 桩渲染
 * BodySection 一次，断言关键文案与保存 payload。不是完整的 React——只做「能不能
 * 跑完 + 该有的东西在不在」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

/** 极简 React 桩：createElement 产树，useState 支持按序预置初值，useEffect 不执行。 */
function makeReact(seeds = []) {
  let hookIndex = 0;
  const queue = [...seeds];
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useState: (initial) => {
      const next = hookIndex < queue.length ? queue[hookIndex] : initial;
      hookIndex += 1;
      return [next, () => {}];
    },
    /** 每次渲染前重置 hook 指针 */
    __reset: () => {
      hookIndex = 0;
    },
  };
}

/** 载入 client.js 的 factory 并执行，返回它导出的模块。 */
function loadClient(react) {
  const source = readFileSync(join(here, "..", "client.js"), "utf8");
  let mod;
  const windowStub = {
    __ModuleLoader__: {
      load({ factory }) {
        mod = factory((name) => {
          if (name === "react") return react;
          throw new Error(`unexpected require(${name})`);
        });
      },
    },
  };
  // client.js 顶层就调用 window.__ModuleLoader__.load(...)
  const fn = new Function("window", `${source}\n//# sourceURL=client.js`);
  fn(windowStub);
  return mod;
}

/** 深搜渲染树，收集所有文本；遇到函数组件就地展开（极简渲染）。 */
function texts(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out);
    return out;
  }
  if (node && typeof node === "object") {
    if (typeof node.type === "function") {
      const kids = node.children ?? [];
      const props = { ...(node.props ?? {}), children: kids.length === 1 ? kids[0] : kids };
      return texts(node.type(props), out);
    }
    for (const child of node.children ?? []) texts(child, out);
  }
  return out;
}

/** 收集树里所有「元素」（有 type 的对象），函数组件就地展开。 */
function collect(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (typeof node.type === "function") {
    const kids = node.children ?? [];
    return collect(node.type({ ...(node.props ?? {}), children: kids.length === 1 ? kids[0] : kids }), out);
  }
  out.push(node);
  for (const child of node.children ?? []) collect(child, out);
  return out;
}

/** fetch 的最小响应形状。 */
const okJson = (obj, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => obj,
});

const STATUS = {
  ok: true,
  plugin: { name: "dsh-model-failover", version: "0.5.0", uptimeMs: 60_000 },
  config: {
    effective: {
      enabled: true,
      autoChain: true,
      maxSwitches: 8,
      cooldownMinutes: 10,
      breakerMinutes: 5,
      contentFallback: { provider: "deepseek-account", model: "deepseek-flash" },
      imageOffload: { enabled: true, maxImages: 4, maxBytes: 524288 },
      contentRescue: { enabled: true },
      autoContinue: { enabled: true, maxContinues: 3, promptText: "继续" },
      chain: [{ provider: "nvmine", model: "z-ai/glm-5.3-flash" }],
      excludeProviders: [],
      ignoreCodes: ["ABORTED", "CONTEXT_WINDOW_EXCEEDED"],
    },
    overrides: { maxSwitches: 8 },
  },
  counters: { switchesTotal: 3, agentsTracked: 1 },
  agents: [{ id: "sess-abcdef123456", turn: 7, base: "a/m1", current: "b/m1", override: null, switches: 1 }],
  recent: [{ at: new Date().toISOString(), from: "a/m1", to: "b/m1", code: "PI_AI_ERROR", status: 422, why: "内容筛·同模型换源" }],
  breakers: [{ provider: "a", model: "m1", code: "RATE_LIMIT", at: new Date().toISOString(), restMs: 120_000 }],
  contentRescue: {
    enabled: true,
    actives: [{ sessionId: "sess-abcdef123456", turn: 7, count: 2, tried: ["b/m1"], offloaded: false, lastWhy: "切到 b/m1（同模型换源）", lastTo: "b/m1" }],
  },
  autoContinue: { enabled: true, maxContinues: 3, promptText: "继续", actives: [] },
  providers: ["a", "b"],
  latency: {
    running: false,
    lastRun: new Date().toISOString(),
    rows: [{ provider: "a", model: "m1", mode: "call", ok: true, ms: 320, error: null, at: new Date().toISOString() }],
  },
  autoShift: { enabled: true, cooldownMinutes: 30, maxPerRound: 3, lastRun: null, cooldowns: [] },
  throttle: { enabled: false, scope: "provider", rpm: 40, windowMs: 60000, rows: [] },
  paths: { dataDir: "C:\\tmp", configFile: "C:\\tmp\\config.json" },
  logs: ["[00:00:00] info 挂上了"],
};

const DIR = {
  rows: [
    { provider: "a", ok: true, models: ["m1"] },
    { provider: "b", ok: true, models: ["m1"] },
  ],
  error: "",
  busy: false,
};

test("client.js：BodySection 能完整渲染一次（TDZ / undefined 属性类故障的兜网）", () => {
  /* BodySection 有 7 个 useState，顺序必须对齐：
     status / error / saveError / busy / notice / form / dir
     （以前只 seed 6 个，DIR 落到了 form 上、dir 永远是「正在读目录」，
     目录与勾选区一行都没渲染——测试还全绿，这是最典型的假绿）。 */
  const react = makeReact([STATUS, "", "", "", "", null, DIR]);
  const mod = loadClient(react);
  assert.equal(typeof mod.apply, "function", "导出 apply");
  assert.deepEqual(mod.inject, ["slots"], "注入 slots 服务");
  assert.equal(typeof mod.BodySection, "function", "导出 BodySection");

  react.__reset();
  const tree = mod.BodySection();
  const all = texts(tree).join(" | ");

  assert.match(all, /模型故障转移/, "标题在");
  assert.match(all, /最近切换（1）/, "最近切换卡在");
  assert.match(all, /内容筛·同模型换源/, "切换原因在");
  assert.match(all, /内容筛救援/, "救援态可见（这次缺的就是可观测性）");
  assert.match(all, /b\/m1/, "救援链的落点可见");
  assert.match(all, /自动救援/, "救援总开关在设置页");
  assert.match(all, /输出被 token 上限截断时自动续写/, "续写开关在");
  /* 真渲染的硬指标：目录与勾选区必须真的出现（seed 错位时就没了） */
  assert.match(all, /nvmine\/z-ai\/glm-5\.3-flash/, "配置里但不在目录里的链项要显示");
  assert.match(all, /整组不切/, "provider 分组渲染了");
  assert.match(all, /故障转移顺序/, "勾选顺序摘要渲染了");
  const checkboxes = collect(tree).filter((n) => n.props?.type === "checkbox");
  assert.ok(checkboxes.length >= 8, `复选框数量太少（${checkboxes.length}）——目录区可能没渲染`);
  const previews = collect(tree).filter((n) => String(n.props?.style?.display) === 'inline-flex' && n.props?.style?.gap === 2);
  assert.equal(previews.length, 0, "没勾选任何链项时不该出现上下移按钮");
});

test("client.js：点「保存」真的发出 13 个键（含 contentRescue/latency/autoShift/throttle），且不带死键", async () => {
  const posted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/config") && init?.method === "POST") {
      posted.push(JSON.parse(init.body));
      return okJson({ ok: true, accepted: ["x"], rejected: [], effective: STATUS.config.effective, overrides: {} });
    }
    return okJson(STATUS);
  };
  try {
    const react = makeReact([STATUS, "", "", "", "", null, DIR]);
    const mod = loadClient(react);
    react.__reset();
    const tree = mod.BodySection();
    const saveBtn = collect(tree).find((n) => n.type === "button" && (n.children ?? []).includes("保存"));
    assert.ok(saveBtn, "找到保存按钮");
    await saveBtn.props.onClick();
    assert.equal(posted.length, 1, "发了一次 POST");
    assert.deepEqual(
      Object.keys(posted[0]).sort(),
      ["autoChain", "autoContinue", "autoShift", "breakerMinutes", "chain", "contentRescue", "enabled", "excludeProviders", "ignoreCodes", "imageOffload", "latency", "maxSwitches", "throttle"],
      "payload 键集合（cooldownMinutes / contentFallback 由覆盖层与 patch 管，故意不发）",
    );
    assert.deepEqual(posted[0].latency, { enabled: false, timeoutMs: 8000, mode: "call", intervalMinutes: 0 });
    assert.deepEqual(posted[0].autoShift, { enabled: false, cooldownMinutes: 30, maxPerRound: 3 });
    assert.deepEqual(posted[0].throttle, { enabled: false, scope: "provider", rpm: 40, windowMs: 60000, maxWaitMs: 15000 });
    assert.deepEqual(posted[0].contentRescue, { enabled: true });
    assert.deepEqual(posted[0].imageOffload, { enabled: true, maxImages: 4, maxBytes: 524288 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("client.js：数字项留空 → 当场报错且一个键都不发（不再静默归零）", async () => {
  const posted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/config") && init?.method === "POST") {
      posted.push(JSON.parse(init.body));
    }
    return okJson(STATUS);
  };
  try {
    const formWithEmptyMax = { ...{}, maxSwitches: "" };
    const react = makeReact([STATUS, "", "", "", "", formWithEmptyMax, DIR]);
    const mod = loadClient(react);
    react.__reset();
    const tree = mod.BodySection();
    const saveBtn = collect(tree).find((n) => n.type === "button" && (n.children ?? []).includes("保存"));
    await saveBtn.props.onClick();
    assert.equal(posted.length, 0, "校验没过就不许发 POST");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("client.js：apply 把设置卡挂进 settings.section（含 order 与 label）", () => {
  const react = makeReact([STATUS, "", "", "", null, DIR]);
  const mod = loadClient(react);
  const registered = [];
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject: (slot, fn) => {
        registered.push({ slot, kind: "inject" });
        return fn();
      },
      register: (spec, component) => {
        registered.push({ slot: spec.name, id: spec.id, order: spec.order, label: spec.label(), component });
        return () => {};
      },
    },
  };
  mod.apply(ctx);
  const reg = registered.find((r) => r.kind !== "inject");
  assert.ok(reg, "注册了设置区");
  assert.equal(reg.slot, "settings.section");
  assert.equal(reg.id, "dsh-model-failover");
  assert.equal(reg.label, "模型故障转移");
  assert.equal(reg.component, mod.BodySection);
});

test("client.js：effective 的每个顶层键要么进 payload、要么明确由覆盖层管", async () => {
  const { resolveConfig, configToJson, applyConfigPatch } = await import("../index.js");

  /* payload 的键集合由上面「点保存」的用例钉住（真发出去的东西）；
   * 这里钉的是另一件事：effective 里出现的每个键都必须被分类，
   * 免得将来新增配置项时既没进 payload 也没登记，悄悄丢失。 */
  const effective = configToJson(resolveConfig({}));
  const inPayload = new Set([
    "enabled", "autoChain", "maxSwitches", "breakerMinutes", "excludeProviders",
    "ignoreCodes", "contentRescue", "imageOffload", "autoContinue", "latency", "autoShift", "throttle", "chain",
  ]);
  const managedElsewhere = new Set([
    "cooldownMinutes", // 0.3.x 遗留，已无行为读取（只在 patch/旧覆盖层里兼容保留）
    "contentFallback", // 只能整键回落默认；UI 暂不提供编辑
    "providerGroups", // 0.12.0 额度组：高级配置，只走覆盖层/补丁（UI 暂不编辑）
    "routeSwitchTimeoutMs", // 0.14.1 selectModel 确认等待（内部键，只走 patch/覆盖层；测试用它缩短超时）
    "routeSwitchUncertainGraceMs", // 0.14.2 uncertain 宽容期（内部键，只走 patch/覆盖层）
    "healthSnapshotIntervalMs", // 0.16.0 熔断快照写盘节流（内部键，只走 patch/覆盖层）
  ]);
  for (const key of Object.keys(effective)) {
    assert.ok(
      inPayload.has(key) || managedElsewhere.has(key),
      `${key} 既不在保存 payload 里，也没登记为「由覆盖层/patch 管」——新增配置项时请归位`,
    );
  }

  // 保存一次能通过的补丁：contentRescue 会被收下
  const saved = applyConfigPatch({}, { contentRescue: { enabled: false } });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.overrides.contentRescue, { enabled: false });
});
