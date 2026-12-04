import type {
  BrowserItemSummary,
  LoadBrowserItemParams,
} from "@ableton-agent/protocol";
import type { AbletonToolServices } from "./index.js";

type BrowserPort = Pick<
  AbletonToolServices,
  "inspectBrowserRoots" | "inspectBrowserChildren"
>;
export const browserItemIdentity = (item: BrowserItemSummary) => ({
  expectedItemReference: item.reference,
  expectedItemRoot: item.root,
  expectedItemPath: item.path,
  expectedItemName: item.name,
  expectedItemUri: item.uri,
});

/** Search breadth is bounded in Live. Walk the installer's exact User Library path instead. */
export async function findInstalledAudioEffect(
  ableton: BrowserPort,
  name: "Signature LFO" | "Machine-Listening-Development",
) {
  let item = (await ableton.inspectBrowserRoots()).roots.find(
    (r) => r.root === "user_library",
  );
  for (const [index, part] of [
    "Presets",
    "Audio Effects",
    "Max Audio Effect",
    name,
    name,
  ].entries()) {
    if (!item) break;
    let child: BrowserItemSummary | undefined;
    for (let offset = 0; offset <= 4096; offset += 64) {
      const { items, hasMore } = await ableton.inspectBrowserChildren({
        ...browserItemIdentity(item),
        offset,
        limit: 64,
      });
      child = items.find((i) =>
        index === 4
          ? i.isLoadable && (i.name === part || i.name === `${part}.amxd`)
          : i.name === part,
      );
      if (child || !hasMore) break;
    }
    item = child;
  }
  if (!item)
    throw new Error(
      `${name} is not visible at its installed User Library location. Install the Ableton integrations from Settings and wait for Live's Browser to index the device.`,
    );
  return item;
}

export async function placeSignatureLfo(
  ableton: BrowserPort & Pick<AbletonToolServices, "loadBrowserItem">,
  track: Omit<
    LoadBrowserItemParams,
    keyof ReturnType<typeof browserItemIdentity>
  >,
) {
  const item = await findInstalledAudioEffect(ableton, "Signature LFO");
  const result = await ableton.loadBrowserItem({
    ...track,
    ...browserItemIdentity(item),
  });
  const [device] = result.addedDevices;
  if (
    result.mutationMode !== "added" ||
    result.addedDevices.length !== 1 ||
    device?.className !== "MxDeviceAudioEffect" ||
    device.trackReference !== track.expectedReference
  )
    throw new Error(
      "Live did not report one new Max audio effect on the requested track. Inspect before retrying.",
    );
  return result;
}
