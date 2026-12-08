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
  const react = makeReact([STATUS, "", "", "", null, DIR]);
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

test("client.js：configToJson 的键都被表单认识（新增配置项不会被设置页写丢）", async () => {
  const { resolveConfig, configToJson, applyConfigPatch } = await import("../index.js");
  const react = makeReact([STATUS, "", "", "", null, DIR]);
  const mod = loadClient(react);
  const source = readFileSync(join(here, "..", "client.js"), "utf8");

  /* 一个「设置页保存一次」的 payload 至少要覆盖 effective 里的每个顶层键，
   * 否则用户点一次保存就会把没进表单的配置项按旧默认写进覆盖层。 */
  const effective = configToJson(resolveConfig({}));
  const inPayload = [
    "enabled", "autoChain", "maxSwitches", "breakerMinutes", "excludeProviders",
    "ignoreCodes", "contentRescue", "imageOffload", "autoContinue", "chain",
  ];
  for (const key of inPayload) {
    assert.ok(key in effective, `effective 里有 ${key}`);
    assert.ok(source.includes(key), `client.js 保存 payload 覆盖了 ${key}`);
  }
  // 死键不该再写进覆盖层（cooldownMinutes 已不参与任何决策）
  assert.ok(!/cooldownMinutes:\s*Number\(cur\.cooldownMinutes\)/.test(source), "别再写死键 cooldownMinutes");

  // 保存一次能通过的补丁：contentRescue 会被收下
  const saved = applyConfigPatch({}, { contentRescue: { enabled: false } });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.overrides.contentRescue, { enabled: false });
  void mod;
});
