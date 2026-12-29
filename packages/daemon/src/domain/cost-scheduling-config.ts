// Cost scheduling config: the opt-in switch for off-peak price deferral and the async Batch API
// lane. Off by default; the daemon's behaviour is exactly as before until an operator turns it on.
//
// Two ways to enable:
//  - env OPENRIG_COST_SCHEDULING=1|true (an explicit "0"/"false" keeps it off even with a file);
//  - <OPENRIG_HOME>/cost-scheduling.json with {"enabled": true, ...}.
//
// Shape of the file (every field optional except the ones the feature needs):
//   {
//     "enabled": true,
//     "defaultProvider": "deepseek",          // provider for untagged background rows
//     "deepseekHolidays": ["2027-01-01"],     // Chinese public holidays, YYYY-MM-DD UTC
//     "retrySeconds": 60,                     // concurrency-throttle retry interval
//     "batch": {                              // the async Batch API lane; omitted = off
//       "enabled": true,
//       "baseUrl": "https://api.openai.com",
//       "apiKeyEnv": "OPENAI_API_KEY",        // NAME of the env var; the value is never read here
//       "model": "gpt-4.1",
//       "systemPrompt": "..."                 // default system prompt for batched rows
//     }
//   }
//
// An invalid file (unreadable, not an object, wrong field types) disables the feature with one
// warning and never crashes the daemon; an invalid "batch" object drops just the batch lane.
// API key VALUES are never read or logged here — only the env var name from the config.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const COST_SCHEDULING_ENV = "OPENRIG_COST_SCHEDULING";
export const COST_SCHEDULING_FILE = "cost-scheduling.json";

export interface CostSchedulingBatchConfig {
  enabled: boolean;
  baseUrl: string;
  /** Name of the env var holding the API key. The key value itself never passes through here. */
  apiKeyEnv: string;
  model: string;
  systemPrompt?: string;
}

export interface CostSchedulingConfig {
  enabled: boolean;
  /** Provider id for rows without a provider:<id> tag; null = treat untagged rows as no-window. */
  defaultProvider: string | null;
  /** Chinese public holidays (YYYY-MM-DD UTC) for the DeepSeek profile; empty until supplied. */
  deepseekHolidays: readonly string[];
  /** Async Batch API lane; null when not (validly) configured or not enabled. */
  batch: CostSchedulingBatchConfig | null;
  /** Concurrency-throttle retry interval for deferred moves. */
  retrySeconds: number;
}

export const COST_SCHEDULING_DISABLED: CostSchedulingConfig = {
  enabled: false,
  defaultProvider: null,
  deepseekHolidays: [],
  batch: null,
  retrySeconds: 60,
};

export interface LoadCostSchedulingConfigDeps {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  warn?: (message: string) => void;
}

const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The loader's default warn (a stable identity, so the dedupe below holds across re-reads). */
const defaultWarn = (message: string): void => {
  console.warn(message);
};

/** Each distinct warning fires once per warn function: a re-read each tick never spams the log,
 *  while a test's own collector still sees its warnings. */
const warned = new WeakMap<(message: string) => void, Set<string>>();

function warnOnce(warn: (message: string) => void, message: string): void {
  let seen = warned.get(warn);
  if (seen === undefined) {
    seen = new Set<string>();
    warned.set(warn, seen);
  }
  if (seen.has(message)) return;
  seen.add(message);
  warn(message);
}

/** True only for "1"/"true" (case-insensitive, trimmed); anything else is not an opt-in. */
function envFlag(value: string | undefined): boolean | null {
  if (value === undefined || value.trim() === "") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  return null;
}

function isValidProviderId(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim().length <= 64;
}

function validHolidays(value: unknown, warn: (message: string) => void): string[] {
  if (!Array.isArray(value)) return [];
  const dates: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && ISO_DATE.test(entry)) dates.push(entry);
    else warnOnce(warn, `[cost-scheduling] ignoring invalid holiday date ${JSON.stringify(entry)} (expected YYYY-MM-DD)`);
  }
  return dates;
}

/** Parses the batch lane; null when absent or invalid (invalid warns and drops only the lane). */
function parseBatch(raw: unknown, warn: (message: string) => void): CostSchedulingBatchConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnOnce(warn, "[cost-scheduling] ignoring invalid 'batch' (expected an object); batch lane stays off");
    return null;
  }
  const batch = raw as Record<string, unknown>;
  if (batch.enabled !== true) return null;
  const baseUrl = typeof batch.baseUrl === "string" ? batch.baseUrl.trim() : "";
  const apiKeyEnv = typeof batch.apiKeyEnv === "string" ? batch.apiKeyEnv.trim() : "";
  const model = typeof batch.model === "string" ? batch.model.trim() : "";
  if (baseUrl === "" || apiKeyEnv === "" || model === "" || !ENV_VAR_NAME.test(apiKeyEnv)) {
    warnOnce(warn, "[cost-scheduling] ignoring invalid 'batch' (needs non-empty baseUrl, model and a valid apiKeyEnv name); batch lane stays off");
    return null;
  }
  const config: CostSchedulingBatchConfig = { enabled: true, baseUrl, apiKeyEnv, model };
  if (typeof batch.systemPrompt === "string" && batch.systemPrompt.trim() !== "") config.systemPrompt = batch.systemPrompt;
  return config;
}

/** Reads and validates the config. Never throws: an invalid file means disabled plus a warning. */
export function loadCostSchedulingConfig(deps: LoadCostSchedulingConfigDeps = {}): CostSchedulingConfig {
  const env = deps.env ?? process.env;
  const home = deps.home ?? "";
  const warn = deps.warn ?? defaultWarn;

  const flag = envFlag(env[COST_SCHEDULING_ENV]);
  const filePath = home === "" ? "" : join(home, COST_SCHEDULING_FILE);
  const exists = deps.exists ?? ((path: string) => existsSync(path));
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));

  let file: Record<string, unknown> | null = null;
  let fileInvalid = false;
  if (filePath !== "" && exists(filePath)) {
    try {
      const parsed: unknown = JSON.parse(readFile(filePath));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        warnOnce(warn, `[cost-scheduling] ${COST_SCHEDULING_FILE} is not a JSON object; cost scheduling stays off`);
        fileInvalid = true;
      } else {
        file = parsed as Record<string, unknown>;
      }
    } catch (error) {
      warnOnce(warn, `[cost-scheduling] ${COST_SCHEDULING_FILE} could not be read or parsed (${error instanceof Error ? error.message : String(error)}); cost scheduling stays off`);
      fileInvalid = true;
    }
  }
  // An invalid file means off, even with the env opt-in: the operator must fix it first. An env
  // "0"/"false" means off, even with a valid file: an explicit opt-out wins over the file.
  if (fileInvalid || flag === false) return COST_SCHEDULING_DISABLED;

  if (file !== null) {
    const enabledField = file.enabled;
    if (enabledField !== undefined && typeof enabledField !== "boolean") {
      warnOnce(warn, "[cost-scheduling] 'enabled' must be true or false; cost scheduling stays off");
      return COST_SCHEDULING_DISABLED;
    }
  }
  const fileEnabled = file?.enabled === true;
  const enabled = flag === true || (flag === null && fileEnabled);

  if (!enabled) return COST_SCHEDULING_DISABLED;

  const defaultProviderRaw = file?.defaultProvider;
  if (defaultProviderRaw !== undefined && !isValidProviderId(defaultProviderRaw)) {
    warnOnce(warn, "[cost-scheduling] 'defaultProvider' must be a short non-empty string; cost scheduling stays off");
    return COST_SCHEDULING_DISABLED;
  }
  const retryRaw = file?.retrySeconds;
  if (retryRaw !== undefined && (typeof retryRaw !== "number" || !Number.isFinite(retryRaw) || retryRaw <= 0)) {
    warnOnce(warn, "[cost-scheduling] 'retrySeconds' must be a positive number; cost scheduling stays off");
    return COST_SCHEDULING_DISABLED;
  }
  const holidaysRaw = file?.deepseekHolidays;
  if (holidaysRaw !== undefined && !Array.isArray(holidaysRaw)) {
    warnOnce(warn, "[cost-scheduling] 'deepseekHolidays' must be an array of YYYY-MM-DD strings; cost scheduling stays off");
    return COST_SCHEDULING_DISABLED;
  }

  return {
    enabled: true,
    defaultProvider: typeof defaultProviderRaw === "string" ? defaultProviderRaw.trim() : null,
    deepseekHolidays: holidaysRaw === undefined ? [] : validHolidays(holidaysRaw, warn),
    batch: parseBatch(file?.batch, warn),
    retrySeconds: typeof retryRaw === "number" ? retryRaw : 60,
  };
}
