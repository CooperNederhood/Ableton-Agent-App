import { describe, expect, it, vi } from "vitest";
import {
  METRIC_CONTINUOUS_LISTENING_CAPABILITY,
  type BrowserItemSummary,
} from "@ableton-agent/protocol";
import { createListenerPlacement } from "./listener-device.js";

let next = 0;
const uuid = () =>
  `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;

function item(
  name: string,
  path: BrowserItemSummary["path"],
  loadable = false,
): BrowserItemSummary {
  return {
    reference: uuid(),
    root: "user_library",
    path,
    name,
    uri: `query:${name}`,
    isFolder: !loadable,
    isLoadable: loadable,
    isDevice: loadable,
    source: "User Library",
    isBuiltInDevice: false,
  };
}

function fakeLive() {
  const root = item("User Library", []);
  const tree = new Map<string, BrowserItemSummary[]>();
  let parent = root;
  for (const name of [
    "Presets",
    "Audio Effects",
    "Max Audio Effect",
    "Machine-Listening-Development",
  ]) {
    const child = item(name, [...parent.path, { index: 0, name }]);
    tree.set(parent.reference, [item("Other", []), child]);
    parent = child;
  }
  const device = item(
    "Machine-Listening-Development.amxd",
    [...parent.path, { index: 0, name: "Machine-Listening-Development.amxd" }],
    true,
  );
  tree.set(parent.reference, [device]);
  const listener = {
    reference: uuid(),
    trackReference: "track-keys",
    index: 0,
    name: "Machine-Listening-Development",
    className: "MxDeviceAudioEffect",
    classDisplayName: "Max Audio Effect",
    enabled: true,
  };
  const chain: (typeof listener)[] = [];
  type Discover = Parameters<ReturnType<typeof createListenerPlacement>>[1];
  const inventory: Awaited<ReturnType<Discover>> = {
    action: "inspect-listeners",
    listeners: [],
    truncated: false,
  };
  const discover = vi.fn<Discover>(async () => inventory);
  const ableton = {
    inspectSession: vi.fn(async () => ({
      tracks: [{ index: 2, reference: "track-keys", name: "Keys" }],
    })),
    inspectBrowserRoots: vi.fn(async () => ({
      roots: [{ ...item("Sounds", []), root: "sounds" as const }, root],
      cacheLimit: 512,
    })),
    inspectBrowserChildren: vi.fn(
      async ({ expectedItemReference }: { expectedItemReference: string }) => ({
        items: tree.get(expectedItemReference) ?? [],
        hasMore: false,
      }),
    ),
    inspectDevices: vi.fn(async () => ({
      devices: chain,
      total: chain.length,
    })),
    moveDevice: vi.fn(
      async ({ destination }: { destination: { deviceIndex: number } }) => ({
        after: { device: { index: destination.deviceIndex } },
      }),
    ),
    loadBrowserItem: vi.fn(async () => {
      chain.push(listener);
      return { addedDevices: [listener], after: { deviceCount: chain.length } };
    }),
  };
  const place = createListenerPlacement(ableton as never);
  return {
    ableton,
    device,
    chain,
    listener,
    inventory,
    discover,
    add: (
      track: Parameters<typeof place>[0] = "track-keys",
      additional = false,
    ) => place(track, discover, undefined, additional),
  };
}

describe("listener placement", () => {
  it("appends another device only when requested and never returns a sibling's registration", async () => {
    const { chain, add, listener, inventory } = fakeLive();
    const first = { ...listener, reference: uuid() };
    chain.push(first);
    inventory.listeners.push({
      listenerId: "first",
      instanceId: "old",
      trackReference: first.trackReference,
      deviceReference: first.reference,
      displayName: "Tap",
      capabilities: [],
      ready: false,
      limitations: [],
    });
    expect(await add("track-keys", true)).toMatchObject({
      placement: "added",
      deviceReference: listener.reference,
      listenerId: null,
    });
    expect(chain).toHaveLength(2);
  });
  it("does not append beyond discovery's chain bound or duplicate an unresolved Max device", async () => {
    const { add, chain, listener, inventory, ableton } = fakeLive();
    chain.push(
      ...Array.from({ length: 32 }, () => ({ ...listener, className: "Eq8" })),
    );
    await expect(add()).rejects.toThrow("32 devices");
    chain.splice(0, chain.length, { ...listener, name: "Custom tap" });
    inventory.truncated = true;
    await expect(add()).rejects.toThrow("discovery was incomplete");
    expect(ableton.loadBrowserItem).not.toHaveBeenCalled();
  });
  it("walks the User Library and loads the device onto the chosen track", async () => {
    const { ableton, device, add, listener } = fakeLive();
    const [first, repeated] = await Promise.all([add(), add()]);
    expect(first).toMatchObject({
      placement: "added",
      ready: false,
      deviceReference: listener.reference,
    });
    expect(repeated).toMatchObject({
      placement: "reused",
      ready: false,
      deviceReference: listener.reference,
    });
    expect(ableton.loadBrowserItem).toHaveBeenCalledTimes(1);
    expect(ableton.loadBrowserItem).toHaveBeenCalledWith({
      index: 2,
      expectedReference: "track-keys",
      expectedName: "Keys",
      expectedItemReference: device.reference,
      expectedItemRoot: "user_library",
      expectedItemPath: device.path,
      expectedItemName: device.name,
      expectedItemUri: device.uri,
    });
  });

  it("explains how to install the device when it is missing", async () => {
    const { ableton, add } = fakeLive();
    ableton.inspectBrowserChildren.mockResolvedValue({
      items: [],
      hasMore: false,
    });
    await expect(add()).rejects.toThrow(/Install the Ableton integrations/u);
    expect(ableton.loadBrowserItem).not.toHaveBeenCalled();
  });

  it("reuses a renamed registered device by its current track and device binding", async () => {
    const { add, chain, listener, inventory, ableton } = fakeLive();
    chain.push({ ...listener, name: "Listen after EQ" });
    inventory.listeners.push({
      listenerId: "tap",
      instanceId: "instance",
      trackReference: listener.trackReference,
      deviceReference: listener.reference,
      displayName: "Tap",
      capabilities: [METRIC_CONTINUOUS_LISTENING_CAPABILITY],
      ready: false,
      limitations: [],
    });
    expect(await add()).toMatchObject({
      placement: "reused",
      listenerId: "tap",
      ready: true,
    });
    expect(ableton.inspectBrowserRoots).not.toHaveBeenCalled();
  });

  it("reports placed but not ready if registration cannot yet be checked after insertion", async () => {
    const { add, discover, inventory } = fakeLive();
    discover
      .mockResolvedValueOnce(inventory)
      .mockRejectedValueOnce(new Error("Discovery unavailable"));
    expect(await add()).toMatchObject({
      placement: "added",
      ready: false,
      listenerId: null,
    });
  });

  it("moves only the freshly loaded device if the browser inserted before the chain end", async () => {
    const { add, chain, listener, ableton } = fakeLive();
    chain.push({
      ...listener,
      reference: uuid(),
      className: "Eq8",
      name: "EQ Eight",
    });
    expect(await add()).toMatchObject({ placement: "added", deviceIndex: 1 });
    expect(ableton.moveDevice.mock.calls[0]?.[0]).toMatchObject({
      source: { device: { expectedReference: listener.reference } },
      destination: { deviceIndex: 1 },
    });
  });

  it("does not mutate ambiguous or stale targets", async () => {
    const { add, chain, listener, ableton } = fakeLive();
    chain.push(listener, { ...listener, reference: uuid(), index: 1 });
    await expect(add()).rejects.toThrow("Multiple Machine Listening devices");
    await expect(
      add({
        kind: "regular",
        index: 0,
        expectedReference: "track-keys",
        expectedName: "Keys",
      }),
    ).rejects.toThrow("track changed");
    expect(ableton.loadBrowserItem).not.toHaveBeenCalled();
  });
});
