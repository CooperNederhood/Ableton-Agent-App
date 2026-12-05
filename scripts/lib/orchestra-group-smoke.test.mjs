import { expect, it, vi } from "vitest";
import { checkGroupEffectAppend } from "./orchestra-group-smoke.mjs";

const group = {
  kind: "regular",
  index: 0,
  name: "Ambient-orchestra",
  reference: "group",
  isGroup: true,
};
const child = {
  kind: "regular",
  index: 1,
  name: "Strings",
  reference: "strings",
  isGroup: false,
};
const item = {
  name: "Glue Compressor",
  reference: "browser-item",
  root: "audio_effects",
};

it.each(["append", "replace-first", "also-edit-child"])(
  "verifies actual track chains after each load: %s",
  async (behavior) => {
    const chains = { group: [], strings: [] };
    const ableton = {
      executeTracksOperation: async () => ({
        tracks: [group, child],
        total: 2,
      }),
      inspectDevices: async ({ expectedReference }) => ({
        devices: chains[expectedReference],
        total: chains[expectedReference].length,
      }),
      loadBrowserItem: vi.fn(
        async ({ expectedReference, expectedItemReference }) => {
          expect(expectedReference).toBe(group.reference);
          expect(expectedItemReference).toBe(item.reference);
          const index = chains.group.length;
          const device = {
            index,
            reference: `device-${index}`,
            name: item.name,
            className: "GlueCompressor",
          };
          if (behavior === "replace-first" && index === 1) chains.group.pop();
          chains.group.push(device);
          if (behavior === "also-edit-child") chains.strings.push(device);
          return { track: group, addedDevices: [device] };
        },
      ),
    };
    const checkOwned = vi.fn();
    const result = checkGroupEffectAppend(ableton, item, checkOwned);
    if (behavior === "append")
      await expect(result).resolves.toMatchObject({ passed: true });
    else
      await expect(result).rejects.toThrow(
        "must only extend the target group chain",
      );
    expect(checkOwned).toHaveBeenCalledTimes(
      behavior === "also-edit-child" ? 1 : 2,
    );
  },
);
