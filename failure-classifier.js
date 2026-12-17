/**
 * FailureClassifier（0.15.0 从 index.js 机械搬移，行为一字不改）：
 * 把一次失败拆成可操作的 kind，并识别内容审查类失败。
 * 纯函数 + 常量，零状态——它不记任何东西，记账是 RouteHealthStore 的职责。
 */

/** 失败分类 → 冷却矩阵（0.12.0）。不同 kind 的可操作语义完全不同：
 *  - rpm：分钟窗口调用数超限，短冷却，切到别的 key 有活路；
 *  - tpm：token 预算超限，中冷却（大上下文会话常见）；
 *  - account：402/余额/quota 类账户级问题，长冷却，**整组 provider 一起标**；
 *  - concurrency：并发超限，中冷却；
 *  - server/timeout：端点不稳，短冷却；
 *  - auth：key 失效，长冷却并提示人工处理。 */
export const FAILURE_COOLDOWN_MINUTES = Object.freeze({
  rpm: 2,
  tpm: 10,
  account: 30,
  concurrency: 10,
  server: 2,
  timeout: 2,
  auth: 60,
  other: 2,
  local: 1 /* 本机出口故障：基线仅用于全局退避的展示口径，真实退避走 LOCAL_OUTAGE_* 指数 */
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
  /* 0.13.1：本机出口故障（死代理/DNS/共享网络）与上游端点故障分开。无 HTTP status 的
   * 传输层连接失败（pi-ai 的 TRANSPORT、undici 的 fetch failed、ECONNREFUSED 一类）
   * 多半是本机问题——把 A→B→C 逐个记熔断只会把好端点也烧掉。 */
  if (!Number.isFinite(status) || status <= 0) {
    if (
      /TRANSPORT/i.test(code) ||
      /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|EPROTO|EPIPE|fetch failed/i.test(`${code} ${msg}`)
    ) {
      return { kind: "local", retryAfterMs };
    }
  }
  return { kind: "other", retryAfterMs };
}

/** 用户/调用方主动中止的异常形状（AbortError、ABORT_ERR、或消息里带 abort）。
 *  主动中止不是端点的失败样本——记进去会把健康路线刷成 degraded。 */
export function isAbortLike(err) {
  if (!err || typeof err !== "object") return false;
  if (err.name === "AbortError" || err.code === "ABORT_ERR") return true;
  return typeof err.message === "string" && /\babort/i.test(err.message);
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
  /* 0.13.2 收紧：422 不再一刀切当内容审查——「reasoning effort is not supported for
   * this model」这类普通请求配置错误同样是 422，误判会错误剥图/换模型、掩盖真正的
   * 请求问题。必须有明确的审查/政策信号才走内容救援；其余 422 由 request-error 按
   * INVALID_REQUEST 语义放行（不救援、不切换、不记端点熔断）。 */
  const screened =
    /content.?safety|screening|rejected by (?:content )?policy|policy violation|moderation(?: filter)?|inappropriate/i.test(msg);
  if (!screened) return false;
  if (Number(failure?.status) === 422) return true;
  if (/\b(?:status(?:Code)?|HTTP)\D{0,4}422\b/i.test(msg)) return true;
  return /^\s*422\b/.test(msg) || /\b422\b[\s\S]{0,20}(?:rejected|safety|screening)/i.test(msg);
}
