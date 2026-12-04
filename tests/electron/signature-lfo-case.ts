import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { AbletonBridgeService } from "@ableton-agent/bridge";
import type { DeviceSummary } from "@ableton-agent/protocol";
import {
  browserItemIdentity,
  devicesMapModulationParamsSchema,
} from "@ableton-agent/tools";
import { runModulation } from "../../packages/tools/src/modulation.js";
import {
  ScopedApprovalPolicy,
  type ApprovalOwner,
  type ScopedApproval,
} from "./acceptance-approvals.js";

function only<T>(items: readonly T[], label: string): T {
  assert.equal(items.length, 1, `Expected one ${label}; found ${items.length}`);
  return items[0]!;
}

type Track = {
  kind?: "regular" | "master";
  index?: number;
  expectedName: string;
  expectedReference: string;
};
export async function masterLocation(
  live: AbletonBridgeService,
): Promise<Track> {
  const result = await live.executeTracksOperation({
    action: "list",
    trackKind: "master",
    offset: 0,
    limit: 1,
  });
  assert.equal(result.action, "list");
  const master = only(result.tracks, "Master");
  return {
    kind: "master",
    expectedName: master.name,
    expectedReference: master.reference,
  };
}
export async function setupRedux(live: AbletonBridgeService) {
  const session = await live.inspectSession();
  assert.equal(session.isPlaying, false);
  const audio = only(
    session.tracks.filter(
      (t) => t.name === "audio-track" && t.kind === "audio",
    ),
    "audio-track",
  );
  const track = {
    index: audio.index,
    expectedName: audio.name,
    expectedReference: audio.reference,
  };
  const inventory = async () =>
    (await live.inspectDevices({ ...track, offset: 0, limit: 128 })).devices;
  const original = only(await inventory(), "staged effect on audio-track");
  assert.equal(original.className, "MxDeviceAudioEffect");
  assert.equal(original.name, "Signature LFO");
  const target = await loadRedux(live, track);
  const source = await sourceOn(live, track, original.reference);
  assert.equal(
    (await runModulation(live, { ...source, action: "inspect-modulation" }))
      .mapped,
    false,
  );
  return { source, target };
}
export async function loadRedux(live: AbletonBridgeService, track: Track) {
  const result = await live.searchBrowser({
    roots: ["audio_effects"],
    query: "Redux",
    maxNodes: 256,
    maxResults: 32,
    maxDepth: 6,
    maxDurationMs: 250,
  });
  const item = only(
    result.items.filter(
      (i) =>
        i.name === "Redux" && i.isDevice && i.isBuiltInDevice && i.isLoadable,
    ),
    "built-in Redux",
  );
  await live.loadBrowserItem({
    ...track,
    ...browserItemIdentity(item),
  });
  const devices = (
    await live.inspectDevices({ ...track, offset: 0, limit: 128 })
  ).devices;
  const redux = only(
    devices.filter((d) => d.className === "Redux2"),
    "top-level Redux",
  );
  const device = {
    deviceIndex: redux.index,
    expectedDeviceName: redux.name,
    expectedDeviceReference: redux.reference,
  };
  const page = await live.inspectDeviceParameters({
    ...track,
    ...device,
    offset: 0,
    limit: 128,
  });
  const rate = only(
    page.parameters.filter(
      (p) => p.name === "Sample Rate" && p.isEnabled && !p.isQuantized,
    ),
    "continuous Redux Sample Rate",
  );
  const target = {
    ...device,
    parameterIndex: rate.index,
    expectedParameterName: rate.name,
    expectedParameterReference: rate.reference,
  };
  return target;
}
export const sourceIdentity = (
  track: Track,
  lfo: Pick<DeviceSummary, "name" | "index" | "reference">,
) => ({
  ...track,
  deviceIndex: lfo.index,
  expectedDeviceName: lfo.name,
  expectedDeviceReference: lfo.reference,
});
export async function sourceOn(
  live: AbletonBridgeService,
  track: Track,
  reference?: string,
) {
  const page = await live.inspectDevices({ ...track, offset: 0, limit: 128 });
  const lfo = only(
    page.devices.filter(
      (d) =>
        d.name === "Signature LFO" && d.className === "MxDeviceAudioEffect",
    ),
    "Signature LFO",
  );
  if (reference) assert.equal(lfo.reference, reference);
  return sourceIdentity(track, lfo);
}

type Mapping = Awaited<ReturnType<typeof setupRedux>>;

/** Rate, depth and clock are musical choices. Authority covers only one exact binding. */
export function mapApproval({ source, target }: Mapping) {
  const policy = new ScopedApprovalPolicy([
    {
      tool: "ableton_devices",
      action: "map-modulation",
      risk: "medium",
      maxUses: 1,
      arguments: {
        ...source,
        kind: source.kind ?? "regular",
        action: "map-modulation",
        ...Object.fromEntries(
          Object.entries(target).map(([k, v]) => [`target.${k}`, v]),
        ),
      },
    },
  ]);
  return (request: ScopedApproval, owner: ApprovalOwner) => {
    const parsed = devicesMapModulationParamsSchema.safeParse(
      request.arguments,
    );
    if (!parsed.success) return false;
    const { settings, kind = "regular", ...identity } = parsed.data;
    return (
      policy.decide({ ...request, arguments: { ...identity, kind } }, owner) &&
      settings
    );
  };
}

export async function readMovement(
  live: AbletonBridgeService,
  { source, target }: Mapping,
) {
  const binding = await runModulation(live, {
    ...source,
    action: "inspect-modulation",
  });
  assert.equal(binding.mapped, true);
  assert.equal(binding.target?.deviceReference, target.expectedDeviceReference);
  assert.equal(
    binding.target?.parameterReference,
    target.expectedParameterReference,
  );
  const samples: number[] = [];
  for (let n = 0; n < 16; ++n) {
    await delay(137);
    const page = await live.inspectDeviceParameters({
      ...(source.kind === undefined ? {} : { kind: source.kind }),
      ...(source.index === undefined ? {} : { index: source.index }),
      expectedReference: source.expectedReference,
      expectedName: source.expectedName,
      deviceIndex: target.deviceIndex,
      expectedDeviceReference: target.expectedDeviceReference,
      expectedDeviceName: target.expectedDeviceName,
      offset: target.parameterIndex,
      limit: 1,
    });
    const p = only(page.parameters, "mapped parameter");
    assert.equal(p.reference, target.expectedParameterReference);
    assert.ok(
      p.normalizedValue >= binding.settings.low - 0.001 &&
        p.normalizedValue <= binding.settings.high + 0.001,
      "Redux moved outside mapped range",
    );
    samples.push(p.normalizedValue);
  }
  assert.ok(
    new Set(samples).size > 1,
    `Redux did not move without Desktop: ${samples.join(", ")}`,
  );
  return { binding, samples };
}
