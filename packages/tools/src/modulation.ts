import type {
  DeviceParameterSummary,
  SetDeviceParameterParams,
} from "@ableton-agent/protocol";
import type { AbletonToolServices } from "./index.js";
import {
  lfoRateHz,
  lfoRateMaxHz,
  lfoRatePosition,
} from "@ableton-agent/shared";
import { lfoWaveforms } from "./grouped-tool-schemas.js";
import type {
  ModulationParams,
  ModulationResult,
  ModulationSettings,
} from "./grouped-tool-schemas.js";

type ParameterIdentity = Omit<SetDeviceParameterParams, "normalizedValue">;

/** Re-read the exact destination before binding; a Live path alone is positional. */
export async function prepareModulationTarget(
  live: Pick<AbletonToolServices, "inspectDeviceParameters">,
  target: ParameterIdentity,
  range: { low: number; high: number },
) {
  const { low, high } = range;
  if (!(low >= 0 && low < high && high <= 1))
    throw new Error("Modulation range must satisfy 0 <= low < high <= 1");
  const {
    parameterIndex,
    expectedParameterReference,
    expectedParameterName,
    ...deviceTarget
  } = target;
  const { device, parameters } = await live.inspectDeviceParameters({
    ...deviceTarget,
    offset: parameterIndex,
    limit: 1,
  });
  const [parameter] = parameters;
  if (
    device.trackReference !== target.expectedReference ||
    device.reference !== target.expectedDeviceReference ||
    device.index !== target.deviceIndex ||
    device.name !== target.expectedDeviceName ||
    !parameter ||
    parameter.deviceReference !== device.reference ||
    parameter.index !== parameterIndex ||
    parameter.reference !== expectedParameterReference ||
    parameter.name !== expectedParameterName
  )
    throw new Error("Modulation target changed; inspect the device again");
  if (
    !parameter.isEnabled ||
    parameter.isQuantized ||
    parameter.min >= parameter.max
  )
    throw new Error("Modulation requires an enabled continuous parameter");
  // These are Live's native parameter units, not necessarily its displayed units (e.g. kHz).
  const span = parameter.max - parameter.min;
  return {
    parameter,
    nativeRange: {
      low: parameter.min + low * span,
      high: parameter.min + high * span,
    },
  };
}

type Port = Pick<
  AbletonToolServices,
  "inspectDevices" | "inspectDeviceParameters" | "setDeviceParameter"
>;

export async function runModulation(
  live: Port,
  request: ModulationParams,
): Promise<ModulationResult> {
  const {
    kind,
    index,
    expectedName,
    expectedReference,
    deviceIndex,
    expectedDeviceName,
    expectedDeviceReference,
  } = request;
  const track = {
    ...(kind === undefined ? {} : { kind }),
    ...(index === undefined ? {} : { index }),
    expectedName,
    expectedReference,
  };
  const source = {
    ...track,
    deviceIndex,
    expectedDeviceName,
    expectedDeviceReference,
  };
  const read = async () => {
    const page = await live.inspectDeviceParameters({
      ...source,
      offset: 0,
      limit: 64,
    });
    if (
      page.device.className !== "MxDeviceAudioEffect" ||
      page.device.reference !== expectedDeviceReference
    )
      throw new Error("Expected the inspected Signature LFO audio effect");
    const get = (name: string) => {
      const matches = page.parameters.filter((p) => p.name === name);
      if (matches.length !== 1)
        throw new Error(
          `Not a Signature LFO: missing or ambiguous control '${name}'`,
        );
      return matches[0]!;
    };
    get("Signature LFO Command");
    return get;
  };
  let get = await read();
  const write = async (name: string, value: number) => {
    const p = get(name);
    if (p.value === value) return;
    if (!(p.min <= value && value <= p.max && p.min < p.max))
      throw new Error(`Value outside ${name} range: ${value}`);
    await live.setDeviceParameter({
      ...source,
      parameterIndex: p.index,
      expectedParameterReference: p.reference,
      expectedParameterName: p.name,
      normalizedValue: (value - p.min) / (p.max - p.min),
    });
  };
  const send = async (token: number) => {
    await write("Signature LFO Command", token);
    const deadline = Date.now() + 4000;
    do {
      get = await read();
      const ack = get("Signature LFO Ack").value;
      if (ack === token) return;
      if (ack === -token)
        throw new Error(
          "Signature LFO rejected the command; inspect the target again",
        );
      await new Promise((resolve) => setTimeout(resolve, 80));
    } while (Date.now() < deadline);
    throw new Error(
      "Signature LFO did not confirm the command; inspect before retrying",
    );
  };
  const bound = () => get("Bound Device").value;
  const resolveBound = async () => {
    const position = bound();
    if (position === -1) return null;
    if (position < 0)
      throw new Error(
        "Signature LFO has a binding outside the source track or is not ready",
      );
    const [device] = (
      await live.inspectDevices({ ...track, offset: position, limit: 1 })
    ).devices;
    if (!device || device.index !== position)
      throw new Error("Mapped device moved during inspection");
    const i = get("Bound Parameter").value;
    const identity = {
      ...track,
      deviceIndex: device.index,
      expectedDeviceName: device.name,
      expectedDeviceReference: device.reference,
    };
    const page = await live.inspectDeviceParameters({
      ...identity,
      offset: i,
      limit: 1,
    });
    const parameter: DeviceParameterSummary | undefined = page.parameters[0];
    if (
      !parameter ||
      parameter.index !== i ||
      parameter.deviceReference !== device.reference
    )
      throw new Error("Mapped parameter moved during inspection");
    if (parameter.isEnabled)
      throw new Error("Live has not disabled the reported modulation target");
    return { device, parameter, identity };
  };
  const base =
    ((Math.floor(get("Signature LFO Command").value / 4) % 8190) + 1) * 4;
  if (request.action === "map-modulation") {
    if (bound() !== -1)
      throw new Error("Unmap the existing assignment before mapping this LFO");
    if (
      source.expectedDeviceReference === request.target.expectedDeviceReference
    )
      throw new Error("Signature LFO cannot target itself");
    const target = { ...track, ...request.target };
    await prepareModulationTarget(live, target, request.settings);
    await write("Target Device", target.deviceIndex);
    await write("Target Parameter", target.parameterIndex);
    await write("Shape", lfoWaveforms.indexOf(request.settings.waveform));
    await write("Depth", request.settings.depth ?? 100);
    await write("Offset", request.settings.offset ?? 0);
    await write("Phase", request.settings.phase ?? 0);
    await write("Jitter", request.settings.jitter ?? 0);
    await write("Smooth", request.settings.smooth ?? 0);
    const clock = request.settings.clock;
    await write("Sync", clock.mode === "sync" ? 1 : 0);
    await write(
      clock.mode === "sync" ? "Beats" : "Rate Hz",
      clock.mode === "sync"
        ? clock.beats
        : lfoRateMaxHz * lfoRatePosition(clock.hz),
    );
    await write("Low", request.settings.low * 100);
    await write("High", request.settings.high * 100);
    await send(base + 1);
    // The device has captured a Max ID but has not bound it. Check the bridge
    // identity again so a reorder during preparation cannot select a sibling.
    await prepareModulationTarget(live, target, request.settings);
    await send(base + 2);
  } else if (request.action === "unmap-modulation") {
    const previous = await resolveBound();
    await send(base + 3);
    if (bound() !== -1)
      throw new Error("Signature LFO did not release its target");
    if (previous) {
      const {
        parameters: [released],
      } = await live.inspectDeviceParameters({
        ...previous.identity,
        offset: previous.parameter.index,
        limit: 1,
      });
      if (
        released?.reference !== previous.parameter.reference ||
        !released.isEnabled
      )
        throw new Error(
          "Live did not return control of the original parameter",
        );
    }
  }
  const waveform = lfoWaveforms[get("Shape").value];
  if (!waveform) throw new Error("Signature LFO reported an unknown shape");
  const settings: ModulationSettings = {
    waveform,
    depth: get("Depth").value,
    offset: get("Offset").value,
    phase: get("Phase").value,
    jitter: get("Jitter").value,
    smooth: get("Smooth").value,
    clock: get("Sync").value
      ? { mode: "sync", beats: get("Beats").value }
      : { mode: "free", hz: lfoRateHz(get("Rate Hz").normalizedValue) },
    low: get("Low").value / 100,
    high: get("High").value / 100,
  };
  const binding = await resolveBound();
  let target = null;
  if (binding) {
    const { device, parameter: p } = binding;
    target = {
      deviceIndex: device.index,
      deviceName: device.name,
      deviceReference: device.reference,
      parameterIndex: p.index,
      parameterName: p.name,
      parameterReference: p.reference,
    };
  }
  if (
    request.action === "map-modulation" &&
    (target?.parameterReference !== request.target.expectedParameterReference ||
      target?.deviceReference !== request.target.expectedDeviceReference)
  )
    throw new Error("Live did not confirm the requested modulation target");
  return { mapped: target !== null, target, settings };
}
