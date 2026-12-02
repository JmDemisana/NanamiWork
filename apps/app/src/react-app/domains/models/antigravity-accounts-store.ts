import { create } from "zustand";
import type { Client } from "@/app/types";
import { modelAdmissionFence } from "@/app/lib/model-admission-fence";
import { LocalRouterQuotaExhaustedError } from "./local-router-errors";
import { isLocalRouterQuotaExhausted } from "./nanami-local-router";
import {
  desktopFetchViaMain,
  getCachedDesktopHomeDir,
  readOpencodeConfig,
  writeOpencodeConfig,
  readNanamiConfigFile,
  writeNanamiConfigFile,
  type OpencodeConfigFile,
} from "@/app/lib/desktop";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import {
  discoverNewAntigravityModels,
  selectableAntigravityModelIds,
  type AntigravityCatalog,
} from "./antigravity-new-models";

const ANTIGRAVITY_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const ANTIGRAVITY_CLIENT_SECRET = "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";
const ANTIGRAVITY_MODELS_ENDPOINT =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
const ANTIGRAVITY_HUB_USER_AGENT =
  "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)";

export type ThinkingTier = "low" | "medium" | "high";

export type AntigravityModelItem = {
  familyKey: string;
  modelID: string;
  rawId: string;
  displayName: string;
  remainingFraction: number | null;
  resetTime: string | null;
  isPlusOnly?: boolean;
  supportsThinkingTier: boolean;
  tierModelIds?: Partial<Record<ThinkingTier, string>>;
};

export type AntigravityFamilyQuota = {
  family: string;
  label: string;
  remainingFraction: number;
  resetTime: string | null;
  period?: "5h" | "weekly";
};

export type AntigravityAccountInfo = {
  email: string;
  refreshToken: string;
  projectId: string;
  managedProjectId: string;
  addedAt: number;
  lastUsed: number;
  isActive: boolean;
  isPlus: boolean;
  models: AntigravityModelItem[];
  quotas: AntigravityFamilyQuota[];
  quotaLoading: boolean;
  quotaError: string | null;
  verificationRequired?: boolean;
  verificationUrl?: string;
  verificationReason?: string;
};

type RawStoredAccount = {
  email?: string;
  refreshToken?: string;
  projectId?: string;
  managedProjectId?: string;
  addedAt?: number;
  lastUsed?: number;
  enabled?: boolean;
  verificationRequired?: boolean;
  verificationUrl?: string;
  verificationReason?: string;
};

type NanamiAntigravityMeta = {
  activeEmail?: string;
  activeIndex?: number;
  thinkingTier?: ThinkingTier;
  deletedAtByEmail?: Record<string, number>;
  accounts?: RawStoredAccount[];
};

export const DEFAULT_ANTIGRAVITY_IDE_MODELS: readonly AntigravityModelItem[] = [
  {
    familyKey: "gemini-4-hydrogen",
    modelID: "antigravity-gemini-4-hydrogen-high",
    rawId: "gemini-4-hydrogen-high",
    displayName: "Gemini 4 Hydrogen",
    remainingFraction: null,
    resetTime: null,
    supportsThinkingTier: true,
    tierModelIds: {
      low: "antigravity-gemini-4-hydrogen-low",
      medium: "antigravity-gemini-4-hydrogen-medium",
      high: "antigravity-gemini-4-hydrogen-high",
    },
  },
];

export function resolveAntigravityModelForTier(
  item: AntigravityModelItem,
  tier: ThinkingTier,
): string {
  return item.tierModelIds?.[tier] ?? item.modelID;
}

export function resolveAntigravityModelVariant(item: AntigravityModelItem, tier: ThinkingTier): ThinkingTier | undefined {
  if (!item.supportsThinkingTier) return undefined;
  if (!item.tierModelIds || item.tierModelIds[tier]) return tier;
  return extractThinkingTierFromModelId(resolveAntigravityModelForTier(item, tier), tier);
}

export function findAntigravityModelItem(
  models: readonly AntigravityModelItem[],
  modelID: string,
): AntigravityModelItem | undefined {
  return models.find(
    (m) =>
      m.modelID === modelID ||
      m.tierModelIds?.low === modelID ||
      m.tierModelIds?.medium === modelID ||
      m.tierModelIds?.high === modelID,
  );
}

export function extractThinkingTierFromModelId(
  modelID: string,
  fallback: ThinkingTier = "high",
): ThinkingTier {
  if (modelID.endsWith("-low")) return "low";
  if (modelID.endsWith("-medium") && !modelID.includes("gpt-oss")) return "medium";
  if (modelID.endsWith("-high")) return "high";
  return fallback;
}

export function formatQuotaResetShort(resetTime: string | null | undefined): string | null {
  if (!resetTime) return null;
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target)) return null;
  const diffMs = target - Date.now();
  if (diffMs <= 0) return "Ready";
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) {
    const remMins = mins % 60;
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

async function getNanamiConfigDir(): Promise<string> {
  try {
    const config = await readOpencodeConfig("global");
    if (config.path) return config.path.replace(/\\/g, "/").replace(/\/[^/]+$/, "");
  } catch {}
  const home = (await getCachedDesktopHomeDir()) || "";
  return home ? `${home.replace(/\\/g, "/")}/.config/nanamiwork` : ".config/nanamiwork";
}

async function readNanamiMetaAndConfigDir(strict = false): Promise<{
  configDir: string;
  meta: NanamiAntigravityMeta;
}> {
  const configDir = await getNanamiConfigDir();
  let meta: NanamiAntigravityMeta = {};
  try {
    const res = (await readOpencodeConfig("project", configDir)) as OpencodeConfigFile;
    if (strict && res?.exists && !res.content?.trim()) throw new Error("Account settings are empty.");
    if (res?.content?.trim()) {
      const errors: ParseError[] = [];
      const parsed = (parse(res.content, errors) ?? {}) as {
        x_nanami_antigravity?: NanamiAntigravityMeta;
      };
      if (strict && errors.length) throw new Error("Account settings are invalid.");
      if (parsed.x_nanami_antigravity && typeof parsed.x_nanami_antigravity === "object") {
        meta = parsed.x_nanami_antigravity;
      }
    }
  } catch (error) {
    if (strict) throw new Error("Could not read Antigravity account settings.", { cause: error });
  }
  return { configDir, meta };
}

async function writeNanamiMeta(updater: (prev: NanamiAntigravityMeta) => NanamiAntigravityMeta, strict = false): Promise<void> {
  try {
    const configDir = await getNanamiConfigDir();
    const res = (await readOpencodeConfig("project", configDir)) as OpencodeConfigFile;
    const raw = res?.content?.trim()
      ? res.content
      : "{\n  \"$schema\": \"https://opencode.ai/config.json\"\n}\n";
    const parsed = (parse(raw) ?? {}) as {
      x_nanami_antigravity?: NanamiAntigravityMeta;
    };
    const nextMeta = updater(parsed.x_nanami_antigravity ?? {});
    const edits = modify(raw, ["x_nanami_antigravity"], nextMeta, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    });
    const result: unknown = await writeOpencodeConfig("project", configDir, applyEdits(raw, edits));
    if (strict && (!result || typeof result !== "object" || Reflect.get(result, "ok") !== true)) {
      throw new Error("The desktop could not save the account selection.");
    }
  } catch (err) {
    if (strict) throw new Error("Could not update the Antigravity account selection.", { cause: err });
    console.warn("Could not write x_nanami_antigravity metadata:", err);
  }
}

const ROUTER_PIN_FILE = "nanami-local-router-antigravity.json";
type RouterPin = { version: 1; selectedEmail: string; originalEnabled: Record<string, boolean | null> };

async function clearRouterPin(): Promise<boolean> {
  const cleared = await writeNanamiConfigFile(ROUTER_PIN_FILE, "{}\n");
  return Boolean(cleared.ok);
}

async function readRouterPin(): Promise<RouterPin | null> {
  const saved = await readNanamiConfigFile(ROUTER_PIN_FILE);
  if (!saved.exists || !saved.content?.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(saved.content);
  } catch {
    // A corrupt pin cannot be restored from, and keeping it would block every
    // later account selection. Drop it and treat the router as unpinned.
    await clearRouterPin();
    return null;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length === 0) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Reflect.get(parsed, "version") !== 1
    || typeof Reflect.get(parsed, "selectedEmail") !== "string") {
    await clearRouterPin();
    return null;
  }
  const flags: unknown = Reflect.get(parsed, "originalEnabled");
  if (!flags || typeof flags !== "object" || Array.isArray(flags)
    || Object.values(flags).some((value) => value !== null && typeof value !== "boolean")) {
    await clearRouterPin();
    return null;
  }
  return { version: 1, selectedEmail: Reflect.get(parsed, "selectedEmail"), originalEnabled: flags as Record<string, boolean | null> };
}

function matchesRouterPin(accounts: Array<Record<string, unknown>>, pin: RouterPin): boolean {
  const seen = new Set<string>();
  const valid = accounts.every((account) => {
    const email = String(account.email ?? "").trim().toLowerCase();
    if (!email || seen.has(email)) return false;
    seen.add(email);
    return account.enabled === (email === pin.selectedEmail);
  });
  return valid && seen.has(pin.selectedEmail);
}

/** Recover identities only when the stored credential identifies exactly one saved account. */
function recoverAntigravityIdentities(accounts: Array<Record<string, unknown>>, meta: NanamiAntigravityMeta) {
  const saved = (meta.accounts ?? []).filter((account) => {
    const email = account.email?.trim().toLowerCase();
    if (!email || !account.refreshToken) return false;
    const deleted = meta.deletedAtByEmail?.[email];
    return !deleted || Math.max(account.addedAt ?? 0, account.lastUsed ?? 0) > deleted;
  });
  for (const account of accounts) {
    if (typeof account.email === "string" && account.email.trim()) continue;
    const token = account.refreshToken;
    const matches = typeof token === "string" && token ? saved.filter((item) => item.refreshToken === token) : [];
    if (matches.length !== 1) throw new Error("Antigravity account identities cannot be matched safely.");
    account.email = matches[0]!.email;
  }
  return saved;
}

/** Restore only the flags the router pinned, without replacing account records. */
export async function restoreAntigravityRouterPin(): Promise<void> {
  lastActivatedAntigravityRouterSession = null;
  const pin = await readRouterPin();
  if (!pin) return;
  const saved = await readNanamiConfigFile("antigravity-accounts.json");
  if (!saved.exists || !saved.content) throw new Error("Antigravity account storage is unavailable.");
  const data = JSON.parse(saved.content) as { accounts?: Array<Record<string, unknown>> };
  if (Array.isArray(data.accounts) && data.accounts.some((account) => !String(account.email ?? "").trim())) {
    const { meta } = await readNanamiMetaAndConfigDir(true);
    recoverAntigravityIdentities(data.accounts, meta);
  }
  if (!Array.isArray(data.accounts) || !matchesRouterPin(data.accounts, pin)) {
    // The upstream plugin rewrote the account file while the router was
    // pinned, so the recorded flags no longer describe it. Leave the file
    // untouched and drop the unusable pin instead of failing forever.
    await clearRouterPin();
    return;
  }
  for (const account of data.accounts) {
    const email = String(account.email ?? "").trim().toLowerCase();
    if (!Object.hasOwn(pin.originalEnabled, email)) continue;
    const original = pin.originalEnabled[email];
    if (original === null) delete account.enabled;
    else account.enabled = original;
  }
  const accountWrite = await writeNanamiConfigFile("antigravity-accounts.json", JSON.stringify(data, null, 2) + "\n");
  if (!accountWrite.ok) throw new Error("Could not restore Antigravity account settings.");
  const pinWrite = await writeNanamiConfigFile(ROUTER_PIN_FILE, "{}\n");
  if (!pinWrite.ok) throw new Error("Could not finish restoring Antigravity account settings.");
}

export async function syncAntigravityDiskState(email?: string, modelId?: string, options?: { exactAccount?: boolean; strict?: boolean; expectedRefreshToken?: string; skipIfRouterPinned?: boolean }): Promise<void> {
  try {
    const accRes = await readNanamiConfigFile("antigravity-accounts.json");
    if (!accRes.exists || !accRes.content) {
      if (options?.strict) throw new Error("Antigravity account storage is unavailable.");
      return;
    }
    const data = JSON.parse(accRes.content) as {
      accounts?: Array<Record<string, unknown>>;
      activeIndex?: number;
      activeIndexByFamily?: Record<string, number>;
    };
    if (!Array.isArray(data.accounts)) {
      if (options?.strict) throw new Error("No Antigravity accounts are available.");
      return;
    }

    const lowerTarget = (email ?? "").toLowerCase();
    if (
      lastActivatedAntigravityRouterSession &&
      (!options?.exactAccount || lowerTarget !== lastActivatedAntigravityRouterSession.email.toLowerCase())
    ) {
      lastActivatedAntigravityRouterSession = null;
    }
    let previousPin = await readRouterPin();
    const needsRecovery = options?.exactAccount && (data.accounts.some((account) => !String(account.email ?? "").trim())
      || !data.accounts.some((account) => String(account.email ?? "").toLowerCase() === lowerTarget));
    if (needsRecovery) {
      const { meta } = await readNanamiMetaAndConfigDir(true);
      const savedAccounts = recoverAntigravityIdentities(data.accounts, meta);
      if (!data.accounts.some((account) => String(account.email ?? "").toLowerCase() === lowerTarget)) {
        const matches = savedAccounts.filter((account) => account.email?.trim().toLowerCase() === lowerTarget);
        if (matches.length !== 1 || matches[0]?.refreshToken !== options.expectedRefreshToken
          || savedAccounts.filter((account) => account.refreshToken === matches[0]?.refreshToken).length !== 1) {
          throw new Error("The selected Antigravity account cannot be matched safely.");
        }
        data.accounts.push({ ...matches[0] });
      }
    }
    // The upstream plugin rewrites the account file whenever it rotates. That
    // makes the recorded pin stale, and a stale pin can neither be restored
    // nor validated. Drop it instead of blocking account selection forever.
    if (previousPin && !matchesRouterPin(data.accounts, previousPin)) {
      if (options?.exactAccount && !(await clearRouterPin())) {
        throw new Error("Could not reset the previous Local Router account state.");
      }
      previousPin = null;
    }
    if (data.accounts.length === 0) {
      if (options?.strict) throw new Error("No Antigravity accounts are available.");
      return;
    }
    let targetIndex = data.accounts.findIndex((a) => String(a.email ?? "").toLowerCase() === lowerTarget);
    if (targetIndex < 0) {
      if (options?.strict) throw new Error("The selected Antigravity account is no longer available.");
      targetIndex = Math.min(Math.max(0, data.activeIndex ?? 0), data.accounts.length - 1);
    }
    if (options?.exactAccount && (data.accounts[targetIndex]?.verificationRequired
      || (options.expectedRefreshToken && data.accounts[targetIndex]?.refreshToken !== options.expectedRefreshToken))) {
      throw new Error("The selected Antigravity account changed or needs verification.");
    }
    if (options?.exactAccount) {
      const emails = data.accounts.map((account) => String(account.email ?? "").trim().toLowerCase());
      if (emails.some((value) => !value) || new Set(emails).size !== emails.length) {
        throw new Error("Antigravity account identities cannot be matched safely.");
      }
    }
    if (!options?.exactAccount && previousPin && options?.skipIfRouterPinned) return;

    const currentModel = modelId ?? "";
    const isClaude55 = currentModel.includes("5-5");
    const isClaude46 = currentModel.includes("4-6");
    const livePlusByEmail = new Map(
      useAntigravityAccountsStore
        .getState()
        .accounts.map((account) => [account.email.toLowerCase(), account.isPlus]),
    );
    const isPlusAccountRecord = (a: Record<string, unknown>) => {
      const key = String(a.email ?? "").trim().toLowerCase();
      if (key && livePlusByEmail.has(key)) return livePlusByEmail.get(key) === true;
      return (
        a.isPlus === true ||
        (a.cachedQuota as { claude?: { modelCount?: number } } | undefined)?.claude?.modelCount === 6
      );
    };

    // If Claude 5.5, ensure active account is Plus
    if (!options?.exactAccount && isClaude55) {
      const plusIdx = data.accounts.findIndex(isPlusAccountRecord);
      if (plusIdx >= 0) targetIndex = plusIdx;
    } else if (!options?.exactAccount && isClaude46) {
      // If Claude 4.6, ensure active account is Free
      if (isPlusAccountRecord(data.accounts[targetIndex] ?? {})) {
        const freeIdx = data.accounts.findIndex((a) => !isPlusAccountRecord(a));
        if (freeIdx >= 0) targetIndex = freeIdx;
      }
    }

    data.activeIndex = targetIndex;
    data.activeIndexByFamily = { claude: targetIndex, gemini: targetIndex };

    if (options?.exactAccount) {
      const originalEnabled = { ...(previousPin?.originalEnabled ?? {}) };
      for (const account of data.accounts) {
        const key = String(account.email ?? "").trim().toLowerCase();
        if (!key || Object.hasOwn(originalEnabled, key)) continue;
        if (account.enabled !== undefined && typeof account.enabled !== "boolean") throw new Error("Antigravity account state is invalid.");
        originalEnabled[key] = typeof account.enabled === "boolean" ? account.enabled : null;
      }
      const pin: RouterPin = { version: 1, selectedEmail: String(data.accounts[targetIndex]?.email ?? "").trim().toLowerCase(), originalEnabled };
      const pinWrite = await writeNanamiConfigFile(ROUTER_PIN_FILE, JSON.stringify(pin, null, 2) + "\n");
      if (!pinWrite.ok) throw new Error("Could not preserve Antigravity account settings.");
    }

    // Set enabled flag per account based on model eligibility
    data.accounts.forEach((a, i) => {
      if (options?.exactAccount) {
        // The upstream plugin otherwise rotates to another account after a
        // 429, even if the router excluded that account. One enabled account
        // makes its fallback fail closed instead of bypassing the router.
        a.enabled = i === targetIndex && !a.verificationRequired;
        return;
      }
      const isPlusAcc = isPlusAccountRecord(a);
      if (isClaude55) {
        a.enabled = isPlusAcc && !a.verificationRequired;
      } else if (isClaude46) {
        a.enabled = !isPlusAcc && !a.verificationRequired;
      } else {
        a.enabled = !a.verificationRequired;
      }
    });
    if (
      !options?.exactAccount &&
      !data.accounts.some((a) => a.enabled === true) &&
      data.accounts[targetIndex] &&
      !data.accounts[targetIndex].verificationRequired
    ) {
      data.accounts[targetIndex].enabled = true;
    }

    const accountWrite = await writeNanamiConfigFile("antigravity-accounts.json", JSON.stringify(data, null, 2) + "\n");
    if (options?.strict && !accountWrite.ok) throw new Error("Could not save the Antigravity account selection.");
    if (!options?.exactAccount && previousPin) {
      const pinWrite = await writeNanamiConfigFile(ROUTER_PIN_FILE, "{}\n");
      if (options?.strict && !pinWrite.ok) throw new Error("Could not clear the previous Local Router account state.");
    }

    // Also enforce sticky selection in antigravity.json
    const cfgRes = await readNanamiConfigFile("antigravity.json");
    let cfg: Record<string, unknown> = {};
    if (cfgRes.content?.trim()) {
      try {
        const parsedCfg: unknown = parse(cfgRes.content);
        if (parsedCfg && typeof parsedCfg === "object" && !Array.isArray(parsedCfg)) {
          cfg = parsedCfg as Record<string, unknown>;
        }
      } catch {
        cfg = {};
      }
    }
    cfg.account_selection_strategy = "sticky";
    cfg.soft_quota_threshold_percent = 100;
    cfg.proactive_token_refresh = true;
    cfg.scheduling_mode = "balance";
    cfg.max_rate_limit_wait_seconds = 10;
    cfg.max_cache_first_wait_seconds = 5;
    cfg.default_retry_after_seconds = 10;
    cfg.max_backoff_seconds = 10;
    cfg.empty_response_max_attempts = 2;
    cfg.empty_response_retry_delay_ms = 1000;
    cfg.request_jitter_max_ms = 0;
    const configWrite = await writeNanamiConfigFile("antigravity.json", JSON.stringify(cfg, null, 2) + "\n");
    if (options?.strict && !configWrite.ok) throw new Error("Could not save Antigravity routing settings.");
  } catch (err) {
    if (options?.strict) {
      const reason = err instanceof Error && err.message ? `: ${err.message.replace(/\.$/, "")}` : "";
      throw new Error(`Could not prepare the selected Antigravity account${reason}`, { cause: err });
    }
    console.warn("Could not sync Antigravity disk state:", err);
  }
}

export async function syncDiskAccountsViaTerminal(
  action?: { type: "select"; email: string } | { type: "delete"; email: string },
): Promise<void> {
  lastActivatedAntigravityRouterSession = null;
  const terminal = typeof window !== "undefined" ? window.__OPENWORK_ELECTRON__?.terminal : undefined;
  if (!terminal?.create || !terminal?.write) return;
  try {
    const home = (await getCachedDesktopHomeDir()) || "";
    if (!home) return;
    const script = `
const fs = require('fs');
const path = require('path');
const parseJ = (raw) => JSON.parse(String(raw || '').replace(/^\\uFEFF/, '').replace(/\\\\"|"(?:\\\\"|[^"])*"|(\\/\\/.*|\\/\\*[\\s\\S]*?\\*\\/)/g, (m, g) => (g ? '' : m)).replace(/,(\\s*[}\\]])/g, '$1'));
const home = ${JSON.stringify(home)};
const cfgDir = process.env.OPENCODE_CONFIG_DIR || path.join(home, '.config', 'nanamiwork');
fs.mkdirSync(cfgDir, { recursive: true });
const accFile = path.join(cfgDir, 'antigravity-accounts.json');
const jsoncFile = path.join(cfgDir, 'opencode.jsonc');
const jsonFile = path.join(cfgDir, 'opencode.json');
const action = ${JSON.stringify(action ?? null)};

if (!fs.existsSync(accFile)) {
  fs.writeFileSync(accFile, JSON.stringify({ activeIndex: 0, accounts: [] }, null, 2) + '\\n', 'utf8');
}
if (fs.existsSync(accFile)) {
  const data = parseJ(fs.readFileSync(accFile, 'utf8'));
  let meta = {};
  if (fs.existsSync(jsoncFile)) {
    try { meta = parseJ(fs.readFileSync(jsoncFile, 'utf8')).x_nanami_antigravity || {}; } catch {}
  }
  const delMap = { ...(meta.deletedAtByEmail || {}) };
  if (action && action.type === 'delete') {
    delMap[action.email.toLowerCase()] = Date.now();
  }
  if (Array.isArray(data.accounts)) {
    const savedAccounts = Array.isArray(meta.accounts) ? meta.accounts : [];
    // Some plugin versions omit email. Never discard such an account or
    // overwrite NanamiWork's saved list unless its identity is unambiguous.
    for (const account of data.accounts) {
      if (!account || account.email) continue;
      const matches = account.refreshToken ? savedAccounts.filter(saved => saved && saved.email && saved.refreshToken === account.refreshToken) : [];
      if (matches.length !== 1) throw new Error('Antigravity account identity is unavailable or ambiguous.');
      account.email = matches[0].email;
    }
    data.accounts = data.accounts.filter(a => {
      if (!a || !a.email || !a.refreshToken) return false;
      const k = String(a.email).toLowerCase();
      if (action && action.type === 'delete' && k === action.email.toLowerCase()) return false;
      const delAt = delMap[k];
      const ts = Math.max(a.addedAt || 0, a.lastUsed || 0);
      if (delAt && ts <= delAt) return false;
      if (delAt && ts > delAt) delete delMap[k];
      return true;
    });
    const targetEmail = (action && action.type === 'select') ? action.email : (meta.activeEmail || '');
    if (targetEmail) {
      const idx = data.accounts.findIndex(a => String(a.email || '').toLowerCase() === String(targetEmail).toLowerCase());
      if (idx >= 0) {
        data.activeIndex = idx;
        data.activeIndexByFamily = { claude: idx, gemini: idx };
        data.accounts.forEach((a) => { a.enabled = true; });
      }
    }
    const activeIdx = Math.min(Math.max(0, data.activeIndex ?? 0), Math.max(0, data.accounts.length - 1));
    data.activeIndex = activeIdx;
    fs.writeFileSync(accFile, JSON.stringify(data, null, 2) + '\\n', 'utf8');
    const activeEmail = data.accounts[activeIdx]?.email || '';
    data.accounts.forEach(a => {
      a.enabled = !a.verificationRequired;
    });
    const sanitized = data.accounts.map(a => ({
      email: a.email,
      refreshToken: a.refreshToken,
      projectId: a.projectId || '',
      managedProjectId: a.managedProjectId || '',
      addedAt: a.addedAt || Date.now(),
      lastUsed: a.lastUsed || 0,
      enabled: !a.verificationRequired,
      verificationRequired: Boolean(a.verificationRequired),
      verificationUrl: a.verificationUrl || '',
      verificationReason: a.verificationReason || '',
    }));
    const present = new Set(sanitized.map(a => String(a.email).toLowerCase()));
    for (const saved of savedAccounts) {
      if (!saved || !saved.email || !saved.refreshToken) continue;
      const key = String(saved.email).toLowerCase();
      const deletedAt = delMap[key];
      if (present.has(key) || (action && action.type === 'delete' && key === action.email.toLowerCase())
        || (deletedAt && Math.max(saved.addedAt || 0, saved.lastUsed || 0) <= deletedAt)) continue;
      sanitized.push(saved);
      present.add(key);
    }
    for (const f of [jsoncFile, jsonFile]) {
      const cfg = fs.existsSync(f) ? parseJ(fs.readFileSync(f, 'utf8')) : { $schema: 'https://opencode.ai/config.json' };
      cfg.x_nanami_antigravity = {
        ...meta,
        activeEmail,
        activeIndex: activeIdx,
        deletedAtByEmail: delMap,
        accounts: sanitized,
      };
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\\n', 'utf8');
    }
  }
}
`.trim();
    const bytes = new TextEncoder().encode(script);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    const b64 = btoa(binary);
    const { terminalId } = await terminal.create({ cwd: home, cols: 80, rows: 10 });
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub?.();
        resolve();
      };
      const timer = setTimeout(() => {
        void terminal.kill?.(terminalId);
        done();
      }, 5000);
      const unsub = terminal.onExit?.((payload) => {
        if (payload.terminalId === terminalId) {
          done();
        }
      });
      void terminal.write?.(
        terminalId,
        `node -e "eval(Buffer.from('${b64}','base64').toString('utf8'));process.exit(0)"\r\nexit\r\n`,
      );
    });
  } catch (err) {
    console.warn("Could not sync antigravity-accounts.json via terminal:", err);
  }
}

const OAUTH_ACCESS_TOKEN_CACHE = new Map<string, { accessToken: string; expiresAt: number }>();
const ROUTER_QUOTA_FRESH_TTL_MS = 3 * 60_000;
const ROUTER_QUOTA_BG_REFRESH_MS = 30_000;

function cachedAntigravityAuthFields(refreshToken: string): { access: string; expires: number } {
  const cached = OAUTH_ACCESS_TOKEN_CACHE.get(refreshToken);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return { access: cached.accessToken, expires: cached.expiresAt };
  }
  return { access: "", expires: 0 };
}
type CatalogIdentity = Pick<AntigravityAccountInfo, "email" | "refreshToken" | "projectId" | "managedProjectId">;
const lastQuotaFetchedByEmail = new Map<string, { account: CatalogIdentity; at: number }>();

function sameCatalogIdentity(a: CatalogIdentity, b: CatalogIdentity): boolean {
  return a.email.toLowerCase() === b.email.toLowerCase()
    && a.refreshToken === b.refreshToken
    && a.projectId === b.projectId
    && a.managedProjectId === b.managedProjectId;
}
let lastActivatedAntigravityRouterSession: CatalogIdentity | null = null;

async function getAntigravityAccessToken(refreshToken: string, bypassCache = false): Promise<{ accessToken: string; fromCache: boolean }> {
  if (!bypassCache) {
    const cached = OAUTH_ACCESS_TOKEN_CACHE.get(refreshToken);
    if (cached && cached.expiresAt > Date.now()) {
      return { accessToken: cached.accessToken, fromCache: true };
    }
  }
  const tokenBody = new URLSearchParams({
    client_id: ANTIGRAVITY_CLIENT_ID,
    client_secret: ANTIGRAVITY_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  }).toString();

  const tokenRes = await desktopFetchViaMain(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody,
    },
    10_000,
  );
  if (!tokenRes.ok) {
    throw new Error(`OAuth token refresh failed (${tokenRes.status})`);
  }
  const tokenData = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenData.access_token) {
    throw new Error("Missing access_token from Google OAuth");
  }
  if (typeof tokenData.expires_in === "number" && tokenData.expires_in > 180) {
    OAUTH_ACCESS_TOKEN_CACHE.set(refreshToken, {
      accessToken: tokenData.access_token,
      expiresAt: Date.now() + (tokenData.expires_in - 120) * 1000,
    });
  }
  return { accessToken: tokenData.access_token, fromCache: false };
}

export async function fetchAccountModelsAndQuota(
  account: AntigravityAccountInfo,
  thinkingTier: ThinkingTier,
): Promise<{
  isPlus: boolean;
  models: AntigravityModelItem[];
  quotas: AntigravityFamilyQuota[];
  verificationRequired?: boolean;
  verificationUrl?: string;
  verificationReason?: string;
}> {
  let { accessToken, fromCache } = await getAntigravityAccessToken(account.refreshToken);

  const project = account.projectId || account.managedProjectId || "aicode-consumers";
  // These two quota reads use the same refreshed token and do not depend on
  // each other. Keep the optional summary failure isolated from model checks.
  type QuotaSummaryResponse = {
    groups?: Array<{
      displayName?: string;
      buckets?: Array<{ bucketId?: string; window?: string; remainingFraction?: number; resetTime?: string; disabled?: boolean }>;
    }>;
  };
  const fetchSummary = (token: string): Promise<QuotaSummaryResponse | null> => (async () => {
    try {
      const response = await desktopFetchViaMain(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        { method: "POST", headers: { Authorization: `Bearer ${token}`,
          "Content-Type": "application/json", "User-Agent": ANTIGRAVITY_HUB_USER_AGENT },
          body: JSON.stringify({ project }) },
        10_000,
      );
      return response.ok ? await response.json() as QuotaSummaryResponse : null;
    } catch { return null; }
  })();
  let summaryPromise = fetchSummary(accessToken);

  let modelsRes = await desktopFetchViaMain(
    ANTIGRAVITY_MODELS_ENDPOINT,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": ANTIGRAVITY_HUB_USER_AGENT,
      },
      body: JSON.stringify({ project }),
    },
    12_000,
  );
  if (modelsRes.status === 401 && fromCache) {
    OAUTH_ACCESS_TOKEN_CACHE.delete(account.refreshToken);
    ({ accessToken } = await getAntigravityAccessToken(account.refreshToken, true));
    summaryPromise = fetchSummary(accessToken);
    modelsRes = await desktopFetchViaMain(
      ANTIGRAVITY_MODELS_ENDPOINT,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "User-Agent": ANTIGRAVITY_HUB_USER_AGENT,
        },
        body: JSON.stringify({ project }),
      },
      12_000,
    );
  }
  if (!modelsRes.ok) {
    if (modelsRes.status === 403) {
      const errText = await modelsRes.text().catch(() => "");
      const match = errText.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
      return {
        isPlus: false,
        models: [],
        quotas: [],
        verificationRequired: true,
        verificationUrl: match?.[0] || undefined,
        verificationReason: "Google requires account verification before this account can be used with Antigravity.",
      };
    }
    throw new Error(`fetchAvailableModels failed (${modelsRes.status})`);
  }
  const payload = (await modelsRes.json()) as AntigravityCatalog;
  const modelsMap = payload.models ?? {};
  const selectable = selectableAntigravityModelIds(payload);

  const parseQuotaAny = (...rawIds: string[]): { remainingFraction: number; resetTime: string | null } => {
    for (const rawId of rawIds) {
      const entry = modelsMap[rawId];
      if (!entry || entry.disabled) continue;
      const info = entry.quotaInfo;
      if (!info) continue;
      const frac =
        typeof info.remainingFraction === "number" && Number.isFinite(info.remainingFraction)
          ? Math.max(0, Math.min(1, info.remainingFraction))
          : 0;
      return { remainingFraction: frac, resetTime: info.resetTime ?? null };
    }
    return { remainingFraction: 0, resetTime: null };
  };

  const isModelSelectable = (rawId: string) => {
    const entry = modelsMap[rawId];
    return Boolean(
      entry &&
      !entry.disabled &&
      entry.selectable !== false &&
      (!selectable || selectable.has(rawId)),
    );
  };
  const isModelEnabled = (rawId: string) => {
    const entry = modelsMap[rawId];
    return Boolean(entry && !entry.disabled && entry.selectable !== false);
  };

  const hasArgon = [
    "gemini-4-argon-high",
    "gemini-4-argon-medium",
    "gemini-4-argon-low",
    "gemini-4-argon",
  ].some(isModelSelectable);

  const hasClaude55 = Boolean(
    isModelEnabled("claude-sonnet-5-5-high") ||
    isModelEnabled("claude-sonnet-5-5-medium") ||
    isModelEnabled("claude-sonnet-5-5-low"),
  );
  const hasClaude46 = isModelEnabled("claude-sonnet-4-6");
  const hasGptOss = isModelEnabled("gpt-oss-120b-medium");

  const quotaSummary = await summaryPromise;

  const normalizeBucket = (bucket: {
    remainingFraction?: number;
    resetTime?: string;
    disabled?: boolean;
  }) => {
    // Google omits remainingFraction when a bucket is exhausted and only returns resetTime.
    const hasExhaustedResetOnly = Boolean(
      bucket.resetTime && bucket.remainingFraction === undefined,
    );
    const frac =
      typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)
        ? Math.max(0, Math.min(1, bucket.remainingFraction))
        : hasExhaustedResetOnly
          ? 0
          : null;
    return {
      remainingFraction: frac,
      resetTime: bucket.resetTime ?? null,
      disabled: Boolean(bucket.disabled),
    };
  };

  const findBucket = (
    bucketId: string,
    fallbackMatcher?: (groupName: string, id: string, windowName: string) => boolean,
  ) => {
    const summary = quotaSummary as QuotaSummaryResponse | null;
    for (const group of summary?.groups ?? []) {
      for (const bucket of group.buckets ?? []) {
        if (bucket.bucketId === bucketId) {
          return normalizeBucket(bucket);
        }
      }
    }
    if (fallbackMatcher) {
      for (const group of summary?.groups ?? []) {
        const groupName = (group.displayName ?? "").toLowerCase();
        for (const bucket of group.buckets ?? []) {
          const id = (bucket.bucketId ?? "").toLowerCase();
          const windowName = (bucket.window ?? "").toLowerCase();
          if (fallbackMatcher(groupName, id, windowName)) {
            return normalizeBucket(bucket);
          }
        }
      }
    }
    return null;
  };

  const is5hWindow = (id: string, windowName: string) =>
    /(?:^|[-_])5h(?:$|[-_])|5_hour|five_hour/i.test(id) ||
    /(?:^|[-_])5h(?:$|[-_])|5_hour|five_hour/i.test(windowName);
  const isWeeklyWindow = (id: string, windowName: string) =>
    /weekly|7d|seven_day/i.test(id) || /weekly|7d|seven_day/i.test(windowName);
  const isThirdParty = (groupName: string, id: string) =>
    /(?:^|[-_])3p(?:$|[-_])|claude|third[_ -]?party/i.test(id) ||
    /claude|third[_ -]?party|3p/i.test(groupName);
  const isGeminiGroup = (groupName: string, id: string) =>
    !id.includes("argon") && (/gemini/i.test(id) || /gemini/i.test(groupName));

  const geminiWeeklyBucket = findBucket(
    "gemini-weekly",
    (groupName, id, win) => isGeminiGroup(groupName, id) && isWeeklyWindow(id, win),
  );
  const gemini5hBucket = findBucket(
    "gemini-5h",
    (groupName, id, win) => isGeminiGroup(groupName, id) && is5hWindow(id, win),
  );
  const thirdPartyWeeklyBucket = findBucket(
    "3p-weekly",
    (groupName, id, win) => isThirdParty(groupName, id) && isWeeklyWindow(id, win),
  );
  const thirdParty5hBucket = findBucket(
    "3p-5h",
    (groupName, id, win) => isThirdParty(groupName, id) && is5hWindow(id, win),
  );
  const argonWeeklyBucket = findBucket("gemini-argon-wtu-weekly");

  // Detect paid (Plus/Pro/Ultra) plan via live 5-hour quota windows, Claude 5.5,
  // or legacy Gemini 4 Argon (retired from Antigravity around Nov 30, 2026).
  const isPlus = Boolean(gemini5hBucket || thirdParty5hBucket || hasClaude55 || hasArgon);

  const argonQuota = parseQuotaAny(
    "gemini-4-argon-high",
    "gemini-4-argon-medium",
    "gemini-4-argon-low",
    "gemini-4-argon",
  );
  const flashQuota = parseQuotaAny(
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
    "gemini-4-hydrogen-tiered-high",
    "gemini-4-hydrogen-tiered-medium",
    "gemini-4-hydrogen-tiered-low",
    "gemini-4-neon-high",
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "gemini-4-neon-tiered-high",
    "gemini-4-neon-tiered-medium",
    "gemini-4-neon-tiered-low",
    "gemini-4-carbon-high",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-low",
    "gemini-3.8-flash-high",
    "gemini-3.8-flash-medium",
    "gemini-3.8-flash-low",
    "gemini-3.8-flash-tiered",
    "gemini-3-flash",
  );
  const claudeQuota = parseQuotaAny(
    "claude-opus-5-5-high",
    "claude-opus-5-5-medium",
    "claude-opus-5-5-low",
    "claude-sonnet-5-5-high",
    "claude-sonnet-5-5-medium",
    "claude-sonnet-5-5-low",
    "claude-opus-4-6-thinking",
    "claude-sonnet-4-6",
    "gpt-oss-120b-medium",
  );

  const pickDisplayQuotaWindow = (
    weekly: { remainingFraction: number | null; resetTime: string | null; disabled?: boolean } | null | undefined,
    short5h: { remainingFraction: number | null; resetTime: string | null; disabled?: boolean } | null | undefined,
    fallback?: { remainingFraction: number | null; resetTime: string | null } | null,
  ): { remainingFraction: number | null; resetTime: string | null } => {
    const isKnown = (
      window: { remainingFraction: number | null; resetTime: string | null; disabled?: boolean } | null | undefined,
    ): window is { remainingFraction: number; resetTime: string | null } =>
      Boolean(window && !window.disabled && typeof window.remainingFraction === "number" && Number.isFinite(window.remainingFraction));
    const hasWeekly = isKnown(weekly);
    const has5h = isKnown(short5h);
    const hasFallback = isKnown(fallback);
    // Prefer the 7-day weekly window for model rows; only surface the 5h window
    // when 5h is actively exhausted (<= 5%) while weekly still has quota left.
    if (has5h && isLocalRouterQuotaExhausted(short5h.remainingFraction)) {
      if (hasWeekly && isLocalRouterQuotaExhausted(weekly.remainingFraction)) {
        return weekly;
      }
      return short5h;
    }
    if (hasWeekly) return weekly;
    if (hasFallback) return fallback;
    if (has5h) return short5h;
    return { remainingFraction: null, resetTime: null };
  };

  const resolvedModels: AntigravityModelItem[] = discoverNewAntigravityModels(modelsMap, thinkingTier, selectable).map((model) => {
    const chosen = pickDisplayQuotaWindow(geminiWeeklyBucket, gemini5hBucket, model);
    return chosen.remainingFraction === null
      ? model
      : { ...model, remainingFraction: chosen.remainingFraction, resetTime: chosen.resetTime ?? model.resetTime };
  });

  const effectiveArgonFraction = argonWeeklyBucket?.remainingFraction ?? argonQuota.remainingFraction ?? 0;
  const effectiveArgonReset = argonWeeklyBucket?.resetTime ?? argonQuota.resetTime;

  const effectiveFlashWeeklyFraction = geminiWeeklyBucket?.remainingFraction ?? flashQuota.remainingFraction ?? 0;
  const effectiveFlashWeeklyReset = geminiWeeklyBucket?.resetTime ?? flashQuota.resetTime ?? argonQuota.resetTime;

  const effectiveFlash5hFraction = gemini5hBucket?.remainingFraction ?? flashQuota.remainingFraction ?? 0;
  const effectiveFlash5hReset = gemini5hBucket?.resetTime ?? flashQuota.resetTime;
  const effectiveFlashModelQuota = pickDisplayQuotaWindow(
    { remainingFraction: effectiveFlashWeeklyFraction, resetTime: effectiveFlashWeeklyReset },
    gemini5hBucket,
  );

  const effectiveClaudeWeeklyFraction = thirdPartyWeeklyBucket?.remainingFraction ?? claudeQuota.remainingFraction ?? 0;
  const effectiveClaudeWeeklyReset = thirdPartyWeeklyBucket?.resetTime ?? claudeQuota.resetTime;

  const effectiveClaude5hFraction = thirdParty5hBucket?.remainingFraction ?? effectiveClaudeWeeklyFraction;
  const effectiveClaude5hReset = thirdParty5hBucket?.resetTime ?? null;
  const effectiveClaudeModelQuota = pickDisplayQuotaWindow(
    { remainingFraction: effectiveClaudeWeeklyFraction, resetTime: effectiveClaudeWeeklyReset },
    thirdParty5hBucket,
  );

  if (hasArgon) {
    const argonTierIds: Record<ThinkingTier, string> = {
      // The Antigravity auth provider advertises only the `-high` Argon ID.
      // Keep the requested thinking tier as a separate option, but send the
      // provider a model ID it actually serves.
      low: "antigravity-gemini-4-argon-high",
      medium: "antigravity-gemini-4-argon-high",
      high: "antigravity-gemini-4-argon-high",
    };
    resolvedModels.push({
      familyKey: "gemini-4-argon",
      modelID: argonTierIds[thinkingTier],
      rawId: `gemini-4-argon-${thinkingTier}`,
      displayName: "Gemini 4 Argon",
      remainingFraction: effectiveArgonFraction,
      resetTime: effectiveArgonReset,
      isPlusOnly: true,
      supportsThinkingTier: true,
      tierModelIds: argonTierIds,
    });
  }

  // Only include Gemini 3.8 Flash if this account's live catalog exposes actual
  // user-facing tiers (retired from Antigravity around Nov 30 / Dec 1, 2026;
  // ignore the internal legacy `gemini-3.8-flash-tiered` alias in tieredModelIds).
  const flashTierIds: Partial<Record<ThinkingTier, string>> = {};
  for (const level of ["low", "medium", "high"] as const) {
    const rawId = [`gemini-3.8-flash-${level}`, `gemini-3.8-flash-tiered-${level}`].find(isModelSelectable);
    if (rawId) flashTierIds[level] = `antigravity-${rawId}`;
  }
  const resolvedFlashModelId =
    flashTierIds[thinkingTier] ??
    flashTierIds.high ??
    flashTierIds.medium ??
    flashTierIds.low;
  if (resolvedFlashModelId) {
    resolvedModels.push({
      familyKey: "gemini-3.8-flash",
      modelID: resolvedFlashModelId,
      rawId: resolvedFlashModelId.slice("antigravity-".length),
      displayName: "Gemini 3.8 Flash",
      remainingFraction: effectiveFlashModelQuota.remainingFraction,
      resetTime: effectiveFlashModelQuota.resetTime,
      supportsThinkingTier: Object.keys(flashTierIds).length > 1,
      tierModelIds: flashTierIds,
    });
  }

  if (hasClaude55) {
    const claudeSonnetTierIds: Record<ThinkingTier, string> = {
      low: "antigravity-claude-sonnet-5-5-low",
      medium: "antigravity-claude-sonnet-5-5-medium",
      high: "antigravity-claude-sonnet-5-5-high",
    };
    const claudeOpusTierIds: Record<ThinkingTier, string> = {
      low: "antigravity-claude-opus-5-5-low",
      medium: "antigravity-claude-opus-5-5-medium",
      high: "antigravity-claude-opus-5-5-high",
    };
    resolvedModels.push(
      {
        familyKey: "claude-sonnet",
        modelID: claudeSonnetTierIds[thinkingTier],
        rawId: `claude-sonnet-5-5-${thinkingTier}`,
        displayName: "Claude Sonnet 5.5",
        remainingFraction: effectiveClaudeModelQuota.remainingFraction,
        resetTime: effectiveClaudeModelQuota.resetTime,
        supportsThinkingTier: true,
        tierModelIds: claudeSonnetTierIds,
      },
      {
        familyKey: "claude-opus",
        modelID: claudeOpusTierIds[thinkingTier],
        rawId: `claude-opus-5-5-${thinkingTier}`,
        displayName: "Claude Opus 5.5",
        remainingFraction: effectiveClaudeModelQuota.remainingFraction,
        resetTime: effectiveClaudeModelQuota.resetTime,
        supportsThinkingTier: true,
        tierModelIds: claudeOpusTierIds,
      },
    );
  } else if (hasClaude46) {
    resolvedModels.push(
      {
        familyKey: "claude-sonnet",
        modelID: "antigravity-claude-sonnet-4-6",
        rawId: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        remainingFraction: effectiveClaudeModelQuota.remainingFraction,
        resetTime: effectiveClaudeModelQuota.resetTime,
        supportsThinkingTier: false,
        tierModelIds: {
          low: "antigravity-claude-sonnet-4-6",
          medium: "antigravity-claude-sonnet-4-6",
          high: "antigravity-claude-sonnet-4-6",
        },
      },
      {
        familyKey: "claude-opus",
        modelID: "antigravity-claude-opus-4-6-thinking",
        rawId: "claude-opus-4-6-thinking",
        displayName: "Claude Opus 4.6",
        remainingFraction: effectiveClaudeModelQuota.remainingFraction,
        resetTime: effectiveClaudeModelQuota.resetTime,
        supportsThinkingTier: false,
        tierModelIds: {
          low: "antigravity-claude-opus-4-6-thinking",
          medium: "antigravity-claude-opus-4-6-thinking",
          high: "antigravity-claude-opus-4-6-thinking",
        },
      },
    );
  }

  if (hasGptOss) {
    resolvedModels.push({
      familyKey: "gpt-oss-120b",
      modelID: "antigravity-gpt-oss-120b-medium",
      rawId: "gpt-oss-120b-medium",
      displayName: "GPT-OSS 120B",
      remainingFraction: effectiveClaudeModelQuota.remainingFraction,
      resetTime: effectiveClaudeModelQuota.resetTime,
      supportsThinkingTier: false,
    });
  }

  const hasThirdParty = Boolean(
    thirdPartyWeeklyBucket || thirdParty5hBucket || hasClaude55 || hasClaude46 || hasGptOss,
  );
  const quotas: AntigravityFamilyQuota[] = [];
  if (hasArgon) {
    quotas.push({
      family: "gemini-argon",
      label: "Gemini 4 Argon",
      remainingFraction: effectiveArgonFraction,
      resetTime: effectiveArgonReset,
      period: "weekly",
    });
  }
  if ((isPlus || gemini5hBucket) && !gemini5hBucket?.disabled) {
    quotas.push({
      family: "gemini-flash-5h",
      label: "Gemini (5h)",
      remainingFraction: effectiveFlash5hFraction,
      resetTime: effectiveFlash5hReset,
      period: "5h",
    });
  }
  quotas.push({
    family: "gemini-flash-weekly",
    label: "Gemini (Weekly)",
    remainingFraction: effectiveFlashWeeklyFraction,
    resetTime: effectiveFlashWeeklyReset,
    period: "weekly",
  });
  if (hasThirdParty) {
    if ((isPlus || thirdParty5hBucket) && !thirdParty5hBucket?.disabled) {
      quotas.push({
        family: "claude-5h",
        label: "Claude & GPT-OSS (5h)",
        remainingFraction: effectiveClaude5hFraction,
        resetTime: effectiveClaude5hReset,
        period: "5h",
      });
    }
    quotas.push({
      family: "claude-weekly",
      label: "Claude & GPT-OSS (Weekly)",
      remainingFraction: effectiveClaudeWeeklyFraction,
      resetTime: effectiveClaudeWeeklyReset,
      period: "weekly",
    });
  }

  lastQuotaFetchedByEmail.set(account.email.toLowerCase(), { account, at: Date.now() });
  return { isPlus, models: resolvedModels, quotas, verificationRequired: false };
}

type AntigravityAccountsState = {
  accounts: AntigravityAccountInfo[];
  selectedModel: { providerID: string; modelID: string } | null;
  thinkingTier: ThinkingTier;
  loading: boolean;
  lastLoadedAt: number | null;
  setSelectedModel: (model: { providerID: string; modelID: string } | null) => void;
  setThinkingTier: (tier: ThinkingTier) => Promise<void>;
  loadAccounts: (client?: Client | null) => Promise<AntigravityAccountInfo[]>;
  refreshQuotas: (email?: string) => Promise<void>;
  selectAccount: (email: string, client?: Client | null, modelID?: string) => Promise<void>;
  deleteAccount: (email: string, client?: Client | null) => Promise<void>;
  modalOpen: boolean;
  authUrl: string | null;
  isConnecting: boolean;
  error: string | null;
  setModalOpen: (open: boolean) => void;
  setAuthUrl: (url: string | null) => void;
  setIsConnecting: (connecting: boolean) => void;
  setError: (error: string | null) => void;
};

let latestClient: Client | null = null;
let pendingAccountsLoad: Promise<AntigravityAccountInfo[]> | null = null;

export const useAntigravityAccountsStore = create<AntigravityAccountsState>((set, get) => ({
  accounts: [],
  selectedModel: null,
  thinkingTier: "high",
  loading: false,
  lastLoadedAt: null,
  modalOpen: false,
  authUrl: null,
  isConnecting: false,
  error: null,

  setModalOpen: (open) => set({ modalOpen: open }),
  setAuthUrl: (url) => set({ authUrl: url }),
  setIsConnecting: (connecting) => set({ isConnecting: connecting }),
  setError: (error) => set({ error }),

  setSelectedModel: (model) => set({ selectedModel: model }),

  setThinkingTier: async (tier) => {
    set((state) => ({
      thinkingTier: tier,
      accounts: state.accounts.map((acc) => ({
        ...acc,
        models: acc.models.map((m) => ({
          ...m,
          modelID: resolveAntigravityModelForTier(m, tier),
        })),
      })),
    }));
    await writeNanamiMeta((prev) => ({
      ...prev,
      thinkingTier: tier,
    }));
  },

  loadAccounts: (client) => {
    if (client) latestClient = client;
    if (pendingAccountsLoad) return pendingAccountsLoad;
    const operation = (async () => {
    set({ loading: true, lastLoadedAt: null });

    try {
      let { meta } = await readNanamiMetaAndConfigDir(true);

      const savedTier: ThinkingTier =
        meta.thinkingTier === "low" || meta.thinkingTier === "medium" || meta.thinkingTier === "high"
          ? meta.thinkingTier
          : get().thinkingTier;

      const deletedMap = meta.deletedAtByEmail ?? {};
      const rawList = (meta.accounts ?? []).filter((acc) => {
        if (!acc?.refreshToken || !acc?.email) return false;
        const emailKey = acc.email.toLowerCase();
        const deletedAt = deletedMap[emailKey];
        const latestTs = Math.max(acc.addedAt ?? 0, acc.lastUsed ?? 0);
        if (deletedAt && latestTs <= deletedAt) {
          return false;
        }
        return true;
      });

      const prevByEmail = new Map(
        get().accounts.map((a) => [a.email.toLowerCase(), a]),
      );

      const preferredEmail =
        meta.activeEmail?.toLowerCase() ||
        rawList[meta.activeIndex ?? 0]?.email?.toLowerCase() ||
        rawList.find((a) => a.enabled !== false)?.email?.toLowerCase() ||
        rawList[0]?.email?.toLowerCase();

      const nextAccounts: AntigravityAccountInfo[] = rawList.map((raw) => {
        const email = raw.email!;
        const lower = email.toLowerCase();
        const identity = {
          email, refreshToken: raw.refreshToken!, projectId: raw.projectId ?? "", managedProjectId: raw.managedProjectId ?? "",
        };
        const previous = prevByEmail.get(lower);
        const existing = previous && sameCatalogIdentity(previous, identity) ? previous : undefined;
        return {
          ...identity,
          addedAt: raw.addedAt ?? Date.now(),
          lastUsed: raw.lastUsed ?? 0,
          isActive: lower === preferredEmail,
          isPlus: existing?.isPlus ?? false,
          models: existing
            ? existing.models.map((m) => ({
                ...m,
                modelID: resolveAntigravityModelForTier(m, savedTier),
              }))
            : DEFAULT_ANTIGRAVITY_IDE_MODELS.map((m) => ({
                ...m,
                modelID: resolveAntigravityModelForTier(m, savedTier),
              })),
          quotas: existing?.quotas ?? [],
          quotaLoading: existing ? existing.quotaLoading : true,
          quotaError: null,
          verificationRequired: Boolean(raw.verificationRequired ?? existing?.verificationRequired),
          verificationUrl: raw.verificationUrl || existing?.verificationUrl,
          verificationReason: raw.verificationReason || existing?.verificationReason,
        };
      });

      if (nextAccounts.length > 0 && !nextAccounts.some((a) => a.isActive)) {
        nextAccounts[0].isActive = true;
      }

      const activeAfterLoad = nextAccounts.find((a) => a.isActive);
      if (
        lastActivatedAntigravityRouterSession &&
        (!activeAfterLoad || !sameCatalogIdentity(activeAfterLoad, lastActivatedAntigravityRouterSession))
      ) {
        lastActivatedAntigravityRouterSession = null;
      }

      set({
        accounts: nextAccounts,
        thinkingTier: savedTier,
        loading: false,
        lastLoadedAt: Date.now(),
      });

      void get().refreshQuotas();
      return nextAccounts;
    } catch (err) {
      console.warn("Could not load Antigravity accounts:", err);
      set({ loading: false });
      return get().accounts;
    }
    })();
    pendingAccountsLoad = operation;
    void operation.finally(() => { if (pendingAccountsLoad === operation) pendingAccountsLoad = null; });
    return operation;
  },

  refreshQuotas: async (email) => {
    const target = email?.toLowerCase();
    const current = get().accounts.filter((account) => !target || account.email.toLowerCase() === target);
    const tier = get().thinkingTier;
    if (current.length === 0) return;

    set({
      accounts: get().accounts.map((account) => !target || account.email.toLowerCase() === target
        ? { ...account, quotaLoading: true, quotaError: null } : account),
    });

    await Promise.all(
      current.map(async (account) => {
        try {
          const result = await fetchAccountModelsAndQuota(account, tier);
          set((state) => ({
            accounts: state.accounts.map((item) =>
              sameCatalogIdentity(item, account)
                ? {
                    ...item,
                    isPlus: result.isPlus,
                    models: result.models.map((m) => ({
                      ...m,
                      modelID: resolveAntigravityModelForTier(m, state.thinkingTier),
                    })),
                    quotas: result.quotas,
                    verificationRequired: Boolean(result.verificationRequired),
                    verificationUrl: result.verificationUrl,
                    verificationReason: result.verificationReason,
                    quotaLoading: false,
                    quotaError: null,
                  }
                : item,
            ),
          }));
        } catch (err) {
          set((state) => ({
            accounts: state.accounts.map((item) =>
              sameCatalogIdentity(item, account)
                ? {
                    ...item,
                    quotaLoading: false,
                    quotaError: err instanceof Error ? err.message : String(err),
                  }
                : item,
            ),
          }));
        }
      }),
    );
  },

  selectAccount: (email, client, modelID) => modelAdmissionFence.routed(async () => {
    if (client) latestClient = client;
    const activeClient = client ?? latestClient;
    if (!activeClient) throw new Error("The Antigravity engine is not connected. Try again when it is ready.");
    const lower = email.toLowerCase();
    const currentAccounts = get().accounts;
    const target = currentAccounts.find((a) => a.email.toLowerCase() === lower);
    if (!target || target.verificationRequired) throw new Error("This Antigravity account is unavailable or needs verification.");
    const selectedModelID = modelID ?? get().selectedModel?.modelID ?? target.models[0]?.modelID;
    if (!selectedModelID || !findAntigravityModelItem(target.models, selectedModelID)) {
      throw new Error("This model is no longer available for the selected Antigravity account.");
    }

    // Reconfiguring the shared provider while a task is running can interrupt it.
    const activity = await activeClient.session.status();
    if (activity.error || !activity.data || typeof activity.data !== "object" || Array.isArray(activity.data)) {
      throw new Error("Could not verify whether the Antigravity engine is idle. Try again.");
    }
    if (Object.values(activity.data).some((status) => !status || typeof status !== "object" || status.type !== "idle")) {
      throw new Error("Wait for running tasks to finish before changing Antigravity accounts.");
    }

    // A picker account must not silently fall back to another plugin account.
    // The existing pin records the prior flags and recovers a uniquely matched
    // saved credential if the plugin omitted the selected account.
    const previousAccount = currentAccounts.find((account) => account.isActive);
    const previousModel = get().selectedModel?.modelID;
    const previousPin = await readRouterPin();
    let prepared = false;
    try {
      await syncAntigravityDiskState(target.email, selectedModelID, { exactAccount: true, strict: true, expectedRefreshToken: target.refreshToken });
      prepared = true;
      const auth = await activeClient.auth.set({
        providerID: "google",
        auth: {
          type: "oauth",
          refresh: `${target.refreshToken}|${target.projectId || ""}|${target.managedProjectId || ""}`,
          ...cachedAntigravityAuthFields(target.refreshToken),
        },
      });
      if (auth.error || auth.data !== true) throw new Error("Could not activate the selected Antigravity account.");
      const disposed = await activeClient.instance.dispose();
      if (disposed.error || disposed.data !== true) throw new Error("Could not refresh the Antigravity provider.");
      const activeIndex = currentAccounts.findIndex((a) => a.email.toLowerCase() === lower);
      await writeNanamiMeta((prev) => ({ ...prev, activeEmail: target.email, activeIndex }), true);
    } catch (error) {
      lastActivatedAntigravityRouterSession = null;
      // The pin is written first, so a later disk failure may leave a partial switch.
      let pinUnreadable = false;
      const pinAfterFailure = await readRouterPin().catch(() => { pinUnreadable = true; return null; });
      const changed = prepared || pinUnreadable || JSON.stringify(previousPin) !== JSON.stringify(pinAfterFailure);
      if (changed && previousAccount) {
        try {
          await syncAntigravityDiskState(previousAccount.email, previousModel, { exactAccount: true, strict: true, expectedRefreshToken: previousAccount.refreshToken });
          const restored = await activeClient.auth.set({ providerID: "google", auth: { type: "oauth",
            refresh: `${previousAccount.refreshToken}|${previousAccount.projectId || ""}|${previousAccount.managedProjectId || ""}`, access: "", expires: 0 } });
          if (restored.error || restored.data !== true) throw new Error("Previous provider credentials could not be restored.");
          const refreshed = await activeClient.instance.dispose();
          if (refreshed.error || refreshed.data !== true) throw new Error("Previous provider could not be refreshed.");
        } catch {
          throw new Error("Account selection failed and the previous account could not be restored. Reconnect it before sending.");
        }
      } else if (changed) {
        throw new Error("Account selection failed and there was no previous account to restore. Reconnect an account before sending.");
      }
      throw error;
    }
    lastActivatedAntigravityRouterSession = target;
    set({
      selectedModel: { providerID: "google", modelID: selectedModelID },
      accounts: get().accounts.map((account) => ({ ...account, isActive: account.email.toLowerCase() === lower })),
    });

    const tier = get().thinkingTier;
    void fetchAccountModelsAndQuota(target, tier)
      .then((result) => {
        set((state) => ({
          accounts: state.accounts.map((item) =>
            sameCatalogIdentity(item, target)
              ? {
                  ...item,
                  isPlus: result.isPlus,
                  models: result.models.map((m) => ({
                    ...m,
                    modelID: resolveAntigravityModelForTier(m, state.thinkingTier),
                  })),
                  quotas: result.quotas,
                  verificationRequired: Boolean(result.verificationRequired),
                  verificationUrl: result.verificationUrl,
                  verificationReason: result.verificationReason,
                  quotaLoading: false,
                  quotaError: null,
                }
              : item,
          ),
        }));
      })
      .catch((err) => {
        set((state) => ({
          accounts: state.accounts.map((item) =>
            sameCatalogIdentity(item, target)
              ? {
                  ...item,
                  quotaLoading: false,
                  quotaError: err instanceof Error ? err.message : String(err),
                }
              : item,
          ),
        }));
      });
  }),

  deleteAccount: (email, client) => modelAdmissionFence.regular(async () => {
    if (client) latestClient = client;
    const activeClient = client ?? latestClient;
    const lower = email.toLowerCase();
    const remaining = get().accounts.filter((a) => a.email.toLowerCase() !== lower);
    if (remaining.length > 0 && !remaining.some((a) => a.isActive)) {
      remaining[0] = { ...remaining[0], isActive: true };
    }
    const nextActive = remaining.find((a) => a.isActive);

    lastActivatedAntigravityRouterSession = null;
    set({ accounts: remaining });

    await writeNanamiMeta((prev) => ({
      ...prev,
      activeEmail: nextActive?.email ?? "",
      activeIndex: 0,
      deletedAtByEmail: {
        ...(prev.deletedAtByEmail ?? {}),
        [lower]: Date.now(),
      },
      accounts: (prev.accounts ?? []).filter(
        (a) => String(a.email ?? "").toLowerCase() !== lower,
      ),
    }));

    try {
      if (nextActive) {
        await activeClient?.auth.set({
          providerID: "google",
          auth: {
            type: "oauth",
            refresh: `${nextActive.refreshToken}|${nextActive.projectId || ""}|${nextActive.managedProjectId || ""}`,
            access: "",
            expires: 0,
          },
        });
      } else {
        await activeClient?.auth.remove({ providerID: "google" });
      }
    } catch {}

    try {
      await activeClient?.instance.dispose();
    } catch {}
  }),
}));

/** Called only after the router has confirmed that the local engine is idle. */
export async function activateAntigravityRouterAccount(email: string, modelID: string, client: Client): Promise<void> {
  const state = useAntigravityAccountsStore.getState();
  const lower = email.toLowerCase();
  const target = state.accounts.find((account) => account.email.toLowerCase() === lower);
  if (!target || target.verificationRequired || !findAntigravityModelItem(target.models, modelID)) {
    throw new Error("The selected Antigravity account or model is no longer available.");
  }
  const alreadyActivated = Boolean(
    target.isActive &&
    lastActivatedAntigravityRouterSession &&
    sameCatalogIdentity(target, lastActivatedAntigravityRouterSession),
  );
  const cachedModel = findAntigravityModelItem(target.models, modelID);
  const lastFetch = lastQuotaFetchedByEmail.get(lower);
  const lastFetchedAt = lastFetch && sameCatalogIdentity(target, lastFetch.account) ? lastFetch.at : 0;
  const quotaAgeMs = Date.now() - lastFetchedAt;

  // Fast path: when Local Router stays on the same already-active account and
  // its quota was recently verified, skip blocking OAuth/quota fetches and
  // avoid tearing down the OpenCode engine via instance.dispose().
  if (
    alreadyActivated &&
    cachedModel &&
    cachedModel.remainingFraction !== null &&
    !isLocalRouterQuotaExhausted(cachedModel.remainingFraction) &&
    quotaAgeMs < ROUTER_QUOTA_FRESH_TTL_MS
  ) {
    useAntigravityAccountsStore.setState({ selectedModel: { providerID: "google", modelID } });
    if (quotaAgeMs >= ROUTER_QUOTA_BG_REFRESH_MS) {
      void fetchAccountModelsAndQuota(target, state.thinkingTier)
        .then((fresh) => {
          const freshModels = fresh.models.map((model) => ({
            ...model,
            modelID: resolveAntigravityModelForTier(model, useAntigravityAccountsStore.getState().thinkingTier),
          }));
          useAntigravityAccountsStore.setState((current) => ({
            accounts: current.accounts.map((account) =>
              sameCatalogIdentity(account, target)
                ? {
                    ...account,
                    isPlus: fresh.isPlus,
                    models: freshModels,
                    quotas: fresh.quotas,
                    quotaLoading: false,
                    quotaError: null,
                    verificationRequired: Boolean(fresh.verificationRequired),
                    verificationUrl: fresh.verificationUrl,
                    verificationReason: fresh.verificationReason,
                  }
                : account,
            ),
          }));
        })
        .catch(() => undefined);
    }
    return;
  }

  const fresh = await fetchAccountModelsAndQuota(target, state.thinkingTier);
  if (!useAntigravityAccountsStore.getState().accounts.some((account) => sameCatalogIdentity(account, target))) {
    throw new Error("The selected Antigravity account changed while its model list was loading.");
  }
  const freshModels = fresh.models.map((model) => ({ ...model, modelID: resolveAntigravityModelForTier(model, state.thinkingTier) }));
  const freshModel = findAntigravityModelItem(freshModels, modelID);
  useAntigravityAccountsStore.setState((current) => ({ accounts: current.accounts.map((account) =>
    sameCatalogIdentity(account, target) ? { ...account, isPlus: fresh.isPlus, models: freshModels,
      quotas: fresh.quotas, quotaLoading: false, quotaError: null, verificationRequired: Boolean(fresh.verificationRequired),
      verificationUrl: fresh.verificationUrl, verificationReason: fresh.verificationReason } : account) }));
  if (fresh.verificationRequired || !freshModel) {
    throw new Error("The selected Antigravity account or model is unavailable.");
  }
  if (isLocalRouterQuotaExhausted(freshModel.remainingFraction)) {
    throw new LocalRouterQuotaExhaustedError();
  }
  if (alreadyActivated) {
    useAntigravityAccountsStore.setState({ selectedModel: { providerID: "google", modelID } });
    return;
  }
  const previousAccount = useAntigravityAccountsStore.getState().accounts.find((account) => account.isActive);
  const previousModel = useAntigravityAccountsStore.getState().selectedModel?.modelID;
  const { meta } = await readNanamiMetaAndConfigDir(true);
  const index = (meta.accounts ?? []).findIndex((account) => account.email?.toLowerCase() === lower);
  if (index < 0) throw new Error("The selected Antigravity account is missing from local storage.");
  const previousActiveEmail = meta.activeEmail;
  const previousActiveIndex = meta.activeIndex;
  let diskSynced = false;
  try {
    await writeNanamiMeta((previous) => ({ ...previous, activeEmail: target.email, activeIndex: index }), true);
    await syncAntigravityDiskState(target.email, modelID, { exactAccount: true, strict: true, expectedRefreshToken: target.refreshToken });
    diskSynced = true;
    const auth = await client.auth.set({
      providerID: "google",
      auth: {
        type: "oauth",
        refresh: `${target.refreshToken}|${target.projectId || ""}|${target.managedProjectId || ""}`,
        ...cachedAntigravityAuthFields(target.refreshToken),
      },
    });
    if (auth.error || auth.data !== true) throw new Error("Could not activate the Antigravity account.");
    const disposed = await client.instance.dispose();
    if (disposed.error || disposed.data !== true) throw new Error("Could not refresh the Antigravity provider.");
  } catch (error) {
    lastActivatedAntigravityRouterSession = null;
    if (diskSynced && previousAccount && previousAccount.email.toLowerCase() !== lower) {
      await syncAntigravityDiskState(previousAccount.email, previousModel, {
        exactAccount: true,
        strict: true,
        expectedRefreshToken: previousAccount.refreshToken,
      }).catch(() => undefined);
      await writeNanamiMeta((previous) => ({
        ...previous,
        activeEmail: previousActiveEmail ?? previousAccount.email,
        activeIndex: previousActiveIndex ?? 0,
      })).catch(() => undefined);
      await client.auth.set({
        providerID: "google",
        auth: {
          type: "oauth",
          refresh: `${previousAccount.refreshToken}|${previousAccount.projectId || ""}|${previousAccount.managedProjectId || ""}`,
          access: "",
          expires: 0,
        },
      }).catch(() => undefined);
      await client.instance.dispose().catch(() => undefined);
    }
    throw error;
  }
  lastActivatedAntigravityRouterSession = target;
  useAntigravityAccountsStore.setState({
    selectedModel: { providerID: "google", modelID },
    accounts: useAntigravityAccountsStore.getState().accounts.map((account) => ({ ...account, isActive: account.email.toLowerCase() === lower })),
  });
}
