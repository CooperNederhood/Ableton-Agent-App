import type { AbletonService } from "@ableton-agent/ableton-contracts";
import {
  METRIC_CONTINUOUS_LISTENING_CAPABILITY,
  type DeviceSummary,
} from "@ableton-agent/protocol";
import type { ListeningOperationResult } from "@ableton-agent/tools";
import {
  browserItemIdentity,
  findInstalledAudioEffect,
} from "@ableton-agent/tools";

type Placement = Extract<ListeningOperationResult, { action: "add-listener" }>;
type Inventory = Extract<
  ListeningOperationResult,
  { action: "inspect-listeners" }
>;

const DEVICE_NAME = "Machine-Listening-Development";

type BrowserPort = Pick<
  AbletonService,
  | "inspectSession"
  | "inspectDevices"
  | "inspectBrowserRoots"
  | "inspectBrowserChildren"
  | "loadBrowserItem"
  | "moveDevice"
>;

const bundledName = (name: string) =>
  name === DEVICE_NAME || name === `${DEVICE_NAME}.amxd`;

/** Serialize Wiring and agent placement so both see the preceding load, even before Max registers. */
export function createListenerPlacement(ableton: BrowserPort) {
  let tail = Promise.resolve();
  return (
    requested: string | Placement["track"],
    discover: (track: Placement["track"]) => Promise<Inventory>,
    signal?: AbortSignal,
    additional = false,
  ): Promise<Placement> => {
    const place = async (): Promise<Placement> => {
      signal?.throwIfAborted();
      const reference =
        typeof requested === "string" ? requested : requested.expectedReference;
      const { tracks } = await ableton.inspectSession();
      const current = tracks.find((t) => t.reference === reference);
      if (
        !current ||
        (typeof requested !== "string" &&
          (requested.index !== current.index ||
            requested.expectedName !== current.name))
      )
        throw new Error("The requested track changed or is no longer in Live");
      const identity = {
        index: current.index,
        expectedReference: reference,
        expectedName: current.name,
      };
      const track = { kind: "regular" as const, ...identity };
      let inventory = await discover(track);
      const binding = (device: DeviceSummary) =>
        inventory.listeners.find(
          (entry) =>
            entry.trackReference === reference &&
            entry.deviceReference === device.reference,
        );
      const candidates: DeviceSummary[] = [];
      let total = 0;
      let unidentifiedMaxEffect = false;
      for (let offset = 0; ; offset += 128) {
        const page = await ableton.inspectDevices({
          ...identity,
          offset,
          limit: 128,
        });
        total = page.total;
        for (const d of page.devices) {
          if (d.className !== "MxDeviceAudioEffect") continue;
          if (
            binding(d) ||
            bundledName(d.name) ||
            bundledName(d.classDisplayName)
          )
            candidates.push(d);
          else unidentifiedMaxEffect = true;
        }
        if (offset + 128 >= page.total) break;
      }
      if (!additional && candidates.length > 1)
        throw new Error(
          `Multiple Machine Listening devices on ${current.name}: ${candidates.map((d) => d.reference).join(", ")}. Choose an existing listener; none was added.`,
        );
      let device = additional ? undefined : candidates[0];
      const placement = device ? "reused" : "added";
      if (!device) {
        if (total >= 32)
          throw new Error(
            "Cannot add a listener: discovery supports at most 32 devices per track.",
          );
        if (!additional && inventory.truncated && unidentifiedMaxEffect)
          throw new Error(
            "Listener discovery was incomplete and a Max effect on the track could already be the listener. No device was added.",
          );
        const item = await findInstalledAudioEffect(ableton, DEVICE_NAME);
        signal?.throwIfAborted();
        const load = await ableton.loadBrowserItem({
          ...identity,
          ...browserItemIdentity(item),
        });
        device = load.addedDevices[0];
        if (
          !device ||
          load.addedDevices.length !== 1 ||
          device.className !== "MxDeviceAudioEffect" ||
          device.trackReference !== reference
        )
          throw new Error(
            "Browser load did not verify one Machine Listening device on the requested track. Inspect the chain before retrying.",
          );
        const lastIndex = load.after.deviceCount - 1;
        if (device.index !== lastIndex) {
          const moved = await ableton.moveDevice({
            source: {
              kind: "track-device",
              track: identity,
              device: {
                index: device.index,
                expectedReference: device.reference,
                expectedName: device.name,
              },
            },
            destination: {
              kind: "track",
              track: identity,
              deviceIndex: lastIndex,
            },
          });
          device = { ...device, index: moved.after.device.index };
        }
        try {
          inventory = await discover(track);
        } catch {
          signal?.throwIfAborted();
          // Placement is verified. Discovery records its own failure; don't turn it into another load.
          inventory = {
            action: "inspect-listeners",
            listeners: [],
            truncated: true,
          };
        }
      }
      const registered = binding(device);
      return {
        action: "add-listener",
        track,
        placement,
        deviceReference: device.reference,
        deviceIndex: device.index,
        listenerId: registered?.listenerId ?? null,
        ready:
          !!registered &&
          device.enabled !== false &&
          registered.capabilities.includes(
            METRIC_CONTINUOUS_LISTENING_CAPABILITY,
          ) &&
          !registered.limitations.includes("listener_not_idle"),
      };
    };
    const result = tail.then(place);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
