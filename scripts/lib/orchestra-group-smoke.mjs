import assert from "node:assert/strict";

async function snapshot(ableton) {
  const { tracks, total } = await ableton.executeTracksOperation({
    action: "list",
    trackKind: "all",
    offset: 0,
    limit: 256,
  });
  assert.equal(tracks.length, total, "Incomplete fixture track list");
  const snapshot = [];
  for (const track of tracks) {
    const { kind, index, reference, name } = track;
    const target = {
      kind,
      ...(index === null ? {} : { index }),
      expectedReference: reference,
      expectedName: name,
    };
    const page = await ableton.inspectDevices({
      ...target,
      offset: 0,
      limit: 128,
    });
    assert.equal(page.devices.length, page.total, "Incomplete device chain");
    snapshot.push({
      target,
      track,
      devices: page.devices.map(({ reference, name, className }) => ({
        reference,
        name,
        className,
      })),
    });
  }
  return snapshot;
}

export async function checkGroupEffectAppend(ableton, item, assertOwned) {
  const expected = await snapshot(ableton);
  const groups = expected.filter(
    ({ track }) =>
      track.kind === "regular" &&
      track.name === "Ambient-orchestra" &&
      track.isGroup,
  );
  assert.equal(
    groups.length,
    1,
    "Expected exactly one Ambient-orchestra group",
  );
  const [group] = groups;
  assert.deepEqual(group.devices, [], "Expected an empty group device chain");
  assert(
    expected.some(
      (entry) => entry !== group && entry.target.kind === "regular",
    ),
    "Expected non-target regular tracks",
  );

  for (const position of [0, 1]) {
    await assertOwned();
    const loaded = await ableton.loadBrowserItem({
      ...group.target,
      expectedItemReference: item.reference,
      expectedItemRoot: item.root,
      expectedItemPath: item.path,
      expectedItemUri: item.uri,
      expectedItemName: item.name,
    });
    assert.equal(loaded.track.reference, group.target.expectedReference);
    assert.equal(loaded.addedDevices.length, 1);
    const [{ index, reference, name, className }] = loaded.addedDevices;
    assert.equal(index, position);
    assert.equal(name, "Glue Compressor");
    assert.equal(className, "GlueCompressor");
    assert(!group.devices.some((device) => device.reference === reference));
    group.devices.push({ reference, name, className });
    assert.deepEqual(
      await snapshot(ableton),
      expected,
      `Append ${position + 1} must only extend the target group chain`,
    );
  }
  return {
    assertion: "orchestra-group-glue-compressor",
    passed: true,
    evidence: {
      group: group.target,
      appended: group.devices,
      otherTrackChainsVerified: expected.length - 1,
    },
  };
}
