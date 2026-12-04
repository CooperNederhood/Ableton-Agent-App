import { describe, expect, it, vi } from "vitest";
import { lfoRateHz, lfoRatePosition } from "@ableton-agent/shared";
import { prepareModulationTarget } from "./modulation.js";
import { placeSignatureLfo } from "./installed-device.js";
import { modulationSettingsSchema } from "./grouped-tool-schemas.js";

const target = {
  kind: "regular" as const,
  index: 0,
  expectedName: "Drums",
  expectedReference: "track",
  deviceIndex: 1,
  expectedDeviceName: "Redux",
  expectedDeviceReference: "second-redux",
  parameterIndex: 1,
  expectedParameterName: "Sample Rate",
  expectedParameterReference: "second-rate",
};
const page = {
  offset: 1,
  limit: 1,
  total: 3,
  device: {
    trackReference: "track",
    trackIndex: 0,
    index: 1,
    name: "Redux",
    reference: "second-redux",
    className: "Redux2",
    classDisplayName: "Redux",
    enabled: true,
    parameterCount: 3,
    canHaveChains: false,
    canHaveDrumPads: false,
  },
  parameters: [
    {
      deviceReference: "second-redux",
      reference: "second-rate",
      index: 1,
      name: "Sample Rate",
      isQuantized: false,
      isEnabled: true,
      min: 0,
      max: 1,
      value: 1,
      normalizedValue: 1,
      displayValue: "40.0 kHz",
      valueItemCount: 0,
    },
  ],
};
const range = { low: 0.25, high: 0.75 };

it("translates between tool Hz and the stock Live 11 Rate dial in both directions", () => {
  // Display readbacks from a full-range rack macro mapped to stock Freq Rate.
  for (const [position, hz, decimals] of [
    [0, 0, 2],
    [0.125, 0.16, 2],
    [0.25, 0.99, 2],
    [0.5, 6.3, 2],
    [0.75, 18.6, 1],
    [0.9375, 33.7, 1],
    [1, 40, 1],
  ] as const) {
    expect(lfoRateHz(position)).toBeCloseTo(hz, decimals);
    expect(lfoRatePosition(lfoRateHz(position))).toBeCloseTo(position, 10);
  }
});

it("keeps a bipolar offset independent of the approved mapping limits", () => {
  const settings = {
    ...range,
    waveform: "bin",
    clock: { mode: "sync", beats: 0.25 },
    depth: 75,
    offset: -35,
    phase: 25,
    jitter: 8,
    smooth: 20,
  };
  expect(modulationSettingsSchema.parse(settings)).toEqual(settings);
  for (const invalid of [
    { depth: -1 },
    { offset: -101 },
    { phase: 101 },
    { jitter: -1 },
    { smooth: 101 },
    { low: 0.76 },
  ]) {
    expect(
      modulationSettingsSchema.safeParse({ ...settings, ...invalid }).success,
    ).toBe(false);
  }
});

it("loads only the indexed installer preset onto the inspected Master, never a stock LFO or another Redux", async () => {
  const track = {
    kind: "master" as const,
    expectedReference: "master-id",
    expectedName: "Master",
  };
  const names = [
    "Presets",
    "Audio Effects",
    "Max Audio Effect",
    "Signature LFO",
    "Signature LFO.amxd",
  ];
  const root = {
    name: "Library",
    reference: "library",
    root: "user_library",
    path: [],
    uri: "query:Library",
  };
  const leaf = {
    ...root,
    reference: "file",
    name: names[4],
    uri: "file:///test/Signature%20LFO.amxd",
    isLoadable: true,
  };
  const port = {
    inspectBrowserRoots: vi.fn().mockResolvedValue({ roots: [root] }),
    inspectBrowserChildren: vi.fn(),
    loadBrowserItem: vi.fn().mockResolvedValue({
      mutationMode: "added",
      addedDevices: [
        { className: "MxDeviceAudioEffect", trackReference: "master-id" },
      ],
    }),
  };
  for (const name of names.slice(0, -1))
    port.inspectBrowserChildren.mockResolvedValueOnce({
      items: [{ ...root, name, reference: name }],
      hasMore: false,
    });
  port.inspectBrowserChildren
    .mockResolvedValueOnce({
      items: [{ ...leaf, name: "LFO.amxd" }],
      hasMore: true,
    })
    .mockResolvedValueOnce({ items: [leaf], hasMore: false });
  await placeSignatureLfo(port, track);
  expect(port.loadBrowserItem).toHaveBeenCalledExactlyOnceWith({
    ...track,
    expectedItemReference: "file",
    expectedItemRoot: "user_library",
    expectedItemPath: [],
    expectedItemName: leaf.name,
    expectedItemUri: leaf.uri,
  });
  port.inspectBrowserChildren.mockResolvedValue({ items: [], hasMore: false });
  await expect(placeSignatureLfo(port, track)).rejects.toThrow("not visible");
  expect(port.loadBrowserItem).toHaveBeenCalledTimes(1);
});

describe("modulation destination preflight", () => {
  it("requires the parameter reference from the chosen Redux, not its identically named sibling", async () => {
    const live = { inspectDeviceParameters: vi.fn().mockResolvedValue(page) };
    await expect(
      prepareModulationTarget(live, target, range),
    ).resolves.toMatchObject({
      parameter: { reference: "second-rate" },
      nativeRange: range,
    });
    expect(live.inspectDeviceParameters).toHaveBeenCalledWith({
      kind: "regular",
      index: 0,
      expectedName: "Drums",
      expectedReference: "track",
      deviceIndex: 1,
      expectedDeviceName: "Redux",
      expectedDeviceReference: "second-redux",
      offset: 1,
      limit: 1,
    });
    await expect(
      prepareModulationTarget(
        live,
        { ...target, expectedParameterReference: "first-rate" },
        range,
      ),
    ).rejects.toThrow("target changed");
  });

  it("scales normalized endpoints in native units, not the display string", async () => {
    const live = {
      inspectDeviceParameters: vi.fn().mockResolvedValue({
        ...page,
        parameters: [{ ...page.parameters[0], min: -50, max: 150 }],
      }),
    };
    await expect(
      prepareModulationTarget(live, target, range),
    ).resolves.toMatchObject({
      nativeRange: { low: 0, high: 100 },
    });
  });

  it.each([
    { low: -0.1, high: 0.5 },
    { low: 0.5, high: 1.1 },
    { low: 0.6, high: 0.4 },
  ])("refuses an unsafe range before reading Live", async (invalid) => {
    const live = { inspectDeviceParameters: vi.fn() };
    await expect(
      prepareModulationTarget(live, target, invalid),
    ).rejects.toThrow("range");
    expect(live.inspectDeviceParameters).not.toHaveBeenCalled();
  });

  it.each([{ isEnabled: false }, { isQuantized: true }, { min: 1, max: 1 }])(
    "refuses an unavailable or discrete target",
    async (overrides) => {
      const live = {
        inspectDeviceParameters: vi.fn().mockResolvedValue({
          ...page,
          parameters: [{ ...page.parameters[0], ...overrides }],
        }),
      };
      await expect(
        prepareModulationTarget(live, target, range),
      ).rejects.toThrow("enabled continuous parameter");
    },
  );
});
