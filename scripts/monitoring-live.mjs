import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { runPass } from "./decision-live.mjs";

const root = `${process.cwd()}/.test-artifacts/monitoring`;
await mkdir(root, { recursive: true });
const bars = 256;
for (const tempo of [120, 150]) {
  const dir = await mkdtemp(`${root}/run-`);
  console.log(dir, tempo);
  const signal = globalThis.AbortSignal.timeout(720000);
  const rows = [];
  const events = [];
  const observer = {
    onBar({ bar, measured }) {
      const features = measured?.features ?? [];
      rows.push({
        bar,
        time: Date.now(),
        count: features.length,
        unavailable: features
          .filter((f) => f.status !== "ready")
          .map((f) => ({
            type: f.type,
            reason: f.reason,
            coveredSamples: f.coveredSamples,
          })),
        level: Math.max(
          0,
          ...(features.find((f) => f.type === "level-grid/v1")?.values ?? []),
        ),
      });
      if (bar % 32 === 0) console.log(tempo, bar);
    },
    telemetry: {
      enqueueConfigurationSnapshot() {},
      enqueue({ name, attributes, outcome }) {
        if (
          name === "listening.monitoring.pass-ended" ||
          (name === "listening.metric-capture.completed" &&
            attributes.action === "capture") ||
          [
            "native_spectrum_reader_rejected",
            "native_spectrum_failed",
            "native_spectrum_retention_evidence",
          ].includes(attributes?.lifecycle?.reason) ||
          name === "output.producer.diagnostics.source-gap" ||
          (outcome === "failure" &&
            /listener|monitoring|metric-capture/.test(name))
        )
          events.push({ name, attributes, outcome });
      },
    },
  };
  try {
    await runPass(
      dir,
      signal,
      undefined,
      0,
      async ({ live, host, ids, context }) => {
        await live.setTempo(tempo);
        const lead = (await live.inspectSession()).tracks.find(
          (t) => t.name === "operator",
        );
        const track = {
          index: lead.index,
          expectedName: lead.name,
          expectedReference: lead.reference,
        };
        const { clip } = await live.createMidiClip({
          ...track,
          sceneIndex: 3,
          length: 16,
          name: "Monitoring soak",
        });
        const target = {
          ...track,
          sceneIndex: 3,
          expectedClipReference: clip.reference,
        };
        const notes = [2, 4, 8, 16].flatMap((n, i) =>
          Array.from({ length: n }, (_, j) => ({
            pitch: 60 + (j % 3) * 3,
            startTime: 4 * i + (j * 4) / n,
            duration: i === 3 ? 0.245 : 0.125,
            velocity: 65 + i * 18,
            mute: false,
          })),
        );
        await live.replaceMidiNotes({
          ...target,
          notes,
          allowPerNoteExpressionLoss: false,
        });
        const { registry } = host.monitors;
        const source = (await host.monitors.discover(context)).listeners.find(
          (l) =>
            l.trackReference === lead.reference && ids.includes(l.listenerId),
        );
        assert(source);
        const armed = await registry.arm(
          { listenerIds: [source.listenerId], maxBars: bars },
          context,
        );
        assert.equal(armed.status, "armed", JSON.stringify(armed.error));
        // Match a musician waiting for the agent to finish setup before Play.
        await sleep(31000, undefined, { signal });
        assert.equal(registry.snapshot().status, "armed");
        await live.launchSessionClip(target);
        for (;;) {
          await sleep(500, undefined, { signal });
          const view = registry.snapshot();
          if (view.status === "off") break;
          assert(
            ["armed", "monitoring"].includes(view.status),
            JSON.stringify([view.status, view.error, events.slice(-2)]),
          );
        }
        assert((await live.inspectSession()).isPlaying);
      },
      observer,
    );
    assert.deepEqual(
      rows.map((r) => r.bar),
      Array.from({ length: bars }, (_, i) => i + 1),
    );
    assert(rows.every((r) => r.count === 26 && r.level > 0));
    assert(
      rows.every((r) =>
        r.unavailable.every(
          (f) => f.type === "pitch-grid/v1" && f.coveredSamples > 0,
        ),
      ),
    );
    assert(
      !events.some(
        (e) =>
          (e.outcome === "failure" &&
            e.name !== "output.producer.diagnostics.source-gap") ||
          e.attributes.lifecycle?.reason === "native_spectrum_reader_rejected",
      ),
    );
    assert(
      events.some(
        (e) =>
          e.name === "listening.metric-capture.completed" &&
          e.attributes.partial === false,
      ),
    );
    assert(
      events.some(
        (e) =>
          e.name === "listening.monitoring.pass-ended" &&
          e.outcome === "success" &&
          e.attributes.barsSealed === bars,
      ),
    );
  } finally {
    await writeFile(
      `${dir}/receipt.json`,
      JSON.stringify({ tempo, rows, events }, null, 2),
    );
  }
}
