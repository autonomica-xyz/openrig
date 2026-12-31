// Enclava fallback router, 2026-12-31 revision (maintainer): quota-aware classifier,
// per-model cooldowns, Claude/Grok/Devin rungs through the local omp gateway.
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

function lastAssistant(entries) {
  for (let i = (entries?.length ?? 0) - 1; i >= 0; i--) {
    const m = entries[i]?.message ?? entries[i];
    if (m?.role === "assistant") return m;
  }
}

const keyOf = (m) => m.provider + "/" + m.id;

export default function register(pi) {
  pi.registerVirtualModel({
    provider: "enclava", id: "fallback",
    name: "Codex > GLM > MiMo > Grok > Devin SWE > Claude > DeepSeek",
    thinkingLevels: ["low", "high", "max"], contextWindow: 128000, maxTokens: 32768,
    route(request, ctx) {
      const now = Date.now();
      const prior = request.state?.version === 2 ? request.state : {};
      const until = { ...prior.until };
      const retry = request.reason === "retry";
      const last = retry ? request.failed?.message :
        lastAssistant(request.messages) ?? lastAssistant(ctx.sessionManager?.getBranch?.());
      let fails = retry ? prior.fails ?? 0 : 0;
      let seen = prior.seen;
      const provider = request.failed?.model?.provider ?? last?.provider ?? prior.provider;
      const failedId = request.failed?.model?.id ?? last?.model;
      const err = last?.errorMessage ?? "";
      const key = [provider, failedId, last?.timestamp, err.length].join("|");
      const overflow = /context[_ ](length|window)|overflow|too many tokens|prompt is too long/i.test(err);
      let keep = request.reason === "continuation" || (retry && overflow);
      const inChain = chain.some(([p, id]) => p === provider && (!failedId || id === failedId)) ||
        chain.some(([p]) => p === provider);
      if ((retry || last?.stopReason === "error") && (retry || key !== seen) &&
          inChain && !overflow && err) {
        seen = key;
        const quota = /quota|usage[_ ]limit|limit.?exhausted|limit will reset|spending limit|insufficient|credits|billing|unauthorized|authentication|invalid.api.key|\b1310\b|\b40[13]\b/i.test(err);
        const rate = !quota && /1302|rate.?limit|too many requests|\b429\b/i.test(err);
        const outage = /EAI_AGAIN|ENOTFOUND|ECONN|fetch failed|timed? ?out|unreachable|overloaded|\b50[0234]\b/i.test(err);
        if (!rate) fails++;
        const coolKey = failedId ? provider + "/" + failedId : provider;
        if (quota || (!rate && (outage || !retry || fails >= 2))) {
          const reset = Number(err.match(/resets_in_seconds["': ]+(\d+)/i)?.[1]);
          until[coolKey] = now + (quota ? (reset || 900) : 120) * 1000;
          fails = 0;
        } else keep = true;
      }
      const cooling = (m) => (until[keyOf(m)] > now) || (until[m.provider] > now);
      const available = chain.map(([p, id]) => ctx.modelRegistry.find(p, id))
        .filter(m => m && ctx.modelRegistry.hasConfiguredAuth(m));
      const ready = available.filter(m => !cooling(m));
      const priorKey = prior.modelKey ?? prior.provider;
      const model = (keep && ready.find(m => keyOf(m) === priorKey || m.provider === priorKey)) || ready[0];
      if (!model) throw new Error("No fallback provider ready. Check Pi authentication or wait for cooldown.");
      return { model, thinkingLevel: "max", state: { version: 2, provider: model.provider, modelKey: keyOf(model), until, fails, seen } };
    }
  });
}
