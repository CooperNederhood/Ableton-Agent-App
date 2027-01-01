import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import type { Logger } from "@ableton-agent/shared";

import {
  appEventSchema,
  ipcSchemas,
  type DesktopAppEvent,
  type DesktopDiagnosticsReport,
  type DiagnosticCheck,
  type IpcChannel,
  type RequestOf,
  type ResponseOf,
} from "../contracts.js";
import type { DesktopService } from "./desktop-service.js";
import type { DesktopEntityContextApi } from "../context-contracts.js";

export const eventChannel = "app:event";
let nextInvocationId = 0;

export type IpcHandlers = {
  [C in IpcChannel]: (request: RequestOf<C>) => Promise<ResponseOf<C>>;
};

export interface DiagnosticsActions {
  getReport(checks: DiagnosticCheck[]): Promise<DesktopDiagnosticsReport>;
  revealLog(): Promise<void>;
  exportSupportBundle(
    checks: DiagnosticCheck[],
  ): Promise<{ status: "cancelled" } | { status: "saved"; filePath: string }>;
  copySummary(checks: DiagnosticCheck[]): Promise<void>;
}

export interface ProfileManagerActions {
  saveAgentDefinition(
    request: RequestOf<"agents:save-definition">,
  ): Promise<ResponseOf<"agents:save-definition">>;
  createAgentDefinition(
    request: RequestOf<"agents:create-definition">,
  ): Promise<ResponseOf<"agents:create-definition">>;
  readSkill(
    request: RequestOf<"skills:read">,
  ): Promise<ResponseOf<"skills:read">>;
  createSkill(
    request: RequestOf<"skills:create">,
  ): Promise<ResponseOf<"skills:create">>;
  saveSkill(
    request: RequestOf<"skills:save">,
  ): Promise<ResponseOf<"skills:save">>;
  get(selectedProfile?: string): Promise<ResponseOf<"profiles:get">>;
  status(): Promise<ResponseOf<"profiles:status">>;
  create(
    request: RequestOf<"profiles:create">,
  ): Promise<ResponseOf<"profiles:create">>;
  rename(
    request: RequestOf<"profiles:rename">,
  ): Promise<ResponseOf<"profiles:rename">>;
  delete(
    request: RequestOf<"profiles:delete">,
  ): Promise<ResponseOf<"profiles:delete">>;
  switch(request: RequestOf<"profiles:switch">): Promise<void>;
  copyArtifact(
    request: RequestOf<"profiles:copy-artifact">,
  ): Promise<ResponseOf<"profiles:copy-artifact">>;
  moveArtifact(
    request: RequestOf<"profiles:move-artifact">,
  ): Promise<ResponseOf<"profiles:move-artifact">>;
  renameArtifact(
    request: RequestOf<"profiles:rename-artifact">,
  ): Promise<ResponseOf<"profiles:rename-artifact">>;
  deleteArtifact(
    request: RequestOf<"profiles:delete-artifact">,
  ): Promise<ResponseOf<"profiles:delete-artifact">>;
  setArtifactDisabled(
    request: RequestOf<"profiles:set-artifact-disabled">,
  ): Promise<ResponseOf<"profiles:set-artifact-disabled">>;
  readMemory(
    request: RequestOf<"profiles:read-memory">,
  ): Promise<ResponseOf<"profiles:read-memory">>;
  saveMemory(
    request: RequestOf<"profiles:save-memory">,
  ): Promise<ResponseOf<"profiles:save-memory">>;
}

const unavailableProfiles: ProfileManagerActions = new Proxy(
  {},
  {
    get: () => () => Promise.reject(new Error("Profile Manager unavailable")),
  },
) as ProfileManagerActions;

const unavailableContext: DesktopEntityContextApi = {
  getMetricCapture: async () => {
    throw new Error("App-session context storage is unavailable");
  },
  listMetricChunks: async () => {
    throw new Error("App-session context storage is unavailable");
  },
  list: async () => {
    throw new Error("App-session context storage is unavailable");
  },
  get: async () => {
    throw new Error("App-session context storage is unavailable");
  },
};

export function createIpcHandlers(
  service: DesktopService,
  diagnostics: DiagnosticsActions,
  profiles: ProfileManagerActions = unavailableProfiles,
  context: DesktopEntityContextApi = unavailableContext,
): IpcHandlers {
  return {
    "listening:list": (request) => service.listListeningJobs(request),
    "ableton:inspect-session-listening-source": (request) =>
      service.inspectSessionListeningSource(request),
    "ableton:inspect-arrangement-listening-source": (request) =>
      service.inspectArrangementListeningSource(request),
    "ableton:inspect-recording": () => service.inspectRecording(),
    "ableton:inspect-session-listening-preflight": (request) =>
      service.inspectSessionListeningPreflight(request),
    "entity-context:list": (request) => context.list(request),
    "entity-context:get": (request) => context.get(request),
    "entity-context:get-metric-capture": (request) =>
      context.getMetricCapture(request),
    "entity-context:list-metric-chunks": (request) =>
      context.listMetricChunks(request),
    "app:lifecycle": async () => ({
      state: await service.getLifecycleState(),
    }),
    "agent:send": (request) => service.send(request.message, request.context),
    "agent:cancel": () => service.cancel(),
    "agent:create-session": async () => ({
      sessionId: await service.createSession(),
    }),
    "agent:sessions": () => service.getSessions(),
    "agent:resume-session": async ({ sessionId }) => {
      await service.resumeSession(sessionId);
      return { resumed: true };
    },
    "agent:close-session": async () => {
      await service.closeSession();
      return { closed: true };
    },
    "agents:catalog": () => service.getAgentCatalog(),
    "agents:refresh": () => service.refreshAgentCatalog(),
    "agents:save-definition": (request) =>
      profiles.saveAgentDefinition(request),
    "agents:create-definition": (request) =>
      profiles.createAgentDefinition(request),
    "skills:read": (request) => profiles.readSkill(request),
    "skills:create": (request) => profiles.createSkill(request),
    "skills:save": (request) => profiles.saveSkill(request),
    "agents:active": () => service.listActiveAgents(),
    "agents:models": () => service.listAgentModels(),
    "agents:auth-status": () => service.getCopilotAuthStatus(),
    "agents:auth-refresh": () => service.refreshCopilotAuthentication(),
    "agents:create": ({ definitionName }) =>
      service.createActiveAgent(definitionName),
    "agents:rename": ({ instanceId, label }) =>
      service.renameActiveAgent(instanceId, label),
    "agents:configure": ({ instanceId, overrides }) =>
      service.configureActiveAgent(instanceId, overrides),
    "agents:reset": ({ instanceId }) => service.resetActiveAgent(instanceId),
    "agents:select": ({ instanceId }) => service.selectActiveAgent(instanceId),
    "agents:set-conversation-settings": ({ instanceId, settings }) =>
      service.setActiveAgentConversationSettings(instanceId, settings),
    "agents:set-auto-approval": ({ target, enabled }) =>
      service.setAutoApproval(target, enabled),
    "agents:set-memory-auto-approval": ({ target, enabled }) =>
      service.setMemoryAutoApproval(target, enabled),
    "agents:deactivate": async ({ instanceId }) => {
      await service.deactivateActiveAgent(instanceId);
      return { deactivated: true };
    },
    "agents:history": ({ instanceId }) =>
      service.hydrateActiveAgentHistory(instanceId),
    "agents:current-model": ({ instanceId }) =>
      service.getActiveAgentModel(instanceId),
    "agents:send": ({
      instanceId,
      message,
      context,
      agentMode,
      targetModel,
      deliveryMode,
    }) =>
      service.sendToActiveAgent(
        instanceId,
        message,
        context,
        agentMode ?? "interactive",
        targetModel,
        deliveryMode,
      ),
    "agents:stage-model": async ({ instanceId, sdkSessionId, model }) => {
      service.stageChatModel(instanceId, sdkSessionId, model);
      return true as const;
    },
    "agents:set-mode": ({ instanceId, mode }) =>
      service.setActiveAgentMode(instanceId, mode),
    "agents:resolve-plan": async ({
      instanceId,
      requestId,
      approved,
      planRevision,
      selectedAction,
      feedback,
    }) => ({
      resolved: await service.resolveActiveAgentPlan(instanceId, {
        requestId,
        approved,
        ...(planRevision === undefined ? {} : { planRevision }),
        ...(selectedAction === undefined ? {} : { selectedAction }),
        ...(feedback === undefined ? {} : { feedback }),
      }),
    }),
    "agents:resolve-artifact-review": ({
      instanceId,
      requestId,
      revision,
      decision,
      feedback,
      targets,
    }) =>
      service.resolveActiveAgentArtifactReview(instanceId, {
        requestId,
        revision,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
        ...(targets === undefined ? {} : { targets }),
      }),
    "agents:read-plan": ({ instanceId }) =>
      service.readActiveAgentPlan(instanceId),
    "agents:write-plan": ({ instanceId, content, expectedRevision }) =>
      service.writeActiveAgentPlan(instanceId, {
        content,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      }),
    "agents:resolve-elicitation": async ({
      instanceId,
      requestId,
      action,
      content,
    }) => ({
      resolved: await service.resolveActiveAgentElicitation(instanceId, {
        requestId,
        action,
        ...(content === undefined ? {} : { content }),
      }),
    }),
    "agents:invoke-skill": ({
      instanceId,
      skillName,
      request,
      context,
      agentMode,
      targetModel,
    }) =>
      service.invokeActiveAgentSkill(
        instanceId,
        skillName,
        request,
        context,
        agentMode ?? "interactive",
        ...(targetModel ? [targetModel] : []),
      ),
    "agents:cancel": ({ instanceId, sessionId, trace }) =>
      sessionId === undefined
        ? service.cancelActiveAgent(instanceId)
        : service.cancelActiveAgent(instanceId, {
            sessionId,
            ...(trace === undefined ? {} : { trace }),
          }),
    "profiles:get": ({ selectedProfile }) => profiles.get(selectedProfile),
    "profiles:status": () => profiles.status(),
    "profiles:create": (request) => profiles.create(request),
    "profiles:rename": (request) => profiles.rename(request),
    "profiles:delete": (request) => profiles.delete(request),
    "profiles:switch": async (request) => {
      await profiles.switch(request);
      return { switching: true };
    },
    "profiles:copy-artifact": (request) => profiles.copyArtifact(request),
    "profiles:move-artifact": (request) => profiles.moveArtifact(request),
    "profiles:rename-artifact": (request) => profiles.renameArtifact(request),
    "profiles:delete-artifact": (request) => profiles.deleteArtifact(request),
    "profiles:set-artifact-disabled": (request) =>
      profiles.setArtifactDisabled(request),
    "profiles:read-memory": (request) => profiles.readMemory(request),
    "profiles:save-memory": (request) => profiles.saveMemory(request),
    "ableton:connect": () => service.connect(),
    "ableton:status": () => service.getStatus(),
    "ableton:capabilities": () => service.getCapabilities(),
    "ableton:snapshot": ({ purpose }) => service.getSnapshot(purpose),
    "diagnostics:get": async () =>
      diagnostics.getReport(await service.getDiagnostics()),
    "diagnostics:reveal-log": async () => {
      await diagnostics.revealLog();
      return { revealed: true };
    },
    "diagnostics:export-support-bundle": async () =>
      diagnostics.exportSupportBundle(await service.getDiagnostics()),
    "diagnostics:copy-summary": async () => {
      await diagnostics.copySummary(await service.getDiagnostics());
      return { copied: true };
    },
    "approvals:resolve": async ({ id, decision }) => ({
      resolved: await service.resolveApproval(id, decision),
    }),
    "preferences:get": () => service.getPreferences(),
    "preferences:set": (request) => service.setPreferences(request),
    "project:set-context": async ({ context }) => {
      await service.setContext(context);
      return { updated: true };
    },
    "live-set:resolve-transition": async ({ token, decision }) => ({
      session: await service.resolveLiveSetTransition(token, decision),
    }),
    "plan:update": async ({ sections }) => {
      await service.updatePlan(sections);
      return { updated: true };
    },
    "operation:retry": async ({ id }) => ({
      accepted: await service.retryOperation(id),
    }),
    "operation:undo": async ({ id }) => ({
      accepted: await service.undoOperation(id),
    }),
    "outputs:list": () => service.listOutputs(),
    "outputs:assign": ({ agentInstanceId, producerId }) =>
      service.assignOutput(agentInstanceId, producerId),
    "outputs:unassign": async ({ agentInstanceId, producerId }) => ({
      removed: await service.unassignOutput(agentInstanceId, producerId),
    }),
    "outputs:set-enabled": ({ agentInstanceId, producerId, enabled }) =>
      service.setOutputEnabled(agentInstanceId, producerId, enabled),
    "outputs:set-delivery-mode": ({
      agentInstanceId,
      producerId,
      deliveryMode,
    }) =>
      service.setOutputDeliveryMode(agentInstanceId, producerId, deliveryMode),
    "outputs:set-usage-instruction": ({
      agentInstanceId,
      producerId,
      usageInstruction,
    }) =>
      service.setOutputUsageInstruction(
        agentInstanceId,
        producerId,
        usageInstruction,
      ),
    "outputs:set-processing-policies": ({
      agentInstanceId,
      producerId,
      processingPolicyIds,
    }) =>
      service.setOutputProcessingPolicies(
        agentInstanceId,
        producerId,
        processingPolicyIds,
      ),
    "events:list": () => service.listLiveEvents(),
    "events:inspect-selection": () => service.inspectLiveEventSelection(),
    "events:create": ({ definition }) => service.createLiveEvent(definition),
    "events:update": ({ eventId, definition }) =>
      service.updateLiveEvent(eventId, definition),
    "events:enable": ({ eventId }) =>
      service.setLiveEventEnabled(eventId, true),
    "events:disable": ({ eventId }) =>
      service.setLiveEventEnabled(eventId, false),
    "events:delete": async ({ eventId }) => ({
      removed: await service.deleteLiveEvent(eventId),
    }),
    "events:preview-project-context": async (request) =>
      service.previewProjectContext(request),
    "events:schedule": async (request) => {
      await service.scheduleMessage(request);
      return { saved: true };
    },
    "events:assign-listener": ({ agentInstanceId, eventId, ...settings }) =>
      service.assignLiveEventListener(agentInstanceId, eventId, settings),
    "events:unassign-listener": async ({ agentInstanceId, eventId }) => ({
      removed: await service.unassignLiveEventListener(
        agentInstanceId,
        eventId,
      ),
    }),
    "events:update-listener": ({ agentInstanceId, eventId, ...settings }) =>
      service.updateLiveEventListener(agentInstanceId, eventId, settings),
    "monitors:inspect": (target) => service.inspectMonitor(target),
    "monitors:refresh": () => service.refreshMonitors(),
    "monitors:arm": ({ listenerIds }) => service.armMonitors(listenerIds),
    "events:decision-models": (request) => service.decisionModels(request),
    "events:record-decisions": ({ sessionId, active }) =>
      service.recordDecisions(sessionId, active),
    "events:decision": ({ agentInstanceId, operation }) =>
      service.decision(agentInstanceId, operation),
    "monitors:disarm": ({ listenerIds }) => service.disarmMonitors(listenerIds),
    "monitors:add": ({ trackReference }) => service.addMonitor(trackReference),
    "event-history:search": (request) => service.searchEventHistory(request),
    "event-history:agent": (request) => service.readAgentHistory(request),
    "event-history:trace": ({ traceId, cursor, limit, order }) =>
      service.getEventTrace(traceId, {
        limit,
        order,
        ...(cursor === undefined ? {} : { cursor }),
      }),
    "event-history:configurations": (request) =>
      service.getAgentConfigurationSnapshots(request),
    "event-history:health": () => service.getEventJournalHealth(),
    "event-history:get-retention": () => service.getEventRetention(),
    "event-history:set-retention": (request) =>
      service.setEventRetention(request),
    "event-history:prune": () => service.pruneEventHistory(),
    "event-history:delete-trace": async ({ traceId }) => ({
      deletedEvents: await service.deleteEventTrace(traceId),
    }),
    "event-history:clear": () => service.clearEventHistory(),
  };
}

export function registerIpc(
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">,
  service: DesktopService,
  diagnostics: DiagnosticsActions,
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean,
  logger?: Logger,
  profiles: ProfileManagerActions = unavailableProfiles,
  context: DesktopEntityContextApi = unavailableContext,
): () => void {
  const handlers = createIpcHandlers(service, diagnostics, profiles, context);
  const channels = Object.keys(ipcSchemas) as IpcChannel[];
  for (const channel of channels) {
    ipcMain.handle(channel, async (event, payload: unknown) => {
      if (!isTrustedSender(event)) {
        throw new Error("Untrusted IPC sender");
      }
      const invocationId = `${Date.now()}-${++nextInvocationId}`;
      const startedAt = Date.now();
      logger?.debug("Desktop IPC started", {
        invocationId,
        channel,
        payload,
      });
      try {
        const request = ipcSchemas[channel].request.parse(payload);
        const response: unknown = await handlers[channel](request as never);
        const parsed = ipcSchemas[channel].response.parse(response);
        logger?.debug("Desktop IPC completed", {
          invocationId,
          channel,
          response: parsed,
          durationMs: Date.now() - startedAt,
        });
        return parsed;
      } catch (error) {
        logger?.error("Desktop IPC failed", {
          invocationId,
          channel,
          payload,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  }
  return () => channels.forEach((channel) => ipcMain.removeHandler(channel));
}

export function forwardEvent(
  target: Pick<WebContents, "send" | "isDestroyed">,
  event: DesktopAppEvent,
): void {
  if (!target.isDestroyed())
    target.send(eventChannel, appEventSchema.parse(event));
}
