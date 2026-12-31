import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createDecision, inspectClip, runPass } from "./decision-live.mjs";
import { benchmarkArrangement } from "./lib/decision-arrangement.mjs";

const shadow = !process.argv.includes("--launch");
const soak = process.argv.includes("--soak");
const long = soak || process.argv.includes("--long");
const signal = globalThis.AbortSignal.timeout(
  soak ? 450000 : long ? 300000 : 150000,
);
await mkdir(".test-artifacts/jam", { recursive: true });
const dir = await mkdtemp(`${process.cwd()}/.test-artifacts/jam/run-`);
console.log(dir);
const arrangement = process.argv.indexOf("--arrangement");
if (arrangement !== -1) {
  assert(
    !shadow && !long && process.argv[arrangement + 1]?.endsWith(".als"),
    "Use --launch --arrangement /path/to/system-one-failures.als",
  );
  await benchmarkArrangement(dir, process.argv[arrangement + 1]);
} else
  await runPass(
    dir,
    signal,
    undefined,
    0,
    async ({ live, host, ids, context, owner }) => {
      if (long) await live.setTempo(soak ? 150 : 100);
      const { track: drums } = await live.createTrack({
        kind: "midi",
        name: "Jam fixture",
      });
      const track = {
        index: drums.index,
        expectedReference: drums.reference,
        expectedName: drums.name,
      };
      const clips = [];
      for (const [sceneIndex, role] of ["sparse", "drive"].entries()) {
        const { clip } = await live.createMidiClip({
          ...track,
          sceneIndex,
          length: 4,
          name: role,
        });
        const target = {
          ...track,
          sceneIndex,
          expectedClipReference: clip.reference,
        };
        const notes = (sceneIndex ? [0, 1, 2, 3] : [0, 2]).map((startTime) => ({
          pitch: 36,
          startTime,
          duration: 0.25,
          velocity: 90,
          mute: false,
        }));
        await live.replaceMidiNotes({
          ...target,
          notes,
          allowPerNoteExpressionLoss: false,
        });
        assert.equal(
          (await live.inspectMidiNotes({ ...target, offset: 0, limit: 16 }))
            .notes.length,
          notes.length,
        );
        clips.push({
          role,
          sceneIndex,
          expectedClipReference: clip.reference,
          expectedClipName: clip.name,
          description: sceneIndex ? "Four kicks" : "Two kicks",
        });
      }
      if (!shadow) {
        // Reproduce the stopped Session state left by a previous jam.
        await live.launchSessionClip({
          ...track,
          sceneIndex: 0,
          expectedClipReference: clips[0].expectedClipReference,
        });
        await sleep(2600, undefined, { signal });
        await live.setPlaying(false);
        await live.executeTracksOperation({
          action: "stop-clips",
          target: { kind: "regular", ...track },
          quantized: false,
        });
        await live.executeTransportOperation({ action: "seek", time: 0 });
      }
      const armed = await host.monitors.registry.arm(
        { listenerIds: ids },
        context,
      );
      assert.equal(armed.status, "armed", JSON.stringify(armed.error));
      const lead = (await live.inspectSession()).tracks.find(
        (t) => t.name.toLowerCase() === "operator",
      );
      const source = armed.tracks.find(
        (t) => t.trackReference === lead.reference,
      );
      const monitor = {
        kind: "monitor",
        enabled: true,
        responseMode: "automatic",
        listenerId: source.listenerId,
        sourceDeviceReference: source.deviceReference,
        sourceTrackReference: lead.reference,
        trigger: "both",
        events: ["pattern-established", "pattern-changed", "fill"],
        inputs: long
          ? []
          : [
              {
                feature: "attack-activity-grid/v1",
                channel: "all",
                format: "mean",
              },
            ],
        historyBars: 1,
        ...(long
          ? {
              intensity: {
                waitForPattern: true,
                bands: [
                  { role: "drive", minAttacks: 6, minLevel: 1 },
                  { role: "sparse", minAttacks: 1, minLevel: 0.01 },
                ],
              },
            }
          : {}),
      };
      const policy = {
        minDwellBars: 1,
        instructions: long
          ? "Choose the intensity match, including the current clip."
          : "Positive attack count means sparse. 0 -> current clip; 0.25 -> sparse.",
      };
      const scope = {
        wires: [monitor],
        name: "Operator follower",
        track,
        clips,
        model: "tev1:4b",
        policy,
      };
      const agent = await createDecision(
        { host, owner, context },
        scope,
        !shadow,
      );
      await live.setPlaying(true);
      let revised = false;
      const evidence = [];
      const decisions = new Map();
      let view;
      const saveReceipt = () =>
        writeFile(
          `${dir}/receipt.json`,
          JSON.stringify(
            {
              shadow,
              view: { ...view, decisions: [...decisions.values()] },
              evidence,
            },
            null,
            2,
          ),
        );
      let lastBar = 0;
      do {
        await sleep(100, undefined, { signal });
        view = await agent.inspect();
        for (const row of view.decisions) decisions.set(row.bar, row);
        const bar =
          host.monitors.registry
            .snapshot()
            .tracks.find((t) => t.listenerId === source.listenerId)?.lastBar ??
          0;
        if (bar !== lastBar) {
          lastBar = bar;
          await saveReceipt();
        }
        // Do not compete for Live's main thread during the decision window.
        const target =
          clips.find((c) => c.role === (view.queued ?? view.playing)) ??
          clips[0];
        if (
          shadow ||
          !evidence.length ||
          ((view.queued || view.playing) &&
            evidence.at(-1).playing !== target.sceneIndex)
        ) {
          const inspect = () => inspectClip(live, track, target);
          let { after } = await inspect();
          // Live can switch slots one audio buffer before the playhead reaches the clip start.
          if (
            after.playingSlotIndex === target.sceneIndex &&
            after.playingPosition < 0
          ) {
            await sleep(100, undefined, { signal });
            ({ after } = await inspect());
          }
          evidence.push({
            beat: after.globalBeat,
            playing: after.playingSlotIndex,
            queued: after.firedSlotIndex,
            start: after.startTimeBeats,
            position: after.playingPosition,
          });
        }
        if (!long && !revised && lastBar >= 8) {
          await agent.update({
            policy: {
              ...policy,
              instructions:
                "Positive attack count means drive. 0 -> current clip; 0.25 -> drive.",
            },
          });
          revised = true;
        }
      } while (lastBar < (soak ? 128 : long ? 64 : 16));
      if (soak) {
        assert(
          view.decisions.some((d) => d.bar > 120 && d.choice),
          "No fresh decisions beyond bar 120",
        );
        assert(
          host.monitors.registry
            .snapshot()
            .tracks.every((t) => t.lastBar > 120),
        );
      }
      view = { ...view, decisions: [...decisions.values()] };
      await saveReceipt();
      console.log(
        view.reason,
        view.decisions.map((d) => [d.bar, d.choice, d.outcome, d.dispatchBeat]),
      );
      assert(
        view.decisions.some((d) => d.input.includes("pattern-established")),
      );
      if (shadow)
        assert(evidence.every((e) => e.playing === -1 && e.queued === -1));
      else
        for (const [index, clip] of clips.entries()) {
          const row = view.decisions.find(
            (d) =>
              d.choice === clip.role &&
              ["queued", "playing"].includes(d.outcome),
          );
          assert(row, `No launch of ${clip.role}`);
          if (long && !soak && index === 1)
            assert(
              row.bar >= 25 && row.bar <= 32,
              "Expected drive during the denser Operator phrase",
            );
          const first = evidence.find((e) => e.playing === index);
          assert(
            first &&
              first.start === row.targetBeat &&
              first.beat >= row.targetBeat &&
              first.beat < row.targetBeat + 4,
            `Wrong boundary: ${JSON.stringify(first)} vs ${row.targetBeat}`,
          );
        }
      if (!shadow) {
        await live.setPlaying(false);
        let rearmed = host.monitors.registry.snapshot();
        while (["monitoring", "rearming", "waiting"].includes(rearmed.status)) {
          await sleep(100, undefined, { signal });
          rearmed = host.monitors.registry.snapshot();
        }
        assert.equal(rearmed.status, "armed", JSON.stringify(rearmed.error));
        const second = await agent.inspect();
        assert.equal(second.agentId, view.agentId);
        assert.equal(second.granted, true, "Grant lost across Stop");
        const priorPass = second.decisions.at(-1).passId;
        await live.executeTransportOperation({ action: "seek", time: 0 });
        await live.setPlaying(true);
        let resumed;
        do {
          await sleep(250, undefined, { signal });
          resumed = await agent.inspect();
          assert.equal(resumed.granted, true, JSON.stringify(resumed.reason));
          assert.notEqual(resumed.status, "blocked", resumed.reason);
        } while (
          !resumed.decisions.some((d) => d.passId !== priorPass && d.choice)
        );
        assert.equal(resumed.agentId, second.agentId);
        await live.setPlaying(false);
        const revoked = await agent.revoke();
        assert.equal(revoked.granted, false);
        const { clip } = await live.createMidiClip({
          ...track,
          sceneIndex: 2,
          length: 4,
          name: "replacement",
        });
        await agent.update({
          clips: [
            clips[0],
            {
              ...clips[1],
              sceneIndex: 2,
              expectedClipName: clip.name,
              expectedClipReference: clip.reference,
            },
          ],
        });
        assert.equal(await agent.grant(async () => false), false);
        assert.equal((await agent.inspect()).granted, false);
        await writeFile(
          `${dir}/restart.json`,
          JSON.stringify({ second, resumed, revoked }, null, 2),
        );
      }
      await agent.remove();
    },
  );
