import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let accountsFile = "";
let configFile = "";
let pinFile: string | null = null;
let writes = 0;
let metadataConfig = "{}";
let quotaFetch: (url: string) => Promise<Response> = async () => { throw new Error("Unexpected network request"); };

mock.module("../src/app/lib/desktop", () => ({
  getCachedDesktopHomeDir: async () => "C:/private-home",
  readOpencodeConfig: async () => ({ path: "C:/private-home/.config/nanamiwork/opencode.jsonc", content: metadataConfig }),
  writeOpencodeConfig: async (_scope: string, _dir: string, content: string) => { metadataConfig = content; return { ok: true }; },
  readNanamiConfigFile: async (name: string) => name === "nanami-local-router-antigravity.json"
    ? { exists: pinFile !== null, content: pinFile }
    : { exists: true, content: name === "antigravity-accounts.json" ? accountsFile : configFile },
  writeNanamiConfigFile: async (name: string, content: string) => {
    writes += 1;
    if (name === "antigravity-accounts.json") accountsFile = content;
    else if (name === "nanami-local-router-antigravity.json") pinFile = content;
    else configFile = content;
    return { ok: true };
  },
  desktopFetchViaMain: async (url: string) => quotaFetch(url),
}));

const { syncAntigravityDiskState, restoreAntigravityRouterPin, syncDiskAccountsViaTerminal, fetchAccountModelsAndQuota, useAntigravityAccountsStore } = await import("../src/react-app/domains/models/antigravity-accounts-store");
const { isAntigravityOrchestratorSupported } = await import("../src/react-app/domains/models/orchestrator-store");

beforeEach(() => {
  accountsFile = JSON.stringify({ version: 4, activeIndex: 0, accounts: [
    { email: "first@example.invalid", refreshToken: "first-token", enabled: true, marker: "keep" },
    { email: "second@example.invalid", refreshToken: "second-token", enabled: true },
    { email: "third@example.invalid", refreshToken: "third-token", enabled: false, verificationRequired: true },
  ] });
  configFile = JSON.stringify({ unrelated: "keep" });
  pinFile = null;
  writes = 0;
  metadataConfig = "{}";
  quotaFetch = async () => { throw new Error("Unexpected network request"); };
});

test("model and quota summary requests overlap after token refresh", async () => {
  let releaseModel!: () => void;
  let modelStarted!: () => void;
  let summaryStarted!: () => void;
  const modelGate = new Promise<void>((resolve) => { releaseModel = resolve; });
  const modelSeen = new Promise<void>((resolve) => { modelStarted = resolve; });
  const summarySeen = new Promise<void>((resolve) => { summaryStarted = resolve; });
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) { modelStarted(); await modelGate; return Response.json({ models: {} }); }
    if (url.includes("retrieveUserQuotaSummary")) { summaryStarted(); return Response.json({ groups: [] }); }
    throw new Error("Unexpected request");
  };
  const pending = fetchAccountModelsAndQuota({ email: "test@example.invalid", refreshToken: "test", projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0, isActive: false, isPlus: false, models: [], quotas: [], quotaLoading: false, quotaError: null }, "medium");
  try {
    await modelSeen;
    expect(await Promise.race([summarySeen.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))])).toBe(true);
    releaseModel();
    expect((await pending).verificationRequired).toBe(false);
  } finally { releaseModel(); await pending.catch(() => undefined); }
});

test("an unavailable optional quota summary does not reject the model response", async () => {
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) return Response.json({ models: {} });
    if (url.includes("retrieveUserQuotaSummary")) throw new Error("summary unavailable");
    throw new Error("Unexpected request");
  };
  const result = await fetchAccountModelsAndQuota({ email: "test@example.invalid", refreshToken: "test", projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0, isActive: false, isPlus: false, models: [], quotas: [], quotaLoading: false, quotaError: null }, "medium");
  expect(result.verificationRequired).toBe(false);
});

test("refresh exposes Carbon only from the selected account's live model catalog", async () => {
  const makeAccount = (email: string, refreshToken: string) => ({
    email, refreshToken, projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0,
    isActive: false, isPlus: false, models: [], quotas: [], quotaLoading: false, quotaError: null,
  });
  const account = makeAccount("pro@example.invalid", "eligible");
  const other = makeAccount("other@example.invalid", "other");
  let catalogRequests = 0;
  useAntigravityAccountsStore.setState({ accounts: [account, other], thinkingTier: "high" });
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) {
      catalogRequests++;
      return Response.json({
        models: {
          "gemini-4-carbon-high": { selectable: false },
          "gemini-4-carbon-tiered-high": { quotaInfo: { remainingFraction: 0.62 } },
        },
        agentModelSorts: [{ groups: [{ modelIds: ["gemini-4-carbon-tiered-high"] }] }],
      });
    }
    if (url.includes("retrieveUserQuotaSummary")) return Response.json({ groups: [] });
    throw new Error("Unexpected request");
  };
  await useAntigravityAccountsStore.getState().refreshQuotas(account.email);
  const [updated, untouched] = useAntigravityAccountsStore.getState().accounts;
  expect(updated.models.find((model) => model.familyKey === "gemini-4-carbon")?.modelID).toBe("antigravity-gemini-4-carbon-tiered-high");
  expect(untouched).toBe(other);
  expect(catalogRequests).toBe(1);
});

test("an old catalog result cannot grant Carbon after the account is reconnected", async () => {
  const initial = {
    email: "reconnected@example.invalid", refreshToken: "previous", projectId: "a", managedProjectId: "",
    addedAt: 0, lastUsed: 0, isActive: true, isPlus: false, models: [], quotas: [], quotaLoading: false, quotaError: null,
  };
  const reconnected = { ...initial, refreshToken: "new", projectId: "b" };
  let release: (() => void) | undefined;
  const waitForRelease = new Promise<void>((resolve) => { release = resolve; });
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) {
      await waitForRelease;
      return Response.json({ models: { "gemini-4-carbon-high": {} } });
    }
    if (url.includes("retrieveUserQuotaSummary")) return Response.json({ groups: [] });
    throw new Error("Unexpected request");
  };
  useAntigravityAccountsStore.setState({ accounts: [initial] });
  const pending = useAntigravityAccountsStore.getState().refreshQuotas();
  useAntigravityAccountsStore.setState({ accounts: [reconnected] });
  release?.();
  await pending;
  expect(useAntigravityAccountsStore.getState().accounts[0]).toBe(reconnected);
});

test("direct model selection recovers and pins the chosen account before confirming it", async () => {
  accountsFile = JSON.stringify({ version: 4, activeIndex: 0, accounts: [{ refreshToken: "first-token", enabled: true }] });
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [
    { email: "first@example.invalid", refreshToken: "first-token", enabled: true },
    { email: "second@example.invalid", refreshToken: "second-token", enabled: true },
  ] } });
  const model = { familyKey: "gemini", modelID: "model-a", rawId: "model-a", displayName: "Model A", remainingFraction: 0.8, resetTime: null, supportsThinkingTier: false };
  const makeAccount = (email: string, refreshToken: string, isActive: boolean) => ({ email, refreshToken, isActive, projectId: "", managedProjectId: "", addedAt: 1, lastUsed: 0, isPlus: false, models: [model], quotas: [], quotaLoading: false, quotaError: null });
  useAntigravityAccountsStore.setState({ accounts: [makeAccount("first@example.invalid", "first-token", true), makeAccount("second@example.invalid", "second-token", false)], selectedModel: null });
  let authMatches = false;
  const client = { session: { status: async () => ({ data: {} }) }, auth: { set: async ({ auth }: { auth: { refresh: string } }) => { authMatches = auth.refresh.startsWith("second-token|"); return { data: true }; } }, instance: { dispose: async () => ({ data: true }) } };
  await useAntigravityAccountsStore.getState().selectAccount("second@example.invalid", client as never, "model-a");
  const saved = JSON.parse(accountsFile);
  expect(authMatches).toBe(true);
  expect(saved.accounts.map((a: { enabled: boolean }) => a.enabled)).toEqual([false, true]);
  expect(saved.accounts[saved.activeIndex].email).toBe("second@example.invalid");
  expect(useAntigravityAccountsStore.getState().accounts.find((a) => a.isActive)?.email).toBe("second@example.invalid");
});

test("direct model selection fails without changing the displayed account when credentials cannot be matched", async () => {
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [] } });
  const model = { familyKey: "gemini", modelID: "model-a", rawId: "model-a", displayName: "Model A", remainingFraction: 0.8, resetTime: null, supportsThinkingTier: false };
  const makeAccount = (email: string, refreshToken: string, isActive: boolean) => ({ email, refreshToken, isActive, projectId: "", managedProjectId: "", addedAt: 1, lastUsed: 0, isPlus: false, models: [model], quotas: [], quotaLoading: false, quotaError: null });
  useAntigravityAccountsStore.setState({ accounts: [makeAccount("first@example.invalid", "first-token", true), makeAccount("missing@example.invalid", "missing-token", false)], selectedModel: null });
  const client = { session: { status: async () => ({ data: {} }) }, auth: { set: async () => { throw new Error("should not change engine auth"); } }, instance: { dispose: async () => ({ data: true }) } };
  await expect(useAntigravityAccountsStore.getState().selectAccount("missing@example.invalid", client as never, "model-a")).rejects.toThrow("Could not prepare");
  expect(useAntigravityAccountsStore.getState().accounts.find((a) => a.isActive)?.email).toBe("first@example.invalid");
  expect(writes).toBe(0);
});

test("failed direct selection restores the previous account and engine credentials", async () => {
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [
    { email: "first@example.invalid", refreshToken: "first-token", enabled: true },
    { email: "second@example.invalid", refreshToken: "second-token", enabled: true },
  ] } });
  const model = { familyKey: "gemini", modelID: "model-a", rawId: "model-a", displayName: "Model A", remainingFraction: 0.8, resetTime: null, supportsThinkingTier: false };
  const makeAccount = (email: string, refreshToken: string, isActive: boolean) => ({ email, refreshToken, isActive, projectId: "", managedProjectId: "", addedAt: 1, lastUsed: 0, isPlus: false, models: [model], quotas: [], quotaLoading: false, quotaError: null });
  useAntigravityAccountsStore.setState({ accounts: [makeAccount("first@example.invalid", "first-token", true), makeAccount("second@example.invalid", "second-token", false)], selectedModel: { providerID: "google", modelID: "model-a" } });
  const attempted: string[] = [];
  const client = { session: { status: async () => ({ data: {} }) }, auth: { set: async ({ auth }: { auth: { refresh: string } }) => { attempted.push(auth.refresh.split("|")[0]); return { data: attempted.length > 1 }; } }, instance: { dispose: async () => ({ data: true }) } };
  await expect(useAntigravityAccountsStore.getState().selectAccount("second@example.invalid", client as never, "model-a")).rejects.toThrow("Could not activate");
  const saved = JSON.parse(accountsFile);
  expect(attempted).toEqual(["second-token", "first-token"]);
  expect(saved.accounts[saved.activeIndex].email).toBe("first@example.invalid");
  expect(saved.accounts.map((a: { enabled: boolean }) => a.enabled)).toEqual([true, false, false]);
  expect(useAntigravityAccountsStore.getState().accounts.find((a) => a.isActive)?.email).toBe("first@example.invalid");
});

test("direct account switching does not interrupt an active task", async () => {
  const model = { familyKey: "gemini", modelID: "model-a", rawId: "model-a", displayName: "Model A", remainingFraction: 0.8, resetTime: null, supportsThinkingTier: false };
  const account = { email: "second@example.invalid", refreshToken: "second-token", isActive: false, projectId: "", managedProjectId: "", addedAt: 1, lastUsed: 0, isPlus: false, models: [model], quotas: [], quotaLoading: false, quotaError: null };
  useAntigravityAccountsStore.setState({ accounts: [account], selectedModel: null });
  const client = { session: { status: async () => ({ data: { session: { type: "busy" } } }) } };
  await expect(useAntigravityAccountsStore.getState().selectAccount(account.email, client as never, "model-a")).rejects.toThrow("Wait for running tasks");
  expect(writes).toBe(0);
});

test("recovers an unlabeled plugin account and adds the selected saved account", async () => {
  accountsFile = JSON.stringify({ version: 4, activeIndex: 0, accounts: [
    { refreshToken: "first-token", enabled: true, marker: "preserve" },
  ] });
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [
    { email: "first@example.invalid", refreshToken: "first-token", enabled: true },
    { email: "second@example.invalid", refreshToken: "second-token", enabled: true },
  ] } });
  await syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "second-token" });
  const saved = JSON.parse(accountsFile);
  expect(saved.accounts.map((account: { email: string }) => account.email)).toEqual(["first@example.invalid", "second@example.invalid"]);
  expect(saved.accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([false, true]);
  expect(saved.accounts[0].marker).toBe("preserve");
  await restoreAntigravityRouterPin();
  expect(JSON.parse(accountsFile).accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([true, true]);
});

test("ambiguous unlabeled accounts fail before modifying files", async () => {
  accountsFile = JSON.stringify({ accounts: [{ refreshToken: "shared-token", enabled: true }] });
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [
    { email: "first@example.invalid", refreshToken: "shared-token" },
    { email: "second@example.invalid", refreshToken: "shared-token" },
  ] } });
  await expect(syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "shared-token" })).rejects.toThrow("Could not prepare");
  expect(writes).toBe(0);
});

test("restoring a pin recovers an identity stripped by the plugin", async () => {
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [
    { email: "first@example.invalid", refreshToken: "first-token", enabled: true },
    { email: "second@example.invalid", refreshToken: "second-token", enabled: true },
    { email: "third@example.invalid", refreshToken: "third-token", enabled: false, verificationRequired: true },
  ] } });
  await syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "second-token" });
  const changed = JSON.parse(accountsFile);
  delete changed.accounts[1].email;
  accountsFile = JSON.stringify(changed);
  await restoreAntigravityRouterPin();
  expect(JSON.parse(accountsFile).accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([true, true, false]);
});

test("a saved account cannot be recreated with a stale credential", async () => {
  accountsFile = JSON.stringify({ accounts: [{ email: "first@example.invalid", refreshToken: "first-token", enabled: true }] });
  metadataConfig = JSON.stringify({ x_nanami_antigravity: { accounts: [
    { email: "first@example.invalid", refreshToken: "first-token" },
    { email: "second@example.invalid", refreshToken: "replacement-token" },
  ] } });
  await expect(syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "stale-token" })).rejects.toThrow("Could not prepare");
  expect(writes).toBe(0);
});

test("account synchronization preserves saved accounts when the plugin omits an email", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nanami-account-sync-"));
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  let onExit: ((event: { terminalId: string }) => void) | undefined;
  let failure: unknown = null;
  let invoked = 0;
  try {
    writeFileSync(join(dir, "antigravity-accounts.json"), JSON.stringify({ accounts: [{ refreshToken: "first-token", enabled: true }] }));
    writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify({ x_nanami_antigravity: { activeEmail: "first@example.invalid", accounts: [
      { email: "first@example.invalid", refreshToken: "first-token" },
      { email: "second@example.invalid", refreshToken: "second-token" },
    ] } }));
    Object.defineProperty(globalThis, "window", { configurable: true, value: { __OPENWORK_ELECTRON__: { terminal: {
      create: async () => ({ terminalId: "fixture" }),
      onExit: (callback: typeof onExit) => { onExit = callback; return () => {}; },
      write: (_id: string, command: string) => {
        invoked += 1;
        try {
          const encoded = /Buffer\.from\('([^']+)'/.exec(command)?.[1];
          if (!encoded) throw new Error("Missing fixture script");
          execFileSync(process.execPath, ["-e", Buffer.from(encoded, "base64").toString("utf8")], {
            env: { ...process.env, OPENCODE_CONFIG_DIR: dir }, stdio: "pipe",
          });
        } catch (error) { failure = error; }
        onExit?.({ terminalId: "fixture" });
      },
    } } } });
    await syncDiskAccountsViaTerminal();
    expect(failure).toBeNull();
    const saved = JSON.parse(readFileSync(join(dir, "opencode.jsonc"), "utf8"));
    expect(saved.x_nanami_antigravity.accounts.map((account: { email: string }) => account.email)).toEqual(["first@example.invalid", "second@example.invalid"]);
    expect(JSON.parse(readFileSync(join(dir, "antigravity-accounts.json"), "utf8")).accounts[0].email).toBe("first@example.invalid");
    const unrecognized = JSON.stringify({ accounts: [{ refreshToken: "unknown-token", enabled: true }] });
    writeFileSync(join(dir, "antigravity-accounts.json"), unrecognized);
    const configBefore = readFileSync(join(dir, "opencode.jsonc"), "utf8");
    failure = null;
    await syncDiskAccountsViaTerminal();
    expect(invoked).toBe(2);
    expect(readFileSync(join(dir, "antigravity-accounts.json"), "utf8")).toBe(unrecognized);
    expect(readFileSync(join(dir, "opencode.jsonc"), "utf8")).toBe(configBefore);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    for (const name of ["antigravity-accounts.json", "opencode.jsonc", "opencode.json"]) rmSync(join(dir, name), { force: true });
    rmdirSync(dir);
  }
});

afterAll(() => mock.restore());

test("a routed Antigravity selection permits only its chosen account", async () => {
  await syncAntigravityDiskState("second@example.invalid", "antigravity-claude-sonnet-5-5-high", {
    exactAccount: true, strict: true, expectedRefreshToken: "second-token",
  });
  const saved = JSON.parse(accountsFile);
  expect(saved.activeIndex).toBe(1);
  expect(saved.activeIndexByFamily).toEqual({ claude: 1, gemini: 1 });
  expect(saved.accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([false, true, false]);
  expect(saved.accounts[0].marker).toBe("keep");
  expect(JSON.parse(configFile).unrelated).toBe("keep");
  expect(JSON.parse(pinFile || "{}").originalEnabled).toEqual({ "first@example.invalid": true, "second@example.invalid": true, "third@example.invalid": false });
});

test("missing, changed, and unverified accounts fail before modifying files", async () => {
  for (const [email, token] of [["missing@example.invalid", "missing"], ["second@example.invalid", "stale"], ["third@example.invalid", "third-token"]]) {
    await expect(syncAntigravityDiskState(email, "model", { exactAccount: true, strict: true, expectedRefreshToken: token })).rejects.toThrow("Could not prepare");
  }
  expect(writes).toBe(0);
});

test("the original enabled flags are restored after routing leaves Antigravity", async () => {
  await syncAntigravityDiskState("first@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "first-token" });
  await syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "second-token" });
  await restoreAntigravityRouterPin();
  expect(JSON.parse(accountsFile).accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([true, true, false]);
  expect(JSON.parse(pinFile || "{}")).toEqual({});
});

test("a concurrent manual account change is never overwritten during restoration", async () => {
  await syncAntigravityDiskState("first@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "first-token" });
  const changed = JSON.parse(accountsFile);
  changed.accounts[1].enabled = true;
  accountsFile = JSON.stringify(changed);
  await restoreAntigravityRouterPin();
  expect(JSON.parse(accountsFile).accounts[1].enabled).toBe(true);
  expect(JSON.parse(pinFile || "{}")).toEqual({});
});

test("a pin left stale by a plugin rewrite cannot block account selection", async () => {
  await syncAntigravityDiskState("first@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "first-token" });
  const rotated = JSON.parse(accountsFile);
  rotated.accounts[1].enabled = true;
  rotated.accounts[0].enabled = false;
  accountsFile = JSON.stringify(rotated);
  await syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "second-token" });
  const saved = JSON.parse(accountsFile);
  expect(saved.accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([false, true, false]);
  expect(saved.accounts[saved.activeIndex].email).toBe("second@example.invalid");
  expect(JSON.parse(pinFile || "{}").selectedEmail).toBe("second@example.invalid");
});

test("a corrupt pin is discarded instead of failing account selection", async () => {
  pinFile = "{ not json";
  await syncAntigravityDiskState("second@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "second-token" });
  expect(JSON.parse(accountsFile).accounts.map((account: { enabled: boolean }) => account.enabled)).toEqual([false, true, false]);
  expect(JSON.parse(pinFile || "{}").selectedEmail).toBe("second@example.invalid");
});

test("a passive model render cannot silently unpin a routed account", async () => {
  await syncAntigravityDiskState("first@example.invalid", "model", { exactAccount: true, strict: true, expectedRefreshToken: "first-token" });
  const pinned = accountsFile;
  const before = writes;
  await syncAntigravityDiskState("second@example.invalid", "model", { skipIfRouterPinned: true });
  expect(accountsFile).toBe(pinned);
  expect(writes).toBe(before);
});

test("model quotas use the stricter of 5h and weekly windows", async () => {
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) {
      return Response.json({
        models: {
          "gemini-4-hydrogen-medium": { quotaInfo: { remainingFraction: 0.9, resetTime: "weekly" } },
          "gemini-3.8-flash-medium": { quotaInfo: { remainingFraction: 0.9, resetTime: "weekly" } },
          "claude-sonnet-5-5-medium": { quotaInfo: { remainingFraction: 0.8, resetTime: "weekly" } },
        },
      });
    }
    if (url.includes("retrieveUserQuotaSummary")) {
      return Response.json({
        groups: [{
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.01, resetTime: "5h-gemini" },
            { bucketId: "gemini-weekly", remainingFraction: 0.9, resetTime: "weekly-gemini" },
            { bucketId: "3p-5h", remainingFraction: 0, resetTime: "5h-3p" },
            { bucketId: "3p-weekly", remainingFraction: 0.8, resetTime: "weekly-3p" },
          ],
        }],
      });
    }
    throw new Error("Unexpected request");
  };
  const result = await fetchAccountModelsAndQuota({ email: "test@example.invalid", refreshToken: "test", projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0, isActive: false, isPlus: true, models: [], quotas: [], quotaLoading: false, quotaError: null }, "medium");
  const hydrogen = result.models.find((m) => m.familyKey === "gemini-4-hydrogen");
  const flash = result.models.find((m) => m.familyKey === "gemini-3.8-flash");
  const claude = result.models.find((m) => m.familyKey === "claude-sonnet");
  expect(hydrogen?.remainingFraction).toBe(0.01);
  expect(flash?.remainingFraction).toBe(0.01);
  expect(claude?.remainingFraction).toBe(0);
});

test("model rows display the 7-day weekly window when 5h quota is healthy", async () => {
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) {
      return Response.json({
        models: {
          "gemini-4-neon-medium": { quotaInfo: { remainingFraction: 0.96, resetTime: "5h-neon" } },
          "gemini-4-hydrogen-medium": { quotaInfo: { remainingFraction: 0.96, resetTime: "5h-hydrogen" } },
          "gemini-3.8-flash-medium": { quotaInfo: { remainingFraction: 0.96, resetTime: "5h-flash" } },
        },
      });
    }
    if (url.includes("retrieveUserQuotaSummary")) {
      return Response.json({
        groups: [{
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.96, resetTime: "5h-gemini" },
            { bucketId: "gemini-weekly", remainingFraction: 0.99, resetTime: "weekly-gemini" },
          ],
        }],
      });
    }
    throw new Error("Unexpected request");
  };
  const result = await fetchAccountModelsAndQuota({ email: "pro@example.invalid", refreshToken: "test-pro", projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0, isActive: false, isPlus: true, models: [], quotas: [], quotaLoading: false, quotaError: null }, "medium");
  const neon = result.models.find((m) => m.familyKey === "gemini-4-neon");
  const hydrogen = result.models.find((m) => m.familyKey === "gemini-4-hydrogen");
  const flash = result.models.find((m) => m.familyKey === "gemini-3.8-flash");
  expect(neon?.remainingFraction).toBe(0.99);
  expect(neon?.resetTime).toBe("weekly-gemini");
  expect(hydrogen?.remainingFraction).toBe(0.99);
  expect(hydrogen?.resetTime).toBe("weekly-gemini");
  expect(flash?.remainingFraction).toBe(0.99);
  expect(flash?.resetTime).toBe("weekly-gemini");
});

test("tracks 5h limits on paid accounts without Argon, ignores internal 3.8-flash-tiered alias, and hides disabled 5h buckets", async () => {
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) {
      return Response.json({
        agentModelSorts: [{ groups: [{ modelIds: ["gemini-4-neon-medium", "gemini-4-hydrogen-medium", "claude-sonnet-5-5-medium"] }] }],
        tieredModelIds: { flash: ["gemini-4-hydrogen-tiered-high", "gemini-3.8-flash-tiered"] },
        models: {
          "gemini-4-neon-medium": { quotaInfo: { remainingFraction: 0.85, resetTime: "5h-neon" } },
          "gemini-4-hydrogen-medium": { quotaInfo: { remainingFraction: 0.85, resetTime: "5h-hydrogen" } },
          "claude-sonnet-5-5-medium": { quotaInfo: { remainingFraction: 0.7, resetTime: "5h-claude" } },
          "gemini-3.8-flash-tiered": { quotaInfo: { remainingFraction: 0.85, resetTime: "5h-flash" } },
        },
      });
    }
    if (url.includes("retrieveUserQuotaSummary")) {
      return Response.json({
        groups: [{
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.42, resetTime: "5h-gemini" },
            { bucketId: "gemini-weekly", remainingFraction: 0.9, resetTime: "weekly-gemini" },
            { bucketId: "3p-5h", disabled: true, remainingFraction: 1 },
            { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "weekly-3p-exhausted" },
          ],
        }],
      });
    }
    throw new Error("Unexpected request");
  };
  const result = await fetchAccountModelsAndQuota({ email: "plus@example.invalid", refreshToken: "test-plus", projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0, isActive: false, isPlus: false, models: [], quotas: [], quotaLoading: false, quotaError: null }, "medium");
  expect(result.isPlus).toBe(true);
  expect(isAntigravityOrchestratorSupported(result)).toBe(true);
  expect(result.models.some((m) => m.familyKey === "gemini-3.8-flash")).toBe(false);
  expect(result.models.some((m) => m.familyKey === "gemini-4-argon")).toBe(false);
  expect(result.quotas.some((q) => q.family === "gemini-argon")).toBe(false);
  expect(result.quotas.some((q) => q.family === "claude-5h")).toBe(false);
  const gemini5h = result.quotas.find((q) => q.family === "gemini-flash-5h");
  expect(gemini5h?.remainingFraction).toBe(0.42);
  expect(gemini5h?.resetTime).toBe("5h-gemini");
  const claude = result.models.find((m) => m.familyKey === "claude-sonnet");
  expect(claude?.remainingFraction).toBe(0);
  expect(claude?.resetTime).toBe("weekly-3p-exhausted");
});

test("keeps single-model Free accounts on Gemini-only weekly quota without Orchestrator or bogus Claude 0%", async () => {
  quotaFetch = async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "test" });
    if (url.includes("fetchAvailableModels")) {
      return Response.json({
        agentModelSorts: [{ groups: [{ modelIds: ["gemini-4-hydrogen-medium", "claude-sonnet-5-5-disabled"] }] }],
        tieredModelIds: { flash: ["gemini-4-hydrogen-tiered-high", "gemini-3.8-flash-tiered"] },
        models: {
          "gemini-4-hydrogen-medium": { quotaInfo: { remainingFraction: 1, resetTime: "weekly-hydrogen" } },
          "claude-sonnet-5-5-disabled": { disabled: true },
          "gemini-3.8-flash-tiered": { quotaInfo: { remainingFraction: 1, resetTime: "weekly-flash" } },
        },
      });
    }
    if (url.includes("retrieveUserQuotaSummary")) {
      return Response.json({
        groups: [{
          buckets: [
            { bucketId: "gemini-weekly", remainingFraction: 1, resetTime: "weekly-gemini" },
          ],
        }],
      });
    }
    throw new Error("Unexpected request");
  };
  const result = await fetchAccountModelsAndQuota({ email: "free@example.invalid", refreshToken: "test-free", projectId: "project", managedProjectId: "", addedAt: 0, lastUsed: 0, isActive: false, isPlus: false, models: [], quotas: [], quotaLoading: false, quotaError: null }, "medium");
  expect(result.isPlus).toBe(false);
  expect(isAntigravityOrchestratorSupported(result)).toBe(false);
  expect(result.quotas.map((q) => q.family)).toEqual(["gemini-flash-weekly"]);
  expect(result.models.map((m) => m.familyKey)).toEqual(["gemini-4-hydrogen"]);
});
