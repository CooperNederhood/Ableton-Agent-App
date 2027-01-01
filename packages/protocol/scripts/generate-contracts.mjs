import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { format } from "prettier";
import { z } from "zod";

import { commandCatalog } from "../src/catalog.ts";
import { PROTOCOL_VERSION } from "../src/constants.ts";
import {
  eventEnvelopeSchema,
  playbackClockEnvelopeSchema,
  failureResponseEnvelopeSchema,
  liveEventInvalidatedEnvelopeSchema,
  liveEventOccurredEnvelopeSchema,
  liveSetSaveObservedEnvelopeSchema,
  messageEnvelopeSchema,
  protocolErrorCodeSchema,
  requestEnvelopeSchema,
  successResponseEnvelopeSchema,
} from "../src/schemas.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const contractsDirectory = join(packageRoot, "contracts");
const requestId = "00000000-0000-4000-8000-000000000001";

function sampleFromSchema(schema) {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  if (schema.anyOf !== undefined) {
    const candidate =
      schema.anyOf.find((entry) => entry.type !== "null") ?? schema.anyOf[0];
    return sampleFromSchema(candidate);
  }
  if (schema.oneOf !== undefined) return sampleFromSchema(schema.oneOf[0]);
  if (schema.allOf !== undefined) {
    return Object.assign(
      {},
      ...schema.allOf.map((entry) => sampleFromSchema(entry)),
    );
  }
  switch (schema.type) {
    case "object": {
      const propertyNames = Object.keys(schema.properties ?? {});
      const required = schema.required ?? [];
      const firstOptional = propertyNames.find(
        (name) => !required.includes(name),
      );
      const selected =
        firstOptional === undefined ? required : [...required, firstOptional];
      return Object.fromEntries(
        selected.map((name) => [
          name,
          sampleFromSchema(schema.properties[name]),
        ]),
      );
    }
    case "array": {
      const length = schema.minItems ?? 0;
      return Array.from({ length }, () => sampleFromSchema(schema.items));
    }
    case "string":
      if (schema.format === "uuid")
        return "00000000-0000-4000-8000-000000000099";
      if (schema.format === "date-time") return "2000-01-01T00:00:00Z";
      if (schema.format === "uri") return "ableton://fixture";
      if (schema.pattern?.startsWith("^live-event"))
        return "live-event.00000000-0000-4000-8000-000000000099";
      if (schema.pattern === "^[a-f0-9]{64}$") return "a".repeat(64);
      if (schema.pattern?.startsWith("^live_set")) {
        return schema.pattern.includes("devices")
          ? "live_set tracks 0 devices 0"
          : "live_set tracks 0";
      }
      return "x".repeat(Math.max(1, schema.minLength ?? 0));
    case "integer":
    case "number": {
      const minimum =
        schema.minimum ??
        (schema.exclusiveMinimum === undefined
          ? 0
          : schema.exclusiveMinimum + 1);
      return schema.maximum === undefined
        ? minimum
        : Math.min(minimum, schema.maximum);
    }
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      throw new Error(
        `Cannot generate fixture for schema ${JSON.stringify(schema)}`,
      );
  }
}

function sampleCommandParams(name, schema) {
  const sample = sampleFromSchema(z.toJSONSchema(schema));
  if (name === "clips.launch") sample.jam.targetBeat = 4;
  if (name === "devices.inspect") sample.includeInstrumentTree = true;
  if (name === "listening.inspect_arrangement_source") sample.range.endBeat = 1;
  if (name === "special_devices.set_simpler_markers") {
    sample.end = 1;
  }
  if (name === "session_automation.write_ramp") sample.endTime = 1;
  if (name === "arrangement_automation.write_ramp") sample.endBeat = 1;

  if (name === "listening.inspect_context") {
    sample.range.endBeat = 1;
    sample.listeners[0].expectedClassName = "MxDeviceAudioEffect";
  }
  if (
    name === "listening.start_playback" ||
    name === "listening.position_playback"
  ) {
    sample.range.endBeat = 1;
    sample.listeners[0].expectedClassName = "MxDeviceAudioEffect";
  }
  if (name === "listening.prepare_session_pass") {
    sample.listener.expectedClassName = "MxDeviceAudioEffect";
  }
  if (name === "listening.release_session_pass") {
    sample.reason = "cancelled";
  }
  return sample;
}

function sampleCommandResult(name, schema) {
  const sample = sampleFromSchema(z.toJSONSchema(schema));
  if (name === "listening.inspect_arrangement_source") {
    sample.range.endBeat = 1;
    delete sample.instrumentChain;
    for (const clip of sample.clips) clip.endBeat = 1;
  }
  if (name === "devices.inspect") {
    sample.instrumentTree[0].path = "0";
    sample.devices = [sample.instrumentTree[0].device];
    sample.total = 1;
  }
  if (name === "listening.stop_playback") sample.stopped = true;
  if (name === "listening.inspect_context") {
    for (const listener of sample.listeners) {
      listener.canonicalPath = "live_set tracks 0 devices 0";
      listener.binding.expectedClassName = "MxDeviceAudioEffect";
    }
  }
  if (
    [
      "listening.prepare_session_pass",
      "listening.launch_session_pass",
      "listening.inspect_session_pass",
      "listening.release_session_pass",
    ].includes(name)
  ) {
    const playing =
      name === "listening.launch_session_pass" ||
      name === "listening.inspect_session_pass";
    const clipReference = "00000000-0000-4000-8000-000000000099";
    sample.status = playing
      ? "playing"
      : name === "listening.release_session_pass"
        ? "cancelled"
        : "prepared";
    sample.mutationState = playing ? "observed-playing" : "not-attempted";
    sample.reason = null;
    sample.sourceEpoch = playing
      ? { startTimeBeats: 0, clipReference, observedGlobalBeat: 0 }
      : null;
    sample.lastObservedSource = {
      transportPlaying: playing,
      globalBeat: 0,
      startTimeBeats: 0,
      playingPosition: 0,
      targetPlaying: playing,
      targetTriggered: false,
      targetRecording: false,
      playingSlotIndex: playing ? 0 : -1,
      firedSlotIndex: -1,
      selectedClipReference: playing ? clipReference : null,
    };
    sample.followActionState = "unknown";
    sample.limitations = [
      "Source monitoring is message-rate only; Clip.start_time is polled, not subscribed; changes between observations may be missed.",
      "Follow-action state is unknown, not independently known disabled.",
    ];
    sample.expiresInMs = 40_000;
  }
  return sample;
}

const schemaDocument = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  protocolVersion: PROTOCOL_VERSION,
  envelopes: {
    message: z.toJSONSchema(messageEnvelopeSchema),
    request: z.toJSONSchema(requestEnvelopeSchema),
    successResponse: z.toJSONSchema(successResponseEnvelopeSchema),
    failureResponse: z.toJSONSchema(failureResponseEnvelopeSchema),
    event: z.toJSONSchema(eventEnvelopeSchema),
    playbackClock: z.toJSONSchema(playbackClockEnvelopeSchema),
    liveSetSaveObserved: z.toJSONSchema(liveSetSaveObservedEnvelopeSchema),
  },
  commands: Object.fromEntries(
    Object.entries(commandCatalog).map(([name, definition]) => [
      name,
      {
        mutates: definition.mutates,
        timeoutClass: definition.timeoutClass,
        params: z.toJSONSchema(definition.params),
        result: z.toJSONSchema(definition.result),
      },
    ]),
  ),
};

const fixtures = {
  producer: "typescript",
  protocolVersion: PROTOCOL_VERSION,
  messages: [
    requestEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "request",
      requestId,
      command: "system.hello",
      params: {
        authenticationToken: "a".repeat(32),
        supportedProtocolVersions: [PROTOCOL_VERSION],
        appVersion: "0.1.0",
        eventSubscriptions: [],
      },
    }),
    requestEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "request",
      requestId: "00000000-0000-4000-8000-000000000002",
      command: "system.ping",
      params: {},
      projectRevision: 4,
    }),
    successResponseEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "response",
      requestId,
      ok: true,
      result: { selectedProtocolVersion: PROTOCOL_VERSION },
      projectRevision: 4,
      warnings: [],
    }),
    failureResponseEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "response",
      requestId,
      ok: false,
      error: {
        code: "stale_reference",
        message: "The selected track changed",
        retryable: true,
        details: { expectedRevision: 3, actualRevision: 4 },
      },
    }),
    eventEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "live_set.changed",
      sequence: 7,
      payload: { reason: "track_added" },
      projectRevision: 4,
    }),
    playbackClockEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "transport.playback_clock",
      sequence: 5,
      payload: {
        liveSetId: "set-1",
        runId: "run-1",
        sequence: 70,
        playing: true,
        elapsedBars: 16.125,
        songTime: 0.5,
        numerator: 4,
        denominator: 4,
        discontinuity: false,
      },
    }),
    liveEventOccurredEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "live_event.occurred",
      sequence: 8,
      payload: {
        occurrenceId: "00000000-0000-4000-8000-000000000098",
        eventId: "live-event.00000000-0000-4000-8000-000000000099",
        kind: "parameter.value_changed",
        sequence: 8,
        projectRevision: 4,
        observedAt: "2000-01-01T00:00:00Z",
        target: {
          trackReference: "00000000-0000-4000-8000-000000000097",
          track: { name: "Track" },
          deviceReference: "00000000-0000-4000-8000-000000000096",
          parameterReference: "00000000-0000-4000-8000-000000000095",
        },
        previous: {
          normalizedValue: 0.25,
          value: 0.25,
          displayValue: "25%",
        },
        current: {
          normalizedValue: 0.5,
          value: 0.5,
          displayValue: "50%",
        },
        summary: "Parameter changed to 50%",
      },
      projectRevision: 4,
    }),
    liveEventInvalidatedEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "live_event.invalidated",
      sequence: 9,
      payload: {
        eventId: "live-event.00000000-0000-4000-8000-000000000099",
        observedAt: "2000-01-01T00:00:01Z",
        projectRevision: 4,
        reason: "target-deleted",
      },
      projectRevision: 4,
    }),
    liveSetSaveObservedEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event: "live_set.save_observed",
      sequence: 10,
      payload: {
        liveSetId: "saved-live-set",
        liveSetName: "Saved Set",
        saved: true,
        liveProjectId: "saved-project",
        liveProjectName: "Saved Project",
        diagnostics: [],
        observedAt: "2000-01-01T00:00:02Z",
        fileModifiedTimeNs: "1700000000000000000",
        fileSizeBytes: 4096,
        firstSave: true,
      },
      projectRevision: 4,
    }),
  ],
  errors: protocolErrorCodeSchema.options.map((code, index) =>
    failureResponseEnvelopeSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      kind: "response",
      requestId: `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
      ok: false,
      error: {
        code,
        message: `Golden ${code} failure`,
        retryable: [
          "operation_timeout",
          "queue_full",
          "lom_error",
          "internal_error",
        ].includes(code),
        details: { fixture: true },
      },
    }),
  ),
};

const commandFixtures = {
  producer: "typescript",
  protocolVersion: PROTOCOL_VERSION,
  commands: Object.fromEntries(
    Object.entries(commandCatalog).map(([name, definition], index) => {
      const params = definition.params.parse(
        sampleCommandParams(name, definition.params),
      );
      const result = definition.result.parse(
        sampleCommandResult(name, definition.result),
      );
      const commandRequestId = `00000000-0000-4000-8000-${String(index + 1000).padStart(12, "0")}`;
      return [
        name,
        {
          request: requestEnvelopeSchema.parse({
            protocolVersion: PROTOCOL_VERSION,
            kind: "request",
            requestId: commandRequestId,
            command: name,
            params,
          }),
          ...(name === "listening.inspect_context"
            ? {
                canonicalPathRequest: requestEnvelopeSchema.parse({
                  protocolVersion: PROTOCOL_VERSION,
                  kind: "request",
                  requestId: commandRequestId,
                  command: name,
                  params: definition.params.parse({
                    ...params,
                    listeners: [
                      { canonicalPath: "live_set tracks 0 devices 0" },
                    ],
                  }),
                }),
              }
            : {}),
          success: successResponseEnvelopeSchema.parse({
            protocolVersion: PROTOCOL_VERSION,
            kind: "response",
            requestId: commandRequestId,
            ok: true,
            result,
          }),
          failure: failureResponseEnvelopeSchema.parse({
            protocolVersion: PROTOCOL_VERSION,
            kind: "response",
            requestId: commandRequestId,
            ok: false,
            error: {
              code: "lom_error",
              message: `Golden ${name} failure`,
              retryable: true,
            },
          }),
        },
      ];
    }),
  ),
};

const outputs = new Map([
  [
    join(contractsDirectory, "protocol.schema.json"),
    await format(JSON.stringify(schemaDocument), { parser: "json" }),
  ],
  [
    join(contractsDirectory, "typescript-fixtures.json"),
    await format(JSON.stringify(fixtures), { parser: "json" }),
  ],
  [
    join(contractsDirectory, "command-fixtures.json"),
    await format(JSON.stringify(commandFixtures), { parser: "json" }),
  ],
]);

if (process.argv.includes("--check")) {
  for (const [path, expected] of outputs) {
    const actual = await readFile(path, "utf8").catch(() => "");
    if (actual !== expected) {
      throw new Error(
        `${path} is stale; run pnpm --filter @ableton-agent/protocol contracts:generate`,
      );
    }
  }
} else {
  await mkdir(contractsDirectory, { recursive: true });
  await Promise.all(
    [...outputs].map(([path, content]) => writeFile(path, content, "utf8")),
  );
}
