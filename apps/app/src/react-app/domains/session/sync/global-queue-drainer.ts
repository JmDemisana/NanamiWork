import type { SessionStatus } from "@opencode-ai/sdk/v2/client";

import { markTaskRunStart } from "@/app/lib/analytics";
import { getReactQueryClient } from "@/react-app/infra/query-client";
import { ensureProviderListQuery } from "@/react-app/infra/provider-list-query";
import { sendWithModelUnavailableRetry } from "./model-unavailable-retry";
import { createClient, createPromptMessageID, isPromptAdmissionUnknown, readPromptAdmission } from "@/app/lib/opencode";
import { shellInSession } from "@/app/lib/opencode-session";
import { composeNativeSessionSnapshot, getNativeSession, getNativeSessionMessages } from "@/app/lib/opencode-session-native";
import { hasTerminalSessionReply, sendSessionCommand, sessionHasPendingSubmission, sessionWorkHeld, submitAfterInterruption, submitImmediateSessionTurn } from "@/app/lib/opencode-interruption";
import { createClientV2, isOpencodeV2BaseUrl } from "@/app/lib/opencode-v2-adapter";
import type { ComposerDraft, ModelRef } from "@/app/types";
import { isAutoModel } from "@/react-app/domains/models/model-catalog";
import { isLocalRouterModel } from "@/app/lib/local-router-ref";
import { isOrchestratorModel } from "../../models/orchestrator-store";
import { modelAdmissionFence } from "@/app/lib/model-admission-fence";
import { dispatchConfiguredLocalRouterTurn } from "@/react-app/domains/models/local-router-runtime";
import { AutoAccessRejected, autoAccessWallFromError, preflightAutoSubmission } from "@/app/lib/inference-access";
import { rejectedTurnOwnerKey } from "./draft-store";
import { retainRejectedTurn } from "./rejected-turn";
import { queuedDraftTexts } from "./queued-draft-persistence";
import { readStoredDefaultModel } from "@/react-app/kernel/model-config";
import { useSessionActivityStore } from "../status/session-activity-store";
import {
  getComposerQueuedDrafts,
  getNextComposerQueuedDraft,
  useComposerStateStore,
} from "../surface/composer-state-store";
import {
  canAdmitNextQueuedItem,
  assertQueuedSendCurrent,
  claimQueuedSend,
  dispatchQueuedDrain,
  getQueuedDrainState,
  hasPendingQueuedAdmission,
  getQueuedSendGeneration,
  nextObservationProbeAt,
  subscribeQueuedDrain,
} from "../surface/queued-drain-machine";
import { hasComposerAutoSend } from "../surface/composer-auto-send";
import { getSessionModelSelection, useSessionModelStore } from "../surface/session-model-store";
import { draftToParts } from "./draft-parts";
import { buildOpenworkSessionSystemContext } from "./env-context";
import {
  clearQueuedSendContext,
  getQueuedSendContext,
  subscribeQueuedSendContext,
  type QueuedSendContext,
} from "./queued-send-context";
import { ensureWorkspaceSessionSync, trackWorkspaceSessionSync } from "./session-sync";

type WatchedSession = {
  sessionId: string;
  context: QueuedSendContext;
  releaseWorkspaceSync: () => void;
  releaseSessionSync: () => void;
  unsubscribeDrain: () => void;
  initialStatusController: AbortController;
  initialStatusRetryTimer: ReturnType<typeof setTimeout> | null;
  initialStatusAttempts: number;
  probeController: AbortController | null;
  probeTimer: ReturnType<typeof setTimeout> | null;
  lastObservedStatus: SessionStatus | null;
  lastProbeAt: number | null;
  probeInFlight: boolean;
  sendInFlight: boolean;
};

const watchedSessions = new Map<string, WatchedSession>();
let startRefs = 0;
let unsubscribeComposerStore: (() => void) | null = null;
let unsubscribeContexts: (() => void) | null = null;

function sameContext(left: QueuedSendContext, right: QueuedSendContext) {
  return left.owner === right.owner && left.workspaceId === right.workspaceId
    && left.workspaceRoot === right.workspaceRoot
    && left.opencodeBaseUrl === right.opencodeBaseUrl
    && left.openworkToken === right.openworkToken
    && left.client === right.client
    && left.agent === right.agent
    && left.variant === right.variant
    && left.model?.providerID === right.model?.providerID
    && left.model?.modelID === right.model?.modelID
    && left.environmentRuntimeKey === right.environmentRuntimeKey
    && left.localRouterEnabled === right.localRouterEnabled
    && left.localRouterRestricted === right.localRouterRestricted
    && left.localRouterWorkspace === right.localRouterWorkspace
    && JSON.stringify(left.localRouterOptions ?? []) === JSON.stringify(right.localRouterOptions ?? [])
    && (left.rejectedOwner ? rejectedTurnOwnerKey(left.rejectedOwner) : "") === (right.rejectedOwner ? rejectedTurnOwnerKey(right.rejectedOwner) : "");
}

function serializeSDKError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    try {
      const serialized = JSON.stringify(error);
      if (serialized) return serialized;
    } catch {
      const message = Reflect.get(error, "message");
      return typeof message === "string" ? message : String(error);
    }
  }
  return String(error);
}

function readStoredDefaultModelSafely(): ModelRef | null {
  try {
    return readStoredDefaultModel();
  } catch {
    return null;
  }
}

async function performQueuedDraftSend(
  context: QueuedSendContext,
  sessionId: string,
  draft: ComposerDraft,
  generation: number,
  transport?: { desktopTransport: "main" },
  steer = false,
): Promise<"sent" | "cancelled"> {
  assertQueuedSendCurrent(sessionId, generation);
  const text = draft.text.trim();
  if (!text && draft.attachments.length === 0 && !draft.command) return "cancelled";
  const session = await getNativeSession({ opencodeBaseUrl: context.opencodeBaseUrl, token: context.openworkToken, ...transport }, sessionId);
  assertQueuedSendCurrent(sessionId, generation);
  if (session.time.archived || sessionWorkHeld(context.opencodeBaseUrl, sessionId)) return "cancelled";

  const sessionModelSelection = getSessionModelSelection(sessionId);
  const sendModel = sessionModelSelection?.model ?? context.model ?? readStoredDefaultModelSafely();
  const sendVariant = sessionModelSelection ? sessionModelSelection.variant : context.variant;
  const createEngineClient = isOpencodeV2BaseUrl(context.opencodeBaseUrl) ? createClientV2 : createClient;
  const opencodeClient = createEngineClient(
    context.opencodeBaseUrl,
    context.workspaceRoot || undefined,
    { token: context.openworkToken, mode: "openwork" },
    transport,
  );
  const assertCurrent = () => {
    assertQueuedSendCurrent(sessionId, generation);
    if (sessionWorkHeld(context.opencodeBaseUrl, sessionId) || context.isCurrent?.() === false) throw new Error("Send context changed.");
  };
  const routerContext = {
    selected: sendModel ?? null,
    variant: sendVariant ?? null,
    steer,
    sessionId,
    opencodeClient,
    opencodeBaseUrl: context.opencodeBaseUrl,
    openworkClient: context.client,
    workspaceId: context.workspaceId,
    workspaceRoot: context.workspaceRoot,
    options: context.localRouterOptions ?? [],
    localWorkspace: context.localRouterWorkspace === true,
    restrictToCloud: context.localRouterRestricted !== false,
    enabled: context.localRouterEnabled === true,
    assertCurrent,
  };

  if (context.isCurrent?.() === false) return "cancelled";
  if (draft.mode === "shell") {
    await modelAdmissionFence.regular(() => shellInSession(opencodeClient, sessionId, text, { messageID: draft.messageId }), assertCurrent);
    return "sent";
  }

  if (sendModel && isAutoModel(sendModel)) {
    if (!context.rejectedOwner) return "cancelled";
    const result = await preflightAutoSubmission({ model: sendModel, client: context.client,
      isCurrent: () => getQueuedSendGeneration(sessionId) === generation && getQueuedSendContext(sessionId) === context && context.isCurrent?.() !== false,
    });
    if (result?.outcome === "cancelled") return "cancelled";
    if (result?.outcome === "blocked") throw new AutoAccessRejected(result.wall);
  }
  try {
    if (draft.command) {
      const command = draft.command;
      await dispatchConfiguredLocalRouterTurn({ ...routerContext, isCommand: true, send: async ({ model, variant, client: turnClient }) => {
        const result = await sendSessionCommand(context.opencodeBaseUrl, turnClient, {
          sessionID: sessionId,
          messageID: draft.messageId,
          command: command.name,
          arguments: command.arguments,
          ...(model && (isLocalRouterModel(sendModel) || isOrchestratorModel(sendModel) || isAutoModel(model)) ? { model: `${model.providerID}/${model.modelID}` } : {}),
          ...((isLocalRouterModel(sendModel) || isOrchestratorModel(sendModel)) && variant ? { variant } : {}),
        });
        if (result.error) throw new Error(serializeSDKError(result.error));
        return result;
      } });
      return "sent";
    }

    const [parts, system] = await Promise.all([
      draftToParts(draft, context.workspaceRoot, sessionId, {
        client: context.client,
        workspaceId: context.workspaceId,
      }),
      buildOpenworkSessionSystemContext(context.client, {
        workspaceId: context.workspaceId,
        cacheKey: sessionId,
        runtimeKey: context.environmentRuntimeKey,
        ...transport,
      }),
    ]);
    assertQueuedSendCurrent(sessionId, generation);
    if (sessionWorkHeld(context.opencodeBaseUrl, sessionId) || context.isCurrent?.() === false) return "cancelled";
    await dispatchConfiguredLocalRouterTurn({ ...routerContext, systemPromptBase: system, send: async ({ model, variant, tools, systemAppend, client: turnClient }) => {
      const result = await sendWithModelUnavailableRetry({
        request: {
          sessionID: sessionId,
          messageID: draft.messageId,
          parts,
          model: model ?? undefined,
          agent: context.agent ?? undefined,
          ...(variant ? { variant } : {}),
          ...(tools ? { tools } : {}),
          system: systemAppend ? `${system}\n\n${systemAppend}` : system,
        },
        send: (request) => turnClient.session.promptAsync(request),
        refreshModels: () => ensureProviderListQuery(getReactQueryClient(), {
          client: opencodeClient, baseUrl: context.opencodeBaseUrl, directory: context.workspaceRoot, force: true,
        }),
        assertCurrent,
      });
      if (result.error) {
        if (isPromptAdmissionUnknown(result.error)) throw result.error;
        throw new Error(serializeSDKError(result.error));
      }
      return result;
    } });
    assertQueuedSendCurrent(sessionId, generation);
    if (sendModel && !isLocalRouterModel(sendModel)) {
      useSessionModelStore.getState().setModel(sessionId, sendModel, sendVariant ?? null);
    }
    return "sent";
  } catch (error) {
    const wall = isAutoModel(sendModel) ? autoAccessWallFromError(error, sendModel) : null;
    if (wall && !isPromptAdmissionUnknown(error)) throw new AutoAccessRejected(wall);
    throw error;
  }
}

// Mirrors withoutRevertTarget in ../surface/session-surface.tsx without
// importing the component module.
function withoutRevertTarget(draft: ComposerDraft): ComposerDraft {
  if (!draft.revertMessageId) return draft;
  return { ...draft, revertMessageId: undefined };
}

// Mirrors revokeAttachmentPreview in ../surface/session-surface.tsx, with a
// guard for app-less/node execution.
function revokeAttachmentPreview(attachment: { previewUrl?: string }) {
  if (!attachment.previewUrl || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  URL.revokeObjectURL(attachment.previewUrl);
}

function revokeUnownedAttachmentPreviews(attachments: readonly { previewUrl?: string }[]) {
  const state = useComposerStateStore.getState();
  const retained = [
    ...Object.values(state.sessions),
    ...Object.values(state.failedDrafts).flat(),
    ...Object.values(state.queuedDrafts).flat().map((item) => item.draft),
    ...Object.values(state.pendingMessages).flat().map((item) => item.draft),
  ].flatMap((item) => item.attachments);
  for (const attachment of attachments) {
    if (!attachment.previewUrl) continue;
    if (!retained.some((item) => item.previewUrl === attachment.previewUrl)) {
      revokeAttachmentPreview(attachment);
    }
  }
}

function armObservationProbe(watched: WatchedSession) {
  if (watchedSessions.get(watched.sessionId) !== watched) return;
  if (watched.probeTimer !== null) {
    clearTimeout(watched.probeTimer);
    watched.probeTimer = null;
  }
  if (watched.probeInFlight) return;

  const probeAt = nextObservationProbeAt(
    getQueuedDrainState(watched.sessionId),
    watched.lastProbeAt,
  );
  if (probeAt === null) return;

  watched.probeTimer = setTimeout(() => {
    watched.probeTimer = null;
    const startedAt = Date.now();
    watched.lastProbeAt = startedAt;
    watched.probeInFlight = true;
    const controller = new AbortController();
    watched.probeController = controller;
    void (async () => {
      const phase = getQueuedDrainState(watched.sessionId).phase;
      if (phase.kind === "admission_unknown") {
        const createEngineClient = isOpencodeV2BaseUrl(watched.context.opencodeBaseUrl) ? createClientV2 : createClient;
        const client = createEngineClient(watched.context.opencodeBaseUrl, watched.context.workspaceRoot || undefined, {
          token: watched.context.openworkToken, mode: "openwork",
        });
        const admission = await readPromptAdmission(client, watched.sessionId, phase.messageID);
        if (watchedSessions.get(watched.sessionId) !== watched) return;
        if (admission === "accepted") {
          const acceptedAttachments = getComposerQueuedDrafts(useComposerStateStore.getState(), watched.sessionId)
            .find((item) => item.id === phase.itemId)?.draft.attachments ?? [];
          useComposerStateStore.getState().removeQueuedDraft(watched.sessionId, phase.itemId);
          revokeUnownedAttachmentPreviews(acceptedAttachments);
          dispatchQueuedDrain(watched.sessionId, {
            type: "admission_observed", itemId: phase.itemId, messageID: phase.messageID, at: Date.now(),
          });
        } else if (admission === "absent") {
          dispatchQueuedDrain(watched.sessionId, { type: "admission_rejected", itemId: phase.itemId, messageID: phase.messageID });
        }
        return;
      }
      const snapshot = await composeNativeSessionSnapshot(
        {
          opencodeBaseUrl: watched.context.opencodeBaseUrl,
          token: watched.context.openworkToken,
        },
        watched.sessionId,
        { limit: 140, signal: controller.signal },
      );
      if (watchedSessions.get(watched.sessionId) !== watched) return;
      watched.lastObservedStatus = snapshot.status;
      if (snapshot.status.type === "idle") {
        const phase = getQueuedDrainState(watched.sessionId).phase;
        sessionHasPendingSubmission(watched.context.opencodeBaseUrl, watched.sessionId, snapshot.messages);
        dispatchQueuedDrain(watched.sessionId, {
          type: "idle_reconciled",
          observedAt: startedAt,
          terminalObserved: phase.kind === "awaiting_observation" && Boolean(phase.messageID && hasTerminalSessionReply(snapshot.messages, watched.sessionId, phase.messageID)),
        });
      } else {
        dispatchQueuedDrain(watched.sessionId, { type: "busy_observed" });
      }
    })().catch(() => {
      // A spaced retry is armed below from the machine's timing helper.
    }).finally(() => {
      if (watchedSessions.get(watched.sessionId) !== watched) return;
      watched.probeInFlight = false;
      watched.probeController = null;
      armObservationProbe(watched);
    });
  }, Math.max(0, probeAt - Date.now()));
}

function handleObservedStatus(watched: WatchedSession, status: SessionStatus) {
  if (watchedSessions.get(watched.sessionId) !== watched) return;
  watched.lastObservedStatus = status;
  if (status.type !== "idle") {
    dispatchQueuedDrain(watched.sessionId, { type: "busy_observed" });
    return;
  }
  if (getQueuedDrainState(watched.sessionId).phase.kind === "running") {
    dispatchQueuedDrain(watched.sessionId, {
      type: "idle_reconciled",
      observedAt: Date.now(),
    });
  }
  void attemptDrain(watched.sessionId);
}

function releaseWatchedSession(watched: WatchedSession, clearContext: boolean) {
  if (watchedSessions.get(watched.sessionId) === watched) {
    watchedSessions.delete(watched.sessionId);
  }
  if (watched.initialStatusRetryTimer !== null) clearTimeout(watched.initialStatusRetryTimer);
  if (watched.probeTimer !== null) clearTimeout(watched.probeTimer);
  watched.initialStatusController.abort();
  watched.probeController?.abort();
  watched.unsubscribeDrain();
  watched.releaseSessionSync();
  watched.releaseWorkspaceSync();
  if (clearContext) clearQueuedSendContext(watched.sessionId);
}

function probeInitialSessionStatus(watched: WatchedSession) {
  if (watchedSessions.get(watched.sessionId) !== watched || watched.lastObservedStatus !== null) return;
  const controller = new AbortController();
  watched.initialStatusController = controller;
  void composeNativeSessionSnapshot(
    { opencodeBaseUrl: watched.context.opencodeBaseUrl, token: watched.context.openworkToken },
    watched.sessionId,
    { limit: 140, signal: controller.signal },
  ).then((snapshot) => {
    if (watchedSessions.get(watched.sessionId) !== watched) return;
    if (watched.lastObservedStatus === null) handleObservedStatus(watched, snapshot.status);
  }).catch(() => {
    if (watchedSessions.get(watched.sessionId) !== watched || watched.lastObservedStatus !== null) return;
    if (watched.initialStatusRetryTimer !== null || watched.initialStatusAttempts >= 5) return;
    watched.initialStatusAttempts += 1;
    const delayMs = Math.min(15_000, 3_000 * 2 ** (watched.initialStatusAttempts - 1));
    watched.initialStatusRetryTimer = setTimeout(() => {
      watched.initialStatusRetryTimer = null;
      probeInitialSessionStatus(watched);
    }, delayMs);
  });
}

function watchSession(sessionId: string, context: QueuedSendContext) {
  const initialStatusController = new AbortController();
  const watched: WatchedSession = {
    sessionId,
    context,
    releaseWorkspaceSync: () => {},
    releaseSessionSync: () => {},
    unsubscribeDrain: () => {},
    initialStatusController,
    initialStatusRetryTimer: null,
    initialStatusAttempts: 0,
    probeController: null,
    probeTimer: null,
    lastObservedStatus: null,
    lastProbeAt: null,
    probeInFlight: false,
    sendInFlight: false,
  };
  const input = {
    workspaceId: context.workspaceId,
    baseUrl: context.opencodeBaseUrl,
    openworkToken: context.openworkToken,
    onSessionStatus: (update: { sessionId: string; status: SessionStatus }) => {
      if (update.sessionId === sessionId) handleObservedStatus(watched, update.status);
    },
  };
  watched.releaseWorkspaceSync = ensureWorkspaceSessionSync(input);
  watched.releaseSessionSync = trackWorkspaceSessionSync(input, sessionId);
  watchedSessions.set(sessionId, watched);
  watched.unsubscribeDrain = subscribeQueuedDrain(sessionId, () => {
    armObservationProbe(watched);
    void attemptDrain(sessionId);
    if (!hasPendingQueuedAdmission(getQueuedDrainState(sessionId))
      && !watched.sendInFlight && getComposerQueuedDrafts(useComposerStateStore.getState(), sessionId).length === 0) {
      releaseWatchedSession(watched, true);
    }
  });
  armObservationProbe(watched);

  probeInitialSessionStatus(watched);
}

function reconcileWatchedSessions() {
  if (startRefs === 0) return;
  const queuedDrafts = useComposerStateStore.getState().queuedDrafts;

  for (const [sessionId, watched] of [...watchedSessions]) {
    const queuedItems = queuedDrafts[sessionId] ?? [];
    const context = getQueuedSendContext(sessionId);
    if (watched.sendInFlight) continue;
    if ((queuedItems.length === 0 && !hasPendingQueuedAdmission(getQueuedDrainState(sessionId))) || !context) {
      releaseWatchedSession(watched, queuedItems.length === 0);
      continue;
    }
    if (!sameContext(watched.context, context)) {
      releaseWatchedSession(watched, false);
      watchSession(sessionId, context);
    }
  }

  for (const [sessionId, queuedItems] of Object.entries(queuedDrafts)) {
    if (queuedItems.length === 0 || watchedSessions.has(sessionId)) continue;
    const context = getQueuedSendContext(sessionId);
    if (context) watchSession(sessionId, context);
  }

  for (const [sessionId] of [...watchedSessions]) void attemptDrain(sessionId);
}

async function attemptDrain(sessionId: string) {
  const watched = watchedSessions.get(sessionId);
  if (!watched || watched.sendInFlight) return;
  const context = getQueuedSendContext(sessionId);
  if (!context) return;
  const nextItem = getNextComposerQueuedDraft(useComposerStateStore.getState(), sessionId, context.owner, getQueuedSendGeneration(sessionId));
  if (!nextItem || hasComposerAutoSend(sessionId)
    || (context.owner && hasComposerAutoSend(sessionId, context.owner))) return;
  if (!nextItem.steer && watched.lastObservedStatus?.type !== "idle") return;
  if (sessionWorkHeld(context.opencodeBaseUrl, sessionId)) return;
  if (!canAdmitNextQueuedItem(getQueuedDrainState(sessionId), Boolean(nextItem.steer))) return;

  const draft = { ...withoutRevertTarget(nextItem.draft), messageId: nextItem.draft.messageId ?? createPromptMessageID() };
  // Claim synchronously before any await so a mounted surface cannot win the
  // same item after this drainer observes it.
  if (!claimQueuedSend(sessionId, nextItem.id, Boolean(nextItem.steer))) return;
  const generation = getQueuedSendGeneration(sessionId);
  watched.sendInFlight = true;
  // The claim prevents another send; retain the row (and its durable mirror)
  // until acceptance so a renderer restart can recover it as an unsent draft.

  try {
    const sendContext = nextItem.steer ? { ...context, agent: nextItem.steer.agent } : context;
    // A requested Send now stays latency-sensitive after its surface unmounts.
    // Keep its history, interruption and admission off renderer background traffic.
    const transport: { desktopTransport: "main" } | undefined = nextItem.steer ? { desktopTransport: "main" } : undefined;
    const send = () => performQueuedDraftSend(sendContext, sessionId, draft, generation, transport, Boolean(nextItem.steer));
    const outcome = await (async () => {
      if (!nextItem.steer) return submitAfterInterruption(context.opencodeBaseUrl, sessionId, send, draft.messageId);
      const messages = await getNativeSessionMessages({ opencodeBaseUrl: context.opencodeBaseUrl, token: context.openworkToken, ...transport }, sessionId, { limit: 140 });
      assertQueuedSendCurrent(sessionId, generation);
      const createEngineClient = isOpencodeV2BaseUrl(context.opencodeBaseUrl) ? createClientV2 : createClient;
      const client = createEngineClient(context.opencodeBaseUrl, context.workspaceRoot || undefined, { token: context.openworkToken, mode: "openwork" }, transport);
      return submitImmediateSessionTurn(context.opencodeBaseUrl, client, sessionId, messages, send, { directory: context.workspaceRoot || undefined, messageID: draft.messageId });
    })();
    if (outcome === "cancelled" && context.rejectedOwner) {
      dispatchQueuedDrain(sessionId, { type: "send_error", itemId: nextItem.id });
      return;
    }
    if (outcome === "sent") useComposerStateStore.getState().removeQueuedDraft(sessionId, nextItem.id);
    dispatchQueuedDrain(sessionId, {
      type: "send_result",
      itemId: nextItem.id,
      outcome,
      at: Date.now(),
      terminalObserved: draft.mode === "shell",
      deferredMessageID: draft.command ? draft.messageId : undefined,
    });
    if (outcome === "cancelled") {
      // Preserve queued drafts and attachments on transient cancellations.
      return;
    }
    revokeUnownedAttachmentPreviews(draft.attachments);
    if (getQueuedSendGeneration(sessionId) !== generation) return;
    useSessionActivityStore.getState().setRunStatus(
      context.workspaceId,
      sessionId,
      { type: "busy" },
    );
    markTaskRunStart(sessionId);
  } catch (error) {
    if (error instanceof AutoAccessRejected && context.rejectedOwner && getQueuedSendGeneration(sessionId) === generation) {
      await retainRejectedTurn({ owner: context.rejectedOwner, opencodeBaseUrl: context.opencodeBaseUrl, draft, wall: error.wall,
        afterMessageId: context.afterMessageId?.() ?? null, queuedItemId: nextItem.id,
        remainingQueued: queuedDraftTexts(getComposerQueuedDrafts(useComposerStateStore.getState(), sessionId).filter((item) => item.id !== nextItem.id)),
        client: context.client, workspaceRoot: context.workspaceRoot, localRuntime: context.localRuntime === true,
      });
      dispatchQueuedDrain(sessionId, { type: "send_result", itemId: nextItem.id, outcome: "blocked", at: Date.now() });
    } else if (isPromptAdmissionUnknown(error)) {
      dispatchQueuedDrain(sessionId, {
        type: "send_unknown", itemId: nextItem.id, messageID: draft.messageId, at: Date.now(), deferred: Boolean(draft.command),
      });
    } else if (getQueuedSendGeneration(sessionId) !== generation) {
      dispatchQueuedDrain(sessionId, { type: "send_result", itemId: nextItem.id, outcome: "cancelled", at: Date.now() });
      revokeUnownedAttachmentPreviews(draft.attachments);
    } else {
      dispatchQueuedDrain(sessionId, { type: "send_error", itemId: nextItem.id });
      // The unaccepted row is still queued for explicit retry or draft recovery.
    }
  } finally {
    watched.sendInFlight = false;
    if (startRefs > 0) {
      reconcileWatchedSessions();
    }
    if (getComposerQueuedDrafts(useComposerStateStore.getState(), sessionId).length === 0
      && !hasPendingQueuedAdmission(getQueuedDrainState(sessionId))) {
      clearQueuedSendContext(sessionId);
    }
  }
}

function stopGlobalQueueDrainer() {
  unsubscribeComposerStore?.();
  unsubscribeContexts?.();
  unsubscribeComposerStore = null;
  unsubscribeContexts = null;
  for (const watched of [...watchedSessions.values()]) {
    releaseWatchedSession(watched, false);
  }
}

export function startGlobalQueueDrainer(): () => void {
  startRefs += 1;
  if (startRefs === 1) {
    unsubscribeComposerStore = useComposerStateStore.subscribe(reconcileWatchedSessions);
    unsubscribeContexts = subscribeQueuedSendContext(reconcileWatchedSessions);
    reconcileWatchedSessions();
  }

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    startRefs = Math.max(0, startRefs - 1);
    if (startRefs === 0) stopGlobalQueueDrainer();
  };
}
