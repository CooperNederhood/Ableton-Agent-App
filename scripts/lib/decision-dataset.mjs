import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { MonitoringObserver, midiNoteSchema } from "@ableton-agent/protocol";
import { MetricRecordIngestion } from "../../packages/runtime/src/metric-record-ingestion.ts";
import {
  createMonitoringStreamSink,
  monitoringBarDistance,
  MONITORING_MATCH_THRESHOLD,
} from "../../packages/runtime/src/monitoring-stream.ts";

export const setHash =
  "8178870a2a6f60c158e7bebe7b7cadfe462cdcfef749b1cfac986b1e9432c351";
export const names = ["Embers", "Pocket", "Overdrive"];
export const bars = 33;
export const schema = "system-one/v1";

export async function readLoops(live, track, clips, inspectClip) {
  const loops = [];
  for (const clip of clips) {
    const {
      settings: { loopStart, loopEnd },
    } = await inspectClip(live, track, clip);
    const notes = [];
    let offset = 0;
    for (;;) {
      const page = await live.inspectMidiNotes({
        ...track,
        sceneIndex: clip.sceneIndex,
        expectedClipReference: clip.expectedClipReference,
        offset,
        limit: 2048,
      });
      assert.equal(page.offset, offset);
      assert.equal(page.clip.reference, clip.expectedClipReference);
      for (const { mute, pitch, startTime, duration, velocity } of page.notes)
        if (!mute && startTime >= loopStart && startTime < loopEnd)
          notes.push({ pitch, startTime, duration, velocity });
      offset += page.notes.length;
      if (offset === page.totalNotes) break;
      assert(
        page.notes.length && offset < page.totalNotes,
        "Incomplete MIDI page",
      );
    }
    loops.push({ name: clip.expectedClipName, loopStart, loopEnd, notes });
  }
  checkLoops(loops);
  return loops;
}

function checkLoops(loops) {
  assert.deepEqual(
    loops.map((l) => l.name),
    names,
  );
  assert.deepEqual(
    loops.map((l) => l.notes.length),
    [9, 27, 40],
  );
  for (const { loopStart, loopEnd, notes } of loops) {
    assert(Number.isFinite(loopStart) && loopEnd - loopStart === 8);
    for (const note of notes) {
      const { mute, startTime } = midiNoteSchema.parse(note);
      assert(!mute && startTime >= loopStart && startTime < loopEnd);
    }
  }
}

// Keep the grid values as well as the shared reductions for new representations.
export function evidence({ snapshot, measured }) {
  assert(
    measured && !snapshot.gaps.length,
    `Missing measurements at beat ${snapshot.startBeat}: ${snapshot.gaps}`,
  );
  return {
    current: snapshot.projection.current,
    grids: Object.fromEntries(
      measured.features.map((f) => [f.type, f.values ?? null]),
    ),
  };
}

export async function replay(path) {
  const hash = createHash("sha256");
  const input = createReadStream(path);
  input.on("data", (chunk) => hash.update(chunk));
  const lines = createInterface({ input, crlfDelay: Infinity });
  const observations = [];
  let ingestion,
    loops,
    complete = false;
  try {
    for await (const line of lines) {
      const value = JSON.parse(line);
      assert(!complete, "Unexpected records after manifest");
      if (!ingestion) {
        const { descriptor, alignment } = value;
        assert.equal(value.schema, schema);
        assert.equal(value.setHash, setHash);
        checkLoops(value.loops);
        loops = value.loops;
        assert.deepEqual(alignment.meter, { numerator: 4, denominator: 4 });
        assert.equal(alignment.barOriginBeat, 0);
        assert.equal(alignment.tempoBpm, 120);
        const { geometry, source, algorithms } = descriptor;
        assert.equal(source.view, "arrangement");
        assert.equal(source.target.kind, "regular");
        assert.equal(source.target.index, 0);
        assert.equal(geometry.tempoBpm, alignment.tempoBpm);
        assert.equal(geometry.startBeat, 0);
        assert.equal(geometry.endBeat, bars * 4);
        assert.deepEqual(
          algorithms
            .filter((a) => a.availability === "available")
            .map((a) => a.metric)
            .sort(),
          [
            "attacks",
            "level",
            "mel-bands",
            "pitch",
            "spectral-centroid",
            "spectral-shape",
          ],
        );
        const observer = new MonitoringObserver({
          distance: monitoringBarDistance,
          matchThreshold: MONITORING_MATCH_THRESHOLD,
          maxWindowBars: 8,
        });
        const sink = createMonitoringStreamSink({
          alignment,
          observer: () => observer,
          source: () => ({
            sessionId: "offline",
            trackReference: source.target.expectedReference,
            deviceReference: descriptor.ownership.listenerId,
          }),
          onBar(report) {
            assert.equal(report.songBeat, observations.length * 4);
            assert.equal(report.snapshot.endBeat, report.songBeat + 4);
            observations.push(evidence(report));
          },
        });
        ingestion = new MetricRecordIngestion(sink, descriptor);
        await ingestion.begin(descriptor);
      } else if (value.manifest) {
        assert.equal(
          value.manifest.outcome,
          "complete",
          "Incomplete synth coverage",
        );
        await ingestion.finalize(value.manifest);
        complete = true;
      } else await ingestion.append(value);
    }
  } finally {
    input.destroy();
  }
  assert(
    complete && observations.length === bars,
    "Expected 33 complete bars including the measured tail",
  );
  return { observations, loops, digest: hash.digest("hex") };
}
