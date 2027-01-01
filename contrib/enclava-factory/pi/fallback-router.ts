// Enclava fallback router, 2026-12-31 revision (maintainer): quota-aware classifier,
// per-model cooldowns, Claude/Grok/Devin rungs through the local omp gateway.
// 2027-01-01 revision: no dated gates; Codex and z.ai are re-probed after short cooldowns.
const chain = [
  ["openai-codex", "gpt-6.3-astra"],
  ["zai", "glm-5.4"],
  ["xiaomi", "mimo-v2.6-pro"],
  ["xai", "grok-4.7"],
  ["omp", "devin/swe-2"],
  ["omp", "devin/swe-2-1"],
  ["omp", "anthropic/claude-sonnet-5-6"],
  ["opencode-go", "deepseek-v4.1-flash"],
];
const shortProviders = new Set(["openai-codex", "zai"]);
const DEFAULT_COOLDOWN = 15 * 60 * 1000;
const MAX_COOLDOWN = 30 * 60 * 1000;
const quotaPattern = /quota|usage[_ ]limit|limit.?exhausted|limit will reset|spending limit|insufficient|credits|billing|unauthorized|authentication|invalid.api.key|\b1310\b|\b40[13]\b/i;
const ratePattern = /1302|rate.?limit|too many requests|\b429\b/i;
const overflowPattern = /context[_ ](length|window)|overflow|too many tokens|prompt is too long/i;
const retryDelayPattern = /Server requested \d+s retry delay/i;

function lastAssistant(entries) {
  for (let i = (entries?.length ?? 0) - 1; i >= 0; i--) {
    const m = entries[i]?.message ?? entries[i];
    if (m?.role === "assistant") return m;
  }
}

const keyOf = (m) => m.provider + "/" + m.id;
const providerOfKey = (k) => k.split("/")[0];
const messageKey = (provider, id, m) => [provider, id, m?.timestamp, (m?.errorMessage ?? "").length].join("|");
const isLimit = (err) => !overflowPattern.test(err) &&
  (quotaPattern.test(err) || ratePattern.test(err) || retryDelayPattern.test(err));
const numeric = (v) => {
  if (v === undefined || v === null || String(v).trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const bounded = (ms) => ms !== undefined && Number.isFinite(ms) && ms > 0 && ms <= MAX_COOLDOWN
  ? ms : DEFAULT_COOLDOWN;
const timestampMs = (v) => {
  const n = numeric(v);
  if (n !== undefined) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
};

function resetDelay(now, err, headers) {
  if (headers) {
    const h = {};
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
    const retryMs = numeric(h["retry-after-ms"]);
    if (retryMs !== undefined) return retryMs;
    if (h["retry-after"] !== undefined) {
      const seconds = numeric(h["retry-after"]);
      if (seconds !== undefined) return seconds * 1000;
      const date = Date.parse(h["retry-after"]);
      if (Number.isFinite(date)) return date - now;
    }
    // Codex reports primary and secondary usage windows. Wait for every exhausted window.
    const windows = [];
    for (const w of ["primary", "secondary"]) {
      const prefix = "x-codex-" + w + "-";
      const seconds = numeric(h[prefix + "reset-after-seconds"]);
      const at = timestampMs(h[prefix + "reset-at"] ?? "");
      const delay = seconds !== undefined ? seconds * 1000 :
        h[prefix + "reset-at"] !== undefined && at !== undefined ? at - now : undefined;
      if (delay === undefined) continue;
      const used = numeric(h[prefix + "used-percent"]);
      windows.push({ delay, exhausted: used !== undefined && used >= 100 });
    }
    const exhausted = windows.filter(w => w.exhausted);
    if (exhausted.length) return Math.max(...exhausted.map(w => w.delay));
    if (windows.length) return windows[0].delay;
  }
  const seconds = err.match(/resets_in_seconds["':\s]+(\d+(?:\.\d+)?)/i);
  if (seconds) return Number(seconds[1]) * 1000;
  const at = err.match(/resets_at["':\s]+(\d+(?:\.\d+)?)/i);
  if (at) return timestampMs(at[1]) - now;
  const minutes = err.match(/try again in\s*~?\s*(\d+(?:\.\d+)?)\s*min/i);
  if (minutes) return Number(minutes[1]) * 60 * 1000;
  const requested = err.match(/Server requested (\d+)s retry delay/i);
  if (requested) return Number(requested[1]) * 1000;
  return undefined;
}

export default function register(pi) {
  // Shared by normal turns and stateless "direct" routes used for compaction.
  const short = {};
  const processed = new Map();
  let routed;
  let directModel;
  let response;
  let recovered = new Set();

  const setShort = (k, delay, now) => {
    short[k] = now + Math.min(MAX_COOLDOWN, delay);
    return short[k];
  };
  const clearShort = (k, provider) => {
    delete short[k];
    delete short[provider];
  };
  const activeShort = (now) => {
    for (const k of Object.keys(short)) {
      if (!(short[k] > now)) delete short[k];
      else if (short[k] > now + MAX_COOLDOWN) short[k] = now + MAX_COOLDOWN;
    }
  };
  const recordLimit = (m, provider = m?.provider, id = m?.model) => {
    if (!m || !shortProviders.has(provider)) return;
    const err = m.errorMessage ?? "";
    if (!isLimit(err)) return;
    const k = id ? provider + "/" + id : provider;
    const key = messageKey(provider, id, m);
    if (processed.has(key)) return;
    const now = Date.now();
    const headers = response && response.status >= 400 && response.provider === provider &&
      now - response.at < MAX_COOLDOWN ? response.headers : undefined;
    const until = setShort(k, bounded(resetDelay(now, err, headers)), now);
    processed.set(key, until);
    if (processed.size > 100) processed.delete(processed.keys().next().value);
    if (response?.provider === provider) response = undefined;
  };

  if (typeof pi.on === "function") {
    pi.on("after_provider_response", async (event) => {
      if (!routed || !shortProviders.has(routed.provider)) return;
      if (event.status >= 400) {
        const headers = {};
        for (const [k, v] of Object.entries(event.headers ?? {})) {
          if (/^(retry-after(-ms)?|x-codex-(primary|secondary)-(reset-after-seconds|reset-at|used-percent))$/i.test(k))
            headers[k.toLowerCase()] = v;
        }
        response = { status: event.status, provider: routed.provider, headers, at: Date.now() };
      }
    });

    pi.on("message_end", async (event, ctx) => {
      const m = event.message;
      if (m?.role !== "assistant" || !shortProviders.has(m.provider)) return;
      if (ctx?.model && !(ctx.model.provider === "enclava" && ctx.model.id === "fallback")) return;
      const k = m.provider + "/" + m.model;
      if (m.stopReason === "error") {
        recordLimit(m);
      } else if (m.stopReason === "stop" || m.stopReason === "toolUse" || m.stopReason === "length") {
        clearShort(k, m.provider);
        recovered.clear();
        if (response?.provider === m.provider) response = undefined;
      }
    });

    pi.on("session_compact_failed", async (event) => {
      if (event.aborted || !directModel || !shortProviders.has(directModel.provider)) return;
      const err = event.errorMessage ?? "";
      const now = Date.now();
      if (isLimit(err)) {
        const headers = response && response.provider === directModel.provider && response.status >= 400
          ? response.headers : undefined;
        setShort(keyOf(directModel), bounded(resetDelay(now, err, headers)), now);
        response = undefined;
      }
      directModel = undefined;
    });

    pi.on("session_compact", async () => {
      if (directModel && shortProviders.has(directModel.provider))
        clearShort(keyOf(directModel), directModel.provider);
      directModel = undefined;
    });

    // Pi does not retry Codex usage-limit errors by itself. Continue on the next ready model.
    pi.on("agent_before_settle", async (event, ctx) => {
      if (event.outcome === "aborted" || ctx?.signal?.aborted) return;
      if (!(ctx?.model?.provider === "enclava" && ctx.model.id === "fallback")) return;
      const branch = ctx.sessionManager?.getBranch?.() ?? [];
      let entry;
      for (let i = branch.length - 1; i >= 0; i--) {
        if (branch[i]?.type === "message" && branch[i]?.message?.role === "assistant") {
          entry = branch[i];
          break;
        }
        if (branch[i]?.type === "message" && branch[i]?.message?.role === "user") return;
      }
      const m = entry?.message;
      if (!m || m.stopReason !== "error" || !shortProviders.has(m.provider) || !isLimit(m.errorMessage ?? "")) return;
      if (recovered.has(entry.id) || recovered.size >= chain.length) return;
      recordLimit(m);
      const now = Date.now();
      activeShort(now);
      const registry = ctx.modelRegistry;
      const lastState = [...branch].reverse().find(e => e?.type === "custom" &&
        e.customType === "pi.virtual-model-state" && e.data?.provider === "enclava" &&
        e.data?.modelId === "fallback")?.data?.state;
      const priorUntil = lastState?.until ?? {};
      const ready = chain.map(([p, id]) => registry?.find(p, id)).filter(model =>
        model && registry.hasConfiguredAuth(model) && !(short[keyOf(model)] > now) &&
        !(short[model.provider] > now) &&
        (shortProviders.has(model.provider) ||
          (!(priorUntil[keyOf(model)] > now) && !(priorUntil[model.provider] > now))));
      if (!ready.length) return;
      recovered.add(entry.id);
      return {
        entries: [...(event.entries ?? []), { type: "context_edit", targetId: entry.id, replacement: null }],
        continue: true,
      };
    });
  }

  pi.registerVirtualModel({
    provider: "enclava", id: "fallback",
    name: "Codex > GLM > MiMo > Grok > Devin SWE > Claude > DeepSeek",
    thinkingLevels: ["low", "high", "max"], contextWindow: 128000, maxTokens: 32768,
    route(request, ctx) {
      const now = Date.now();
      const prior = request.state?.version === 2 ? request.state : {};
      const until = { ...prior.until };
      // Restore only short cooldowns from a saved session; discard legacy long blocks.
      if (!prior.shortCooldowns) {
        for (const [k, v] of Object.entries(until)) {
          if (shortProviders.has(providerOfKey(k)) && v > now && v <= now + MAX_COOLDOWN && !(short[k] > now))
            short[k] = v;
        }
      }
      for (const k of Object.keys(until)) if (shortProviders.has(providerOfKey(k))) delete until[k];
      activeShort(now);

      const retry = request.reason === "retry";
      const last = retry ? request.failed?.message :
        lastAssistant(request.messages) ?? lastAssistant(ctx.sessionManager?.getBranch?.());
      let fails = retry ? prior.fails ?? 0 : 0;
      let seen = prior.seen;
      const provider = request.failed?.model?.provider ?? last?.provider ?? prior.provider;
      const failedId = request.failed?.model?.id ?? last?.model;
      const err = last?.errorMessage ?? "";
      const key = [provider, failedId, last?.timestamp, err.length].join("|");
      const overflow = overflowPattern.test(err);
      let keep = request.reason === "continuation" || (retry && overflow);
      const inChain = chain.some(([p, id]) => p === provider && (!failedId || id === failedId)) ||
        chain.some(([p]) => p === provider);
      if ((retry || last?.stopReason === "error") && (retry || key !== seen) &&
          inChain && !overflow && err) {
        seen = key;
        const quota = quotaPattern.test(err);
        const rate = !quota && ratePattern.test(err);
        const outage = /EAI_AGAIN|ENOTFOUND|ECONN|fetch failed|timed? ?out|unreachable|overloaded|\b50[0234]\b/i.test(err);
        const coolKey = failedId ? provider + "/" + failedId : provider;
        if (shortProviders.has(provider) && isLimit(err)) {
          recordLimit(last, provider, failedId);
          fails = 0;
          keep = false;
        } else {
          if (!rate) fails++;
          if (quota || (!rate && (outage || !retry || fails >= 2))) {
            const reset = Number(err.match(/resets_in_seconds["': ]+(\d+)/i)?.[1]);
            if (shortProviders.has(provider)) {
              setShort(coolKey, quota ? bounded(resetDelay(now, err)) : 120000, now);
            } else {
              until[coolKey] = now + (quota ? (reset || 900) : 120) * 1000;
            }
            fails = 0;
          } else keep = true;
        }
      }
      activeShort(now);
      Object.assign(until, short);
      const cooling = (m) => (until[keyOf(m)] > now) || (until[m.provider] > now);
      const available = chain.map(([p, id]) => ctx.modelRegistry.find(p, id))
        .filter(m => m && ctx.modelRegistry.hasConfiguredAuth(m));
      const ready = available.filter(m => !cooling(m));
      const priorKey = prior.modelKey ?? prior.provider;
      const kept = keep && ready.find(m => keyOf(m) === priorKey || m.provider === priorKey);
      let model = kept || ready[0];
      // Return to a preferred provider as soon as its short cooldown has expired.
      if (kept && ready[0] && !overflow && shortProviders.has(ready[0].provider)) {
        const index = (m) => chain.findIndex(([p, id]) => p === m.provider && id === m.id);
        if (index(ready[0]) < index(kept)) model = ready[0];
      }
      if (!model) throw new Error("No fallback provider ready. Check Pi authentication or wait for cooldown.");
      routed = model;
      if (request.reason === "direct") directModel = model;
      return { model, thinkingLevel: "max", state: { version: 2, provider: model.provider, modelKey: keyOf(model), until, fails, seen, shortCooldowns: true } };
    }
  });
}
