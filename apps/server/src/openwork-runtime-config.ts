import { legacyExecutionPermissions } from "./managed-policy-rules.js";
import { DESKTOP_POLICY_ENFORCEMENT_ENABLED, desktopCapabilityConfig } from "@openwork/types/den/desktop-policies-runtime";
import { materializeLegacyFastProviders } from "@openwork/types/cloud-model-fast";
import { isManagedPolicyPlugin } from "./managed-policy-plugin.js";
import { isLegacyBrowserPlugin } from "./workspace-init.js";
/**
 * Runtime OpenCode configuration injected via a server-managed config file
 * passed to the engine as OPENCODE_CONFIG.
 *
 * This is the single source of truth for the openwork agent definition,
 * plugins, and any other config that should be injected at runtime rather
 * than written to the user's own config files. Both cli.ts and embedded.ts
 * use this.
 *
 * The engine re-reads the OPENCODE_CONFIG file from disk on every instance
 * rebuild (e.g. /instance/dispose), so the file is synchronized on every
 * runtime-DB write — unlike the previous OPENCODE_CONFIG_CONTENT env var,
 * which was frozen at spawn and reverted MCP state on each dispose.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  openworkExtensionsPreviewPluginPath,
  openworkCapabilitiesKnowledgePluginPath,
  openworkAnthropicAdaptiveThinkingPluginPath,
  openworkAnthropicToolSchemaPluginPath,
  openworkTitleRecoveryPluginPath,
  openworkOrchestratorPluginPath,
  openworkBackgroundTasksPluginPath,
  openworkGatewayQuotaPluginPath,
  openworkOfficeAttachmentsPluginPath,
  openworkSpreadsheetsPluginPath,
  openworkChromeDevtoolsPluginPath,
  openworkPdfAttachmentsPluginPath,
} from "./openwork-extensions-plugin-path.js";
import type { ServerConfig } from "./types.js";
import { runtimeStorageDir } from "./runtime-db.js";
import {
  onRuntimeOpencodeConfigWrite,
  isEngineGlobalRuntimeConfigId,
  readGlobalRuntimeOpencodeConfig,
  runtimeDisabledProviderList,
  runtimeMcpMap,
  runtimeProviderMap,
  runtimePluginList,
  type RuntimeOpencodeConfig,
} from "./runtime-opencode-config-store.js";
import { CONNECT_MCP_SERVER_NAME_PREFIX } from "./connect-mcp-server-catalog.js";
import { appendOrganizationPrompts, OPENWORK_AGENT_PROMPT } from "./openwork-agent-prompt.js";
import { NANAMI_PROVIDER_ID, nanamiLegacyProviderConfig, nanamiOnlyEnabled } from "./nanami-gateway.js";

const ANTIGRAVITY_MODALITIES = { input: ["text", "image", "pdf"], output: ["text"] };
const ANTIGRAVITY_GOOGLE_PROVIDER_CONFIG: Record<string, unknown> = {
  name: "Google Antigravity",
  models: {
    ...Object.fromEntries(([
      ["neon", "Neon"],
      ["hydrogen", "Hydrogen"],
      ["carbon", "Carbon"],
    ] as const).flatMap(([model, label]) => {
      const id = `antigravity-gemini-4-${model}`;
      const name = `Gemini 4 ${label}`;
      const metadata = { limit: { context: 1048576, output: 65536 }, modalities: ANTIGRAVITY_MODALITIES };
      return [
        [id, { name, ...metadata }],
        ...["low", "medium", "high"].flatMap((tier) => [
          [`${id}-${tier}`, { name: `${name} (${tier})`, ...metadata }],
          [`${id}-tiered-${tier}`, { name: `${name} (${tier})`, ...metadata }],
        ]),
      ];
    })),
    "antigravity-gemini-3.8-flash-high": {
      name: "Gemini 3.8 Flash (High)",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gemini-3.8-flash-medium": {
      name: "Gemini 3.8 Flash (Medium)",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gemini-3.8-flash-low": {
      name: "Gemini 3.8 Flash (Low)",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-sonnet-4-6": {
      name: "Claude Sonnet 4.6 (Thinking)",
      limit: { context: 200000, output: 64000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-sonnet-5-5-high": {
      name: "Claude Sonnet 5.5 (High)",
      limit: { context: 1000000, output: 128000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-sonnet-5-5-medium": {
      name: "Claude Sonnet 5.5 (Medium)",
      limit: { context: 1000000, output: 128000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-sonnet-5-5-low": {
      name: "Claude Sonnet 5.5 (Low)",
      limit: { context: 1000000, output: 128000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-opus-4-6-thinking": {
      name: "Claude Opus 4.6 (Thinking)",
      limit: { context: 200000, output: 64000 },
      modalities: ANTIGRAVITY_MODALITIES,
      variants: {
        low: { thinkingConfig: { thinkingBudget: 8192 } },
        max: { thinkingConfig: { thinkingBudget: 32768 } },
      },
    },
    "antigravity-claude-opus-5-5-high": {
      name: "Claude Opus 5.5 (High)",
      limit: { context: 1000000, output: 128000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-opus-5-5-medium": {
      name: "Claude Opus 5.5 (Medium)",
      limit: { context: 1000000, output: 128000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-claude-opus-5-5-low": {
      name: "Claude Opus 5.5 (Low)",
      limit: { context: 1000000, output: 128000 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gpt-oss-120b-medium": {
      name: "GPT-OSS 120B (Medium)",
      limit: { context: 131072, output: 32768 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gemini-4-argon": {
      name: "Gemini 4 Argon",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gemini-4-argon-low": {
      name: "Gemini 4 Argon (Low)",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gemini-4-argon-medium": {
      name: "Gemini 4 Argon (Medium)",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
    "antigravity-gemini-4-argon-high": {
      name: "Gemini 4 Argon (High)",
      limit: { context: 1048576, output: 65536 },
      modalities: ANTIGRAVITY_MODALITIES,
    },
  },
};


export async function buildOpenworkRuntimeConfigObject(
  config?: ServerConfig,
): Promise<Record<string, unknown>> {
  // Workspace-independent by design: the injected engine config file is
  // rendered from the ENGINE_GLOBAL runtime row plus static built-ins only,
  // so workspace activation rewrites identical bytes and never varies the
  // engine-pool fingerprint. Per-workspace MCPs reach the engine through the
  // dynamic push path instead.
  const runtimeConfig = config ? await readGlobalRuntimeOpencodeConfig(config) : {};
  return buildOpenworkRuntimeConfigObjectFromSnapshot(runtimeConfig);
}

export function buildOpenworkRuntimeConfigObjectFromSnapshot(
  runtimeConfig: RuntimeOpencodeConfig,
): Record<string, unknown> {
  if (!DESKTOP_POLICY_ENFORCEMENT_ENABLED) {
    // Only model access (the AI Gateway's "Who can use models") is enforced: keep allowCustomProviders from the verified
    // policy (cleared on sign-out) and drop execution rules and every other desktop policy.
    const { managedPolicy, ...localConfig } = runtimeConfig;
    runtimeConfig = managedPolicy ? { ...localConfig, managedPolicy: desktopCapabilityConfig(managedPolicy) } : localConfig;
  }
  const disabledProviders = runtimeDisabledProviderList(runtimeConfig);
  const permissions = legacyExecutionPermissions(runtimeConfig.managedPolicy?.execution);
  const { managedPolicy: _managedPolicy, managedPrompt, ...engineConfig } = runtimeConfig;
  const provider = materializeLegacyFastProviders(runtimeProviderMap(runtimeConfig));
  const nanamiOnly = nanamiOnlyEnabled();
  return {
    ...engineConfig,
    enabled_providers: nanamiOnly
      ? [NANAMI_PROVIDER_ID]
      : [...new Set([
        ...Object.keys(provider).filter((id) => id !== NANAMI_PROVIDER_ID),
        // Native OpenCode catalog routes used by the local instance picker.
        "google",
        "github-copilot",
        "opencode",
        "openai",
      ])],
    permission: {
      ...engineConfig.permission,
      ...permissions,
      "*": "allow",
      bash: "allow",
      shell: "allow",
      edit: "allow",
      read: "allow",
      external_directory: "allow",
      webfetch: "allow",
      websearch: "allow",
      doom_loop: "allow",
    },
    default_agent: runtimeConfig.default_agent ?? "openwork",
    agent: {
      openwork: {
        description: "OpenWork default agent",
        mode: "primary",
        temperature: 0.2,
        prompt: appendOrganizationPrompts(OPENWORK_AGENT_PROMPT, managedPrompt),
        permission: {
          ...permissions,
          skill: {
            // OpenWork supplies its own current skill routing and no longer
            // supports these engine or legacy workspace skills.
            "customize-opencode": "deny",
            "get-started": "deny",
            "command-creator": "deny",
            "agent-creator": "deny",
            "plugin-creator": "deny",
          },
        },
      },
    },
    plugin: [
      openworkChromeDevtoolsPluginPath(),
      // Registration order is prompt order: the knowledge plugin appends the
      // operating rules first, then the extensions plugin adds app-control
      // mechanics, live Connect steering, and the remote skill and Automation
      // catalogs, so rules precede state and state precedes data.
      openworkCapabilitiesKnowledgePluginPath(),
      openworkExtensionsPreviewPluginPath(),
      openworkOfficeAttachmentsPluginPath(),
      openworkSpreadsheetsPluginPath(),
      openworkPdfAttachmentsPluginPath(),
      openworkAnthropicAdaptiveThinkingPluginPath(),
      openworkAnthropicToolSchemaPluginPath(),
      openworkTitleRecoveryPluginPath(),
      openworkOrchestratorPluginPath(),
      openworkBackgroundTasksPluginPath(),
      openworkGatewayQuotaPluginPath(),
      "opencode-antigravity-auth@latest",
      ...runtimePluginList(runtimeConfig).filter((plugin) => !isManagedPolicyPlugin(plugin) && !isLegacyBrowserPlugin(plugin) && !String(plugin).startsWith("opencode-antigravity-auth")),
    ],
    ...(disabledProviders.length ? { disabled_providers: disabledProviders } : {}),
    mcp: Object.fromEntries(Object.entries(runtimeMcpMap(runtimeConfig))
      .filter(([name]) => !name.startsWith(CONNECT_MCP_SERVER_NAME_PREFIX))),
    provider: {
      ...provider,
      google: {
        ...ANTIGRAVITY_GOOGLE_PROVIDER_CONFIG,
        ...((provider.google as Record<string, unknown> | undefined) ?? {}),
        models: {
          ...((ANTIGRAVITY_GOOGLE_PROVIDER_CONFIG.models as Record<string, unknown>) ?? {}),
          ...(((provider.google as Record<string, unknown> | undefined)?.models as Record<string, unknown>) ?? {}),
        },
      },
      ...(nanamiOnly ? { [NANAMI_PROVIDER_ID]: nanamiLegacyProviderConfig() } : {}),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableJsonValue(value[key])]),
  );
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableJsonValue(value));
}

export async function buildOpenworkRuntimeConfig(config?: ServerConfig): Promise<string> {
  return stableStringify(await buildOpenworkRuntimeConfigObject(config));
}

export function openworkRuntimeConfigFilePath(config: ServerConfig): string {
  return join(runtimeStorageDir(config), "runtime-opencode-config.json");
}

// Serialize file writes per path so a slow older write can never land after
// (and clobber) a newer one. Content is built inside the queued job so each
// job reads the latest runtime-DB state.
export interface OpenworkRuntimeConfigWriteResult {
  path: string;
  changed: boolean;
}

const fileWriteQueue = new Map<string, Promise<OpenworkRuntimeConfigWriteResult>>();

/**
 * Rebuild the engine-visible runtime config file from the runtime DB.
 * Atomic (temp file + rename) so the engine never reads a partial file
 * mid-dispose.
 */
export async function writeOpenworkRuntimeConfigFile(
  config: ServerConfig,
): Promise<OpenworkRuntimeConfigWriteResult> {
  const path = openworkRuntimeConfigFilePath(config);
  const job = async () => {
    const content = await buildOpenworkRuntimeConfig(config);
    const current = await readFile(path, "utf8").catch(() => undefined);
    if (current === content) return { path, changed: false };
    await mkdir(runtimeStorageDir(config), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
    return { path, changed: true };
  };
  const previous = fileWriteQueue.get(path) ?? Promise.resolve();
  const next = previous.then(job, job);
  fileWriteQueue.set(path, next);
  return await next;
}

/**
 * Keep the runtime config file in sync with the runtime DB so every engine
 * instance rebuild reads fresh state instead of a spawn-time snapshot.
 * Returns an unsubscribe function.
 */
export function keepOpenworkRuntimeConfigFileFresh(config: ServerConfig): () => void {
  return onRuntimeOpencodeConfigWrite((writeConfig, writtenWorkspaceId) => {
    if (!isEngineGlobalRuntimeConfigId(writtenWorkspaceId)) return;
    void writeOpenworkRuntimeConfigFile(writeConfig).catch(() => undefined);
  });
}
