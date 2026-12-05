import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { test } from "@playwright/test";
import { AbletonBridgeService } from "@ableton-agent/bridge";
import { InMemoryEventPublisher } from "@ableton-agent/shared";
import { browserItemIdentity } from "@ableton-agent/tools";
import { resolveBridgeCredential } from "../../apps/desktop/src/main/bridge-credentials.js";
import { LiveProcessController } from "../../scripts/lib/live-process-controller.mjs";
import { waitForRunnerOwnedLiveReady } from "../../scripts/lib/live-ux-host.mjs";
import { runPackagedMessage } from "./packaged-message.js";
import { packagedExecutable } from "./packaged-paths.js";

const groupName = "Ambient-orchestra";
const effect = "Glue Compressor";

async function snapshot(bridge: AbletonBridgeService) {
  const selection = await bridge.executeSelectionViewOperation({
    action: "inspect-selection",
  });
  assert.equal(selection.action, "inspect-selection");
  assert.ok(
    selection.selection.trackReference,
    "Expected an observable selected track",
  );
  const list = await bridge.executeTracksOperation({
    action: "list",
    trackKind: "all",
    offset: 0,
    limit: 256,
  });
  assert.equal(list.action, "list");
  assert.equal(list.tracks.length, list.total, "Incomplete track inventory");
  const tracks = [];
  for (const track of list.tracks) {
    const target = {
      kind: track.kind,
      ...(track.index !== null ? { index: track.index } : {}),
      expectedReference: track.reference,
      expectedName: track.name,
    };
    const page = await bridge.inspectDevices({
      ...target,
      offset: 0,
      limit: 128,
    });
    assert.equal(
      page.devices.length,
      page.total,
      "Incomplete device inventory",
    );
    tracks.push({ track, target, devices: page.devices });
  }
  return { selection: selection.selection, tracks };
}

test("packaged Default adds one native Glue Compressor to the Ambient-orchestra group", async () => {
  test.setTimeout(480_000);
  const source = process.env.ORCHESTRA_GROUP_SET;
  assert.ok(
    source && extname(source) === ".als",
    "Supply the local private .als via ORCHESTRA_GROUP_SET",
  );
  const original = await readFile(source);
  const executablePath = await packagedExecutable();
  const { token } = await resolveBridgeCredential({
    environment: process.env,
    homeDirectory: homedir(),
  });
  assert.ok(token, "Installed Remote Script bridge credential required");
  const bridge = new AbletonBridgeService({
    authenticationToken: token,
    events: new InMemoryEventPublisher(),
    reconnect: { maxAttempts: 0 },
  });
  const controller = new LiveProcessController();
  const root = resolve(".test-artifacts", `orchestra-group-${randomUUID()}`);
  const fixturePath = join(root, "Acceptance.als");
  const connect = async () => {
    assert.ok(
      await controller.hasLoadedFixture(fixturePath),
      "Owned Live lost its staged Set",
    );
    await bridge.start();
    const status = await bridge.getStatus();
    assert.ok(
      status.state === "connected" && status.liveVersion.startsWith("11."),
    );
  };
  await mkdir(root, { mode: 0o700, recursive: true });
  try {
    await mkdir(join(root, "Ableton Project Info"));
    await writeFile(fixturePath, original, { flag: "wx", mode: 0o600 });
    await controller.launch("/Applications/Ableton Live 11 Suite.app", 30_000, {
      fixturePath,
    });
    await waitForRunnerOwnedLiveReady(controller, {
      fixturePath,
      discardRecovery: false,
    });
    await connect();
    const before = await snapshot(bridge);
    const groups = before.tracks.filter(
      ({ track }) =>
        track.kind === "regular" && track.isGroup && track.name === groupName,
    );
    assert.equal(
      groups.length,
      1,
      "Expected exactly one Ambient-orchestra group",
    );
    const group = groups[0]!;
    assert.equal(
      group.devices.length,
      0,
      "Expected the fixture's empty group chain",
    );
    assert.equal(
      typeof group.track.isFolded,
      "boolean",
      "Group fold state is not observable",
    );
    for (const child of ["Horns Legato", "Brass Air"])
      assert.ok(
        before.tracks.some(
          ({ track }) => track.kind === "regular" && track.name === child,
        ),
        `Missing fixture child ${child}`,
      );
    const search = await bridge.searchBrowser({
      query: effect,
      roots: ["audio_effects"],
      maxNodes: 256,
      maxResults: 32,
      maxDepth: 6,
      maxDurationMs: 250,
    });
    const matches = search.items.filter(
      (item) =>
        item.name === effect &&
        item.root === "audio_effects" &&
        item.isDevice &&
        item.isBuiltInDevice &&
        item.isLoadable,
    );
    assert.equal(
      matches.length,
      1,
      "Expected one native Glue Compressor browser identity",
    );
    const load = {
      action: "load-item",
      ...group.target,
      ...browserItemIdentity(matches[0]!),
    };
    await bridge.stop();
    let approvals = 0;
    const { messageId } = await runPackagedMessage({
      executablePath,
      root,
      cwd: root,
      message: "Add Glue Compressor to the Ambient-orchestra group.",
      allow({ tool, risk }) {
        if (
          approvals !== 0 ||
          risk !== "medium" ||
          tool?.name !== "ableton_browser" ||
          tool.action !== load.action
        )
          return false;
        // The browser contract defaults an omitted track kind to regular.
        if (!isDeepStrictEqual({ kind: "regular", ...tool.arguments }, load))
          return false;
        approvals++;
        return true;
      },
    });
    assert.equal(approvals, 1, "Expected exactly one approved group load");
    await connect();
    const after = await snapshot(bridge);
    assert.deepEqual(
      after.selection,
      before.selection,
      "Live selection changed",
    );
    assert.deepEqual(
      after.tracks.map((t) => t.track),
      before.tracks.map((t) => t.track),
      "Track inventory, order, state or fold changed",
    );
    const groupAfter = after.tracks.find(
      ({ track }) => track.reference === group.track.reference,
    )!;
    assert.equal(
      groupAfter.devices.length,
      1,
      "Expected one new top-level group device",
    );
    const device = groupAfter.devices[0]!;
    assert.equal(device.className, "GlueCompressor");
    assert.equal(device.name, effect);
    assert.equal(device.trackReference, group.track.reference);
    for (const [i, baseline] of before.tracks.entries()) {
      const current = after.tracks[i]!;
      if (current !== groupAfter) {
        assert.deepEqual(
          current.devices,
          baseline.devices,
          `Devices changed on ${baseline.track.name}`,
        );
      }
    }
    await test.info().attach("live-readback", {
      contentType: "application/json",
      body: JSON.stringify(
        {
          messageId,
          approvals,
          load,
          addedDevice: device,
          protectedTrackCount: after.tracks.length - 1,
          selection: after.selection,
          groupFolded: groupAfter.track.isFolded,
        },
        null,
        2,
      ),
    });
  } finally {
    try {
      await bridge.stop();
    } finally {
      if (controller.publicRecord()) await controller.discardAfterFailure();
      else await controller.close();
    }
    await rm(root, { recursive: true });
    assert.ok(
      original.equals(await readFile(source)),
      "Private source Set changed",
    );
  }
});
