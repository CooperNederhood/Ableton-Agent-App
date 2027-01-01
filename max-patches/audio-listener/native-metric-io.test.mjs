import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { genModel } from "./gen-model.mjs";
import { retainedNativeSpectrumSource } from "./retained-native-source.mjs";
import {
  NativeMessageIO,
  GENERATION,
  OTHER,
  EPOCH,
  spectrumFixture,
  classicFixture,
} from "./native-metric-io-test-helpers.mjs";

const require = createRequire(import.meta.url);
const {
  decodeRetentionSnapshot,
  decodeRetentionRejection,
  decodeIORejection,
  decodeSpectrumCounterFault,
  RETENTION_REJECTION_LENGTH,
  RETENTION_SNAPSHOT_LENGTH,
  IO_REJECTION_LENGTH,
} = require("./audio_listener_native_io.js");

test("clock reader never forwards a host tuple that changes during its acquisition", () => {
  const packets = [];
  const io = new NativeMessageIO(
    "clock",
    (packet) => packets.push(packet),
    () => {},
    assert.fail,
    { now: () => 0 },
  );
  io.begin(GENERATION, EPOCH, 48000);
  for (let index = 0; index < 32; index++) {
    io.anchorPre([0, 0, 100, 31]);
    io.anchorClock([164, 0, 164, 2]);
    assert.equal(io.anchorPost([0, 0, 164, 31]), false);
  }
  assert.equal(packets.filter((packet) => packet[2] === "clock").length, 0);
  assert.equal(
    packets.filter((packet) => packet[2] === "clock-cohort-skipped").length,
    3,
  );
  io.anchorPre([0, 0, 100, 31]);
  io.anchorClock([164, 0, 164, 2]);
  assert.equal(io.anchorPost([0, 0, 100, 31]), true);
  assert.deepEqual(packets.at(-1), [
    "native",
    GENERATION,
    "clock",
    0,
    0,
    100,
    31,
    164,
    0,
    164,
    0,
    0,
    100,
    31,
  ]);
});

test("clock reader does not repair differing native counter bookends", () => {
  const packets = [];
  const io = new NativeMessageIO(
    "clock",
    (packet) => packets.push(packet),
    () => {},
    assert.fail,
    { now: () => 0 },
  );
  io.begin(GENERATION, EPOCH, 48000);
  io.anchorPre([0, 0, 100, 31]);
  io.anchorClock([164, 0, 165, 2]);
  assert.equal(io.anchorPost([0, 0, 100, 31]), false);
  assert.ok(!packets.some((packet) => packet[2] === "clock"));
});

function clockFixture({
  playing = 0,
  sampleRate = 48000,
  vectorSize = 64,
  tempoBpm = 128,
} = {}) {
  const packets = [];
  const io = new NativeMessageIO(
    "clock",
    (packet) => packets.push(packet),
    () => {},
    assert.fail,
    { now: () => 0 },
  );
  io.begin(GENERATION, EPOCH, sampleRate);
  io.packet("dsp", [1, sampleRate, vectorSize]);
  io.packet("tempo", [tempoBpm]);
  function read(
    host,
    counter,
    phase = 0,
    beat = 2.059377861721612,
    isPlaying = playing,
  ) {
    io.anchorPre([isPlaying, beat, host, 31]);
    io.anchorClock([counter, phase, counter, 2]);
    return io.anchorPost([isPlaying, beat, host, 31]);
  }
  return { io, packets, read };
}

test("clock reader discards a one-vector host advance against an unchanged native hold", () => {
  const f = clockFixture();
  assert.equal(f.read(2525119, 2525183), true);
  for (let index = 0; index < 32; index++)
    assert.equal(f.read(2525183, 2525183), false);
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 1);
  const skips = f.packets.filter((p) => p[2] === "clock-cohort-skipped");
  assert.equal(skips.length, 3);
  assert.deepEqual(skips[0].slice(3), [1, 2525119, 2525183, 2525183, 2525183]);
  assert.equal(f.read(2525183, 2525247), true);
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 2);
});

test("clock reader discards the observed running one-vector mixed acquisition", () => {
  const f = clockFixture({ playing: 1 });
  f.read(2330559, 2330623, 0.546088888888886, 0.543288888888889);
  assert.equal(
    f.read(2330623, 2330623, 0.546088888888886, 0.546133333333333),
    false,
  );
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 1);
});

test("clock reader discards the observed stopped-clock advance to the held native sample", () => {
  const f = clockFixture();
  assert.equal(f.read(1890240, 1890303, 0, 16), true);
  assert.equal(f.read(1890303, 1890303, 0, 16), false);
  assert.deepEqual(
    f.packets.at(-1).slice(3),
    [1, 1890240, 1890303, 1890303, 1890303],
  );
  assert.equal(f.read(1890304, 1890367, 0, 16), true);
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 2);
});

test("clock reader waits for a new native vector when Live starts at the same beat", () => {
  const f = clockFixture();
  assert.equal(f.read(1449920, 1449983, 0, 0), true);
  assert.equal(f.read(1449984, 1449983, 0, 0, 1), false);
  assert.deepEqual(f.packets.at(-1), [
    "native",
    GENERATION,
    "clock-cohort-skipped",
    1,
    1449920,
    1449984,
    1449983,
    1449983,
  ]);
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 1);
  assert.equal(f.read(1449984, 1450047, 0, 0, 1), true);
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 2);
});

// Session launches can start Live at another beat than the stopped position.
test("clock reader waits for a new native vector when Live starts at another beat", () => {
  const f = clockFixture();
  assert.equal(f.read(1449920, 1449983, 0, 129.0703125), true);
  assert.equal(f.read(1449984, 1449983, 0, 128, 1), false);
  assert.equal(f.packets.at(-1)[2], "clock-cohort-skipped");
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 1);
  assert.equal(f.read(1449984, 1450047, 0, 128, 1), true);
  assert.equal(f.packets.filter((p) => p[2] === "clock").length, 2);
});

// Live run (44.1 kHz, 120 BPM): Stop reached the host snapshot one vector
// before the native counter advanced.
test("clock reader waits for a new native vector each time Live stops", () => {
  const f = clockFixture({ playing: 1, sampleRate: 44100, tempoBpm: 120 });
  // Observed Live values: Stop arrived one vector on at a held native counter.
  const beat = 136.29823129251702,
    stoppedBeat = 136.30113378684808;
  let host = 12645644,
    counter = 8001535;
  for (let stop = 1; stop <= 3; stop += 1) {
    assert.equal(f.read(host, counter, 0.25, beat, 1), true);
    assert.equal(f.read(host + 64, counter, 0.25, stoppedBeat, 0), false);
    assert.equal(f.read(host + 64, counter + 64, 0.25, stoppedBeat, 0), true);
    assert.equal(f.packets.filter((p) => p[2] === "clock").length, stop * 2);
    host += 6400;
    counter += 6400;
  }
});

for (const [label, host, counter, phase, beat, wasPlaying, isPlaying] of [
  ["phase change", 1449984, 1449983, 0.1, 0, 0, 1],
  ["over one vector", 1450048, 1449983, 0, 0, 0, 1],
  ["native counter regression", 1449984, 1449919, 0, 0, 0, 1],
  ["transport stop", 1449984, 1449983, 0, 0, 1, 0],
]) {
  test(`clock reader forwards a held transport transition with ${label}`, () => {
    const f = clockFixture({ playing: wasPlaying });
    assert.equal(f.read(1449920, 1449983, 0, 0), true);
    assert.equal(f.read(host, counter, phase, beat, isPlaying), true);
    assert.equal(f.packets.filter((p) => p[2] === "clock").length, 2);
  });
}

for (const sampleRate of [44100, 48000])
  for (const vectorSize of [32, 64, 128])
    for (const tempoBpm of [20, 128, 999])
      test(`running mixed-clock acquisition ${sampleRate}/${vectorSize}/${tempoBpm}`, () => {
        const f = clockFixture({
          playing: 1,
          sampleRate,
          vectorSize,
          tempoBpm,
        });
        const beat = 1576700;
        const step = (vectorSize * tempoBpm) / (sampleRate * 60);
        f.read(10000, 10000 + vectorSize, 0.25, beat);
        assert.equal(
          f.read(10000 + vectorSize, 10000 + vectorSize, 0.25, beat + step),
          false,
        );
        assert.equal(
          f.read(
            10000 + vectorSize,
            10000 + 2 * vectorSize,
            0.25 + step,
            beat + step,
          ),
          true,
        );
      });

for (const [label, beat] of [
  ["wrong beat advance", 0.55],
  ["backwards beat", 0.54],
  ["unchanged running beat", 0.543288888888889],
]) {
  test(`clock acquisition forwards ${label} for integrity validation`, () => {
    const f = clockFixture({ playing: 1 });
    f.read(2330559, 2330623, 0.546088888888886, 0.543288888888889);
    assert.equal(f.read(2330623, 2330623, 0.546088888888886, beat), true);
  });
}

for (const [name, host, counter, phase, beat] of [
  ["native phase mutation", 2525183, 2525183, 0.1, 2.059377861721612],
  ["host position mutation", 2525183, 2525183, 0, 3],
  ["host counter regression", 2525055, 2525183, 0, 2.059377861721612],
  ["misaligned short host advance", 2525182, 2525183, 0, 2.059377861721612],
  ["more than one vector", 2525247, 2525183, 0, 2.059377861721612],
  ["native counter regression", 2525183, 2525119, 0, 2.059377861721612],
]) {
  test(`clock acquisition does not hide ${name} from the controller`, () => {
    const f = clockFixture();
    f.read(2525119, 2525183);
    assert.equal(f.read(host, counter, phase, beat), true);
    assert.equal(f.packets.filter((p) => p[2] === "clock").length, 2);
    assert.equal(
      f.packets.filter((p) => p[2] === "clock-cohort-skipped").length,
      0,
    );
  });
}

test("clock acquisition hold and skip counts reset with a new owner", () => {
  const f = clockFixture();
  f.read(2525119, 2525183);
  f.read(2525183, 2525183);
  assert.equal(f.io.release(GENERATION), true);
  f.io.begin(OTHER, EPOCH + 1, 48000);
  f.io.packet("dsp", [1, 48000, 64]);
  assert.equal(f.read(2525183, 2525183), true);
  f.read(2525247, 2525183);
  const skip = f.packets.filter((p) => p[2] === "clock-cohort-skipped").at(-1);
  assert.equal(skip[1], OTHER);
  assert.equal(skip[3], 1);
});

test("clock acquisition cannot reuse a previous owner's DSP vector declaration", () => {
  const f = clockFixture();
  f.read(2525119, 2525183);
  f.io.release(GENERATION);
  f.io.begin(OTHER, EPOCH + 1, 48000);
  f.read(2525119, 2525183);
  assert.equal(f.read(2525183, 2525183), true);
  assert.equal(
    f.packets.filter((p) => p[2] === "clock-cohort-skipped").length,
    0,
  );
});

test("running clock acquisition cannot reuse a previous owner's tempo", () => {
  const f = clockFixture({ playing: 1 });
  f.io.release(GENERATION);
  f.io.begin(OTHER, EPOCH + 1, 48000);
  f.io.packet("dsp", [1, 48000, 64]);
  f.read(2330559, 2330623, 0.546088888888886, 0.543288888888889);
  assert.equal(
    f.read(2330623, 2330623, 0.546088888888886, 0.546133333333333),
    true,
  );
});

const evidenceRow = (bank) => [...bank.slice(1, 17), ...bank.slice(26, 30)];

function deliverOne(f) {
  f.advance();
  assert.equal(f.poll(), false);
  assert.equal(f.poll(), true);
  assert.equal(f.io.retentionReader.stats().accepted, 1);
  f.poll(f.readback());
}

test("the producer pairs a zero retained energy with zero centroid after buffer readback", () => {
  for (const energy of [0, 0.5, Number.MIN_VALUE]) {
    const f = spectrumFixture();
    f.begin();
    const frame = [...f.advance()];
    frame[12] = 8000;
    frame[13] = energy;
    assert.equal(f.poll(frame), false);
    assert.equal(f.poll(frame), true);
    const packet = f.packets.find((value) => value[2] === "spectrum");
    assert.ok(packet);
    assert.equal(packet[4], energy === 0 ? 0 : 8000);
    assert.equal(packet[5], energy);
    assert.equal(frame[12], 8000);
    assert.equal(f.io.retentionReader.stats().accepted, 1);
  }
});

test("classic Max sends spectral scalars as bounded JSON without atom-level precision loss", () => {
  const { f, context, packets } = classicFixture();
  context.begin(GENERATION, EPOCH, 48000);
  const frame = [...f.advance()];
  frame[12] = 8000;
  frame[13] = 1e-35;
  assert.equal(context.spectrum_measurement_frame(...frame), false);
  assert.equal(context.spectrum_measurement_frame(...frame), true);
  const packet = packets.find((value) => value[2] === "spectrum-json");
  assert.ok(packet);
  assert.equal(packet.length, 4);
  assert.ok(packet[3].length < 4096);
  assert.deepEqual(JSON.parse(packet[3]).slice(1, 3), [8000, 1e-35]);
});

test("FFT startup waits for genuinely executed epoch instead of rejecting the previous idle bank", () => {
  const f = spectrumFixture();
  const idle = [...f.advance()];
  f.begin();
  const controls = f.controls.length;
  assert.equal(f.poll(idle), false);
  assert.equal(f.io.retentionReader.stats().state, "started");
  assert.equal(f.io.retentionReadySent, false);
  assert.equal(f.controls.length, controls);
  deliverOne(f);
  assert.equal(f.io.retentionReadySent, true);
});

test("the real Max adapter sends named Gen parameter messages, not lists whose selectors can be ignored", () => {
  const { context, controls, controlDeliveryKinds } = classicFixture();
  context.begin(GENERATION, EPOCH, 48000);
  assert.deepEqual(controls.slice(0, 4), [
    ["measurementReadSequence", 1],
    ["measurementAcknowledged", 0],
    ["measurementDiscardThrough", 0],
    ["measurementEpoch", EPOCH],
  ]);
  assert(controlDeliveryKinds.every((kind) => kind === "named"));
});

test("an idle FFT bank after executed readiness remains ownership corruption", () => {
  const f = spectrumFixture();
  f.begin();
  deliverOne(f);
  f.model.configure({ measurementEpoch: 0 });
  assert.equal(f.poll(f.advance()), false);
  assert.equal(f.io.retentionReader.stats().state, "failed");
});

test("classic Max includes the reader even when its require returns an incompatible namespace", () => {
  const { context, controls } = classicFixture(
    "spectrum",
    ["spectrum", "metric-v1"],
    { maxRequire: true },
  );
  assert.equal(context.begin(GENERATION, EPOCH, 48000), true);
  assert.deepEqual(controls.slice(0, 4), [
    ["measurementReadSequence", 1],
    ["measurementAcknowledged", 0],
    ["measurementDiscardThrough", 0],
    ["measurementEpoch", EPOCH],
  ]);
});

test("reader construction failure is bounded and redacted before owned cleanup", () => {
  const f = spectrumFixture();
  f.io.retentionAPI = {
    createReader() {
      throw new TypeError(
        "token=ghp_private_test_credential " + "x".repeat(200),
      );
    },
  };
  assert.throws(() => f.begin(), TypeError);
  const evidence = f.packets.find(
    (packet) => packet[2] === "spectrum-start-error",
  );
  assert.deepEqual(evidence.slice(0, 5), [
    "native",
    GENERATION,
    "spectrum-start-error",
    EPOCH,
    "TypeError",
  ]);
  assert(evidence[5].length <= 128);
  assert(evidence[5].includes("[redacted]"));
  assert(!evidence[5].includes("private_test_credential"));
  assert.deepEqual(f.controls, []);
  f.request("failed");
  f.poll(f.advance());
  f.poll(f.advance());
  assert.equal(f.evidence().status, "completed");
  assert.equal(f.io.release(GENERATION), true);
});

test("FFT phase provenance carries actual readout bookends, not the retained frame endpoint", () => {
  const f = spectrumFixture();
  f.begin();
  f.advance();
  const firstEnd = f.frame[15];
  f.advance();
  f.advance();
  assert.equal(f.poll(), false);
  assert.equal(f.poll(), true);
  const witness = f.packets.find((p) => p[2] === "spectrum-acquisition");
  assert.deepEqual(witness, [
    "native",
    GENERATION,
    "spectrum-acquisition",
    EPOCH,
    f.frame[0],
    f.frame.at(-1),
    firstEnd,
  ]);
  assert.notEqual(witness[4], firstEnd);
  assert(witness[4] > firstEnd);
  assert.equal(f.io.retentionReader.stats().accepted, 1);
});

test("a lost proof-only FFT witness does not add another data ACK dependency", () => {
  const f = spectrumFixture({
    send: (packet) => packet[2] !== "spectrum-acquisition",
  });
  f.begin();
  deliverOne(f);
  assert.equal(
    f.packets.filter((p) => p[2] === "spectrum-acquisition").length,
    1,
  );
  assert.equal(f.io.retentionReader.stats().accepted, 1);
  assert.equal(
    f.controls.filter((c) => c[0] === "measurementAcknowledged").at(-1)[1],
    1,
  );
});

test("the Max watchdog releases only its FFT owner after genuine executed disarm", () => {
  const { f, context: c, controls } = classicFixture();
  c.begin(GENERATION, EPOCH, 48000);
  const count = controls.length;
  assert.equal(c.metric_spectrum_guard_stop(OTHER), false);
  assert.equal(controls.length, count);
  assert.equal(c.metric_spectrum_guard_stop(GENERATION), true);
  const cleanup = c.nativeIO.spectrumCleanupState;
  assert.equal(c.nativeIO.generation, GENERATION);
  c.spectrum_measurement_frame(...f.advance());
  assert.equal(c.nativeIO.spectrumCleanupState.status, "pending");
  assert.equal(c.nativeIO.generation, GENERATION);
  const cleared = f.advance();
  c.spectrum_measurement_frame(...cleared);
  assert.equal(cleanup.status, "completed");
  assert.equal(cleanup.receipt.nativeSourceCounter, cleared[0]);
  assert.equal(c.nativeIO.generation, null);
  assert.deepEqual(controls.at(-1), ["poll", 0]);
});

test("a missing FFT watchdog disarm receipt remains an explicit bounded failure", () => {
  const { f, context: c, controls } = classicFixture();
  c.begin(GENERATION, EPOCH, 48000);
  c.metric_spectrum_guard_stop(GENERATION);
  const unchanged = f.advance();
  f.setTime(2011);
  assert.equal(c.spectrum_measurement_frame(...unchanged), false);
  assert.equal(c.nativeIO.spectrumCleanupState.status, "failed");
  assert.equal(c.nativeIO.spectrumCleanupState.receipt, null);
  assert.equal(c.nativeIO.generation, GENERATION);
  assert.deepEqual(controls.at(-1), ["poll", 0]);
});

function acquire(f) {
  const actual = f.advance();
  assert.equal(f.poll(), false);
  assert.equal(f.evidence().phase, "awaiting-disabled");
  assert.equal(f.evidence().stopWatermark, actual[0]);
  return actual;
}
function disabled(f) {
  const actual = f.advance();
  assert.equal(f.poll(), true);
  assert.equal(f.evidence().status, "completed");
  assert.deepEqual(f.evidence().receipt.value.raw, evidenceRow(actual));
  return actual;
}

for (const [first, last, expected] of [
  [0.125, 67583, { predicate: "first-fractional", first: 0.125, last: 67583 }],
  [67583, 67519, { predicate: "backwards", first: 67583, last: 67519 }],
  [-1, 67583, { predicate: "first-negative", first: -1, last: 67583 }],
  [
    67583,
    17592186044416,
    { predicate: "last-out-of-range", first: 67583, last: 17592186044416 },
  ],
  [
    NaN,
    67583,
    { predicate: "first-nonfinite", first: "nonfinite:nan", last: 67583 },
  ],
  [
    67583,
    Infinity,
    { predicate: "last-nonfinite", first: 67583, last: "nonfinite:+infinity" },
  ],
  [
    -Infinity,
    67583,
    { predicate: "first-nonfinite", first: "nonfinite:-infinity", last: 67583 },
  ],
  [
    undefined,
    67583,
    {
      predicate: "first-unavailable",
      first: "unavailable:invalid-type",
      last: 67583,
    },
  ],
]) {
  test(`FFT first fault retains only exact bookends through cleanup: ${expected.predicate}/${first}`, () => {
    const f = spectrumFixture();
    f.begin();
    const row = [...f.advance()];
    row[0] = first;
    row[30] = last;
    assert.equal(f.poll(row), false);
    const packet = f.packets.find((p) => p[2] === "spectrum-input-rejection");
    assert.deepEqual(packet.slice(0, 6), [
      "native",
      GENERATION,
      "spectrum-input-rejection",
      2,
      EPOCH,
      4,
    ]);
    assert.equal(typeof packet[6], "string");
    assert.ok(packet[6].length <= 192);
    assert.deepEqual(JSON.parse(packet[6]), expected);
    assert.equal(f.io.retentionReader.stats().accepted, 0);
    const second = [...row];
    second[0] = NaN;
    second[30] = Infinity;
    f.poll(second);
    f.request("failed");
    acquire(f);
    disabled(f);
    assert.equal(f.io.release(GENERATION), true);
    assert.equal(
      f.packets.filter((p) => p[2] === "spectrum-input-rejection").length,
      1,
    );
    assert.deepEqual(JSON.parse(packet[6]), expected);
    f.begin(OTHER, EPOCH + 1);
    assert.equal(f.poll(row, GENERATION, EPOCH), false);
    assert.equal(f.io.spectrumInputReason, null);
    const fresh = f.advance();
    f.poll(fresh, OTHER, EPOCH + 1);
    f.poll(fresh, OTHER, EPOCH + 1);
    assert.equal(f.io.retentionReader.stats().accepted, 1);
    assert.equal(
      f.packets.filter((p) => p[2] === "spectrum-input-rejection").length,
      1,
    );
  });
}

test("FFT counter evidence rejects extra bodies, contradictory predicates and invalid operand markers", () => {
  for (const text of [
    "0",
    "null",
    "[]",
    "{",
    JSON.stringify({ predicate: "backwards", first: 1, last: 2 }),
    JSON.stringify({ predicate: "first-nonfinite", first: "NaN", last: 2 }),
    JSON.stringify({ predicate: "backwards", first: 2, last: 1, audio: [] }),
    '{"predicate":"first-nonfinite","first":1e309,"last":2}',
    " ".repeat(193),
  ])
    assert.equal(decodeSpectrumCounterFault(text), null);
});

test("advancing FFT counter bookends discard the acquisition without admitting or acknowledging data", () => {
  const f = spectrumFixture();
  f.begin();
  const row = f.advance();
  const controls = f.controls.length;
  const torn = [...row];
  torn[30] += 64;
  assert.equal(f.poll(torn), false);
  assert.equal(f.io.spectrumInputFailure, false);
  assert.equal(f.io.retentionReader.stats().state, "started");
  assert.equal(f.io.retentionReader.stats().accepted, 0);
  assert.equal(f.controls.length, controls);
  assert.equal(f.io.spectrumCounterHighWater, -1);
  assert.equal(f.poll(), false);
  assert.equal(f.poll(), true);
  assert.equal(f.io.retentionReader.stats().accepted, 1);
  assert.equal(
    f.packets.filter((p) => p[2] === "retention-unstable").length,
    1,
  );
  assert(f.packets.every((p) => p[1] === GENERATION));
  f.request();
  acquire(f);
  disabled(f);
  assert.equal(f.io.release(GENERATION), true);
});

test("actual Max FFT selector discards torn readout and recovers with the executed Gen counter", () => {
  const { f, context: c, packets, controls } = classicFixture();
  c.begin(GENERATION, EPOCH, 48000);
  const row = f.advance();
  const torn = [...row];
  torn[torn.length - 1] += 64;
  const controlCount = controls.length;
  assert.equal(c.spectrum_measurement_frame(...torn), false);
  assert.equal(c.nativeIO.spectrumInputFailure, false);
  assert.equal(controls.length, controlCount);
  assert.equal(c.spectrum_measurement_frame(...row), false);
  assert.equal(c.spectrum_measurement_frame(...row), true);
  assert.equal(packets.filter((p) => p[2] === "spectrum-json").length, 1);
  assert.equal(c.nativeIO.retentionReader.stats().accepted, 1);
});

for (const corruption of ["backwards-bookend", "regressing-cohort"])
  test(`FFT ${corruption} is still rejected rather than retried`, () => {
    const f = spectrumFixture();
    f.begin();
    deliverOne(f);
    const row = [...f.frame];
    if (corruption === "backwards-bookend") row[30]--;
    else {
      row[0] -= 64;
      row[30] += 64;
    }
    assert.equal(f.poll(row), false);
    assert.equal(f.io.spectrumInputFailure, true);
    assert.equal(f.io.retentionReader.stats().accepted, 1);
    assert.equal(
      f.packets.filter((p) => p[2] === "retention-unstable").length,
      0,
    );
  });

for (const outcome of ["complete", "failed", "cancelled"])
  test(`advancing FFT cleanup bookends cannot fabricate a ${outcome} watermark or disabled receipt`, () => {
    const f = spectrumFixture();
    f.begin();
    deliverOne(f);
    const reader = f.io.retentionReader;
    f.request(outcome);
    const controls = f.controls.length;
    const watermark = [...f.advance()];
    watermark[30] += 64;
    assert.equal(f.poll(watermark), false);
    assert.equal(f.evidence().status, "pending");
    assert.equal(f.evidence().stopWatermark, null);
    assert.equal(f.controls.length, controls);
    acquire(f);
    const receipt = [...f.advance()];
    receipt[30] += 64;
    assert.equal(f.poll(receipt), false);
    assert.equal(f.evidence().status, "pending");
    assert.equal(f.evidence().receipt.available, false);
    assert.equal(f.io.generation, GENERATION);
    disabled(f);
    assert.equal(f.evidence().outcome, outcome);
    assert.equal(reader.stats().accepted, 1);
    assert.equal(f.io.release(GENERATION), true);
  });

test("continually advancing FFT acquisitions still expire the original cleanup deadline", () => {
  const f = spectrumFixture();
  f.begin();
  deliverOne(f);
  f.request();
  const torn = [...f.advance()];
  torn[30] += 64;
  assert.equal(f.poll(torn), false);
  assert.equal(f.evidence().deadlineMs, 100);
  f.setTime(101);
  assert.equal(f.poll(torn), false);
  assert.equal(f.evidence().status, "failed");
  assert.equal(f.evidence().receipt.available, false);
  const evidence = f.evidence();
  assert.equal(evidence.diagnosticOnly, true);
  assert.equal(f.io.release(GENERATION), true);
  assert.equal(evidence.status, "failed");
  assert.equal(evidence.receipt.available, false);
});

for (const rate of [44100, 48000])
  for (const outcome of ["complete", "failed", "cancelled"])
    test(`${rate}/${outcome}: sole retained reader atomically stops only after actual fresh disabled DSP`, () => {
      const f = spectrumFixture({ rate });
      f.begin();
      deliverOne(f);
      const reader = f.io.retentionReader;
      assert.deepEqual(f.controls.slice(-2), [
        ["measurementReadSequence", 2],
        ["measurementAcknowledged", 1],
      ]);
      const controls = f.controls.length;
      assert.equal(f.request(outcome), true);
      const queued = f.evidence();
      assert.equal(queued.status, "pending");
      assert.equal(queued.stopWatermark, null);
      assert.equal(queued.watermarkReceipt.available, false);
      assert.equal(queued.receipt.available, false);
      assert.equal(f.io.retentionReader, reader);
      assert.equal(f.poll(), false);
      assert.equal(f.controls.length, controls);
      f.setTime(20);
      const captured = acquire(f);
      const watermark = f.evidence().watermarkReceipt.value;
      assert.deepEqual(watermark.raw, evidenceRow(captured));
      assert.equal(watermark.nativeSourceCounter, captured[0]);
      assert.equal(watermark.observedHostReceiptMs, 20);
      assert.equal(watermark.raw[1], EPOCH);
      assert.equal(f.evidence().receipt.available, false);
      assert.equal(f.evidence().deadlineMs, 100);
      assert.equal(f.evidence().requestedHostMs, 10);
      assert.equal(f.poll(), false);
      f.setTime(22);
      const zero = disabled(f);
      const evidence = f.evidence();
      assert.equal(evidence.phase, "disabled-confirmed");
      assert.equal(evidence.outcome, outcome);
      assert.equal(evidence.diagnosticOnly, outcome !== "complete");
      assert.equal(evidence.watermarkReceipt.value, watermark);
      assert.equal(evidence.receipt.value.nativeSourceCounter, zero[0]);
      assert.equal(evidence.receipt.value.counterBefore, zero[0]);
      assert.equal(evidence.receipt.value.counterAfter, zero.at(-1));
      assert.equal(evidence.receipt.value.observedHostReceiptMs, 22);
      assert(zero[0] > evidence.stopWatermark);
      assert.equal(reader.stats().accepted, 1);
      assert.equal(
        reader.stats().state,
        outcome === "complete" ? "completed" : outcome,
      );
      assert.equal(f.io.generation, GENERATION);
      assert.equal(f.io.retentionEpoch, EPOCH);
      assert.deepEqual(f.controls.slice(controls), [["measurementEpoch", 0]]);
      assert.deepEqual(
        f.packets
          .filter((p) => p[2] === "spectrum-cleanup-state")
          .map((p) => p[4]),
        [0, 1, 2, 3],
      );
      assert.equal(f.io.release(GENERATION), true);
      assert.equal(f.evidence(), false);
      assert.equal(f.poll(zero), false);
    });

test("no delivered FFT records is not resource-disarm denial or an observation-success claim", () => {
  const f = spectrumFixture();
  f.begin();
  f.request();
  acquire(f);
  disabled(f);
  assert.equal(f.packets.filter((p) => p[2] === "spectrum").length, 0);
  assert.equal("sourceCoverage" in f.evidence(), false);
  assert.equal("observation" in f.evidence(), false);
});

for (const [kind, value] of [
  ["nan", Number.NaN],
  ["infinite", Number.POSITIVE_INFINITY],
  ["huge", 1e200],
  ["string", "private bearer token"],
  ["null", null],
])
  for (const index of [11, 12, 13, 14, 15, 16])
    test(`active payload ${kind} cell ${index}: malformed FFT data fails only the family and preserves confirmed cleanup`, () => {
      const f = spectrumFixture();
      f.begin();
      deliverOne(f);
      const reader = f.io.retentionReader;
      const row = [...f.advance()];
      row[index] = value;
      const acks = f.controls.filter(
        (control) => control[0] === "measurementAcknowledged",
      ).length;
      assert.equal(f.poll(row), false);
      assert.equal(reader.stats().state, "failed");
      assert.equal(reader.stats().accepted, 1);
      assert.equal(f.io.spectrumInputFailure, false);
      assert.equal(
        f.packets.some((packet) => packet[2] === "ioError"),
        false,
      );
      const rejection = f.packets.find(
        (packet) => packet[2] === "retention-rejection",
      );
      assert(rejection);
      assert.equal(
        decodeRetentionRejection(rejection.slice(3)).readerReason,
        "invalid_numeric",
      );
      assert.doesNotMatch(JSON.stringify(f.packets), /private|bearer|token/);
      assert.equal(
        f.controls.filter((control) => control[0] === "measurementAcknowledged")
          .length,
        acks,
      );
      assert.equal(f.request("failed"), true);
      acquire(f);
      disabled(f);
      assert.equal(f.evidence().diagnosticOnly, true);
      assert.equal(reader.stats().state, "failed");
      assert.equal(reader.stats().accepted, 1);
    });

test("active malformed FIFO ownership is shared corruption, not a local metric-value failure", () => {
  const f = spectrumFixture();
  f.begin();
  deliverOne(f);
  const row = [...f.advance()];
  row[4] = row[27] = Number.NaN;
  assert.equal(f.poll(row), false);
  assert.equal(f.io.retentionReader.stats().accepted, 1);
  assert.equal(
    f.packets.some((packet) => packet[2] === "ioError"),
    true,
  );
});

for (const phase of ["acquiring", "disabled"])
  for (const corruption of [
    "counter",
    "nan",
    "fractional",
    "foreign",
    "footer",
    "abi",
    "arity",
    "body",
  ])
    test(`${phase}/${corruption}: malformed owned source is terminal and never ACKed or admitted`, () => {
      const f = spectrumFixture();
      f.begin();
      deliverOne(f);
      f.request();
      if (phase === "disabled") acquire(f);
      const row = [...f.advance()];
      if (corruption === "counter") row[30]--;
      if (corruption === "nan") row[0] = row[30] = Number.NaN;
      if (corruption === "fractional") row[0] = row[30] = row[0] + 0.5;
      if (corruption === "foreign") row[2] = row[29] = EPOCH + 1;
      if (corruption === "footer") row[28]++;
      if (corruption === "abi") row[1] = 9;
      if (corruption === "arity") row.pop();
      if (corruption === "body") row[phase === "disabled" ? 11 : 3] = 0.5;
      const acks = f.controls.filter(
        (c) => c[0] === "measurementAcknowledged",
      ).length;
      assert.equal(f.poll(row), false);
      assert.equal(f.evidence().status, "failed");
      assert.equal(f.evidence().diagnosticOnly, true);
      assert.equal(f.evidence().receipt.available, false);
      assert.equal(
        f.evidence().watermarkReceipt.available,
        phase === "disabled",
      );
      assert.equal(f.poll(f.advance()), false);
      assert.equal(f.evidence().status, "failed");
      assert.equal(
        f.controls.filter((c) => c[0] === "measurementAcknowledged").length,
        acks,
      );
      assert.deepEqual(f.controls.at(-1), ["measurementEpoch", 0]);
      assert.equal(f.io.generation, GENERATION);
    });

for (const phase of ["acquiring", "disabled"])
  test(`${phase}: fixed caller deadline expires without fabricated source evidence or age renewal`, () => {
    const f = spectrumFixture();
    f.begin();
    deliverOne(f);
    f.request("complete", 40);
    if (phase === "disabled") acquire(f);
    const receipt = f.evidence().watermarkReceipt;
    for (const time of [20, 30, 39]) {
      f.setTime(time);
      assert.equal(f.io.spectrumCleanupTick(GENERATION, EPOCH), true);
      assert.equal(f.evidence().deadlineMs, 40);
      assert.equal(f.evidence().requestedHostMs, 10);
      assert.equal(f.evidence().watermarkReceipt.value, receipt.value);
      assert.equal(f.request("complete", 200), false);
    }
    f.setTime(40);
    assert.equal(f.io.spectrumCleanupTick(GENERATION, EPOCH), false);
    assert.equal(f.evidence().reason, "deadline");
    assert.equal(f.evidence().receipt.available, false);
    assert.equal(f.evidence().stopWatermark === null, phase === "acquiring");
    assert.equal(f.poll(f.advance()), false);
    assert.equal(f.evidence().status, "failed");
  });

test("stale generations are ignored, same-generation epoch forgery is fatal, and replacement has no old receipts", () => {
  const f = spectrumFixture();
  f.begin();
  deliverOne(f);
  f.request();
  const row = f.advance();
  assert.equal(f.poll(row, OTHER), false);
  assert.equal(f.evidence().status, "pending");
  assert.equal(f.poll(row, GENERATION, EPOCH + 1), false);
  assert.equal(f.evidence().status, "failed");
  f.io.release(GENERATION);
  assert.equal(f.begin(OTHER, EPOCH + 1), true);
  assert.equal(f.poll(row), false);
  assert.equal(f.evidence(), false);
  assert.equal(f.io.spectrumCleanupEvidence(OTHER, EPOCH + 1), false);
});

test("a settling FFT slot with the next hop's energy and bounds is retried without ACK", () => {
  const f = spectrumFixture();
  f.begin();
  const row = f.advance();
  f.poll(row);
  const split = [...row];
  split[13] = 0.000004036506949;
  split[14] += 2048;
  split[15] += 2048;
  const controls = f.controls.length;
  assert.equal(f.poll(split), false);
  assert.equal(f.controls.length, controls);
  assert.equal(f.io.retentionReader.stats().state, "started");
  assert.equal(f.poll(row), false);
  assert.equal(f.poll(row), true);
  assert.equal(f.io.retentionReader.stats().accepted, 1);
});

test("the old FFT request with the next payload waits for a coherent page before ACK", () => {
  const f = spectrumFixture();
  f.begin();
  f.advance();
  f.poll();
  f.poll();
  const second = f.advance();
  f.poll();
  assert.equal(f.poll(), true);
  const third = f.advance();
  const torn = [...third];
  for (const i of [3, 5, 26, 28]) torn[i] = second[i];
  const controls = f.controls.length;
  assert.equal(f.poll(torn), false);
  assert.equal(f.controls.length, controls);
  assert.equal(f.io.retentionReader.stats().state, "started");
  // Live also advanced only the payload's duplicated sample bounds.
  const split = [...torn];
  for (const i of [6, 7, 11, 12, 13]) split[i] = second[i];
  assert.equal(f.poll(split), false);
  assert.equal(f.controls.length, controls);
  assert.equal(f.io.retentionReader.stats().state, "started");
  assert.equal(f.poll(third), false);
  assert.deepEqual(f.controls.at(-1), ["measurementAcknowledged", 2]);
  assert.equal(f.poll(third), true);
  assert.deepEqual(
    f.packets.filter((p) => p[2] === "spectrum").map((p) => p[7]),
    [67584, 69632, 71680],
  );
});

test("a new FFT header over the previous hop's samples cannot settle or release a slot", () => {
  const f = spectrumFixture();
  f.begin();
  const first = f.advance();
  f.poll();
  assert.equal(f.poll(), true);
  const second = f.advance();
  const torn = [...second];
  for (const i of [6, 7, ...Array.from({ length: 15 }, (_, j) => j + 11)])
    torn[i] = first[i];
  f.poll(torn);
  f.poll(torn);
  assert.equal(f.io.retentionReader.stats().accepted, 1);
  assert.equal(f.controls.at(-1)[0], "measurementReadSequence");
  assert.equal(f.poll(second), false);
  assert.equal(f.poll(second), true);
  assert.deepEqual(
    f.packets.filter((p) => p[2] === "spectrum").map((p) => p[7]),
    [67584, 69632],
  );
});

test("FFT readback between frame boundaries catches up after missed polls", () => {
  const { f, context: c, packets } = classicFixture();
  c.begin(GENERATION, EPOCH, 48000);
  function poll(bank) {
    c.spectrum_measurement_frame(...bank);
    c.spectrum_measurement_frame(...bank);
  }
  poll(f.advance());
  poll(f.advance());
  f.advance();
  f.advance();
  poll(f.readback());
  assert.deepEqual(
    packets
      .filter((p) => p[2] === "spectrum-json")
      .map((p) => JSON.parse(p[3])[4]),
    [67584, 69632, 71680, 73728],
  );
});

test("a torn FFT successor is requested separately, never acknowledged with its predecessor", () => {
  const { f, context: c, packets, controls } = classicFixture();
  c.begin(GENERATION, EPOCH, 48000);
  for (let frame = 0; frame < 2; frame++) {
    const bank = f.advance();
    c.spectrum_measurement_frame(...bank);
    c.spectrum_measurement_frame(...bank);
  }
  f.advance();
  const pair = f.advance();
  const torn = [...pair];
  torn[torn.length - 2] = 0;
  assert.equal(c.spectrum_measurement_frame(...pair), false);
  assert.equal(c.spectrum_measurement_frame(...torn), true);
  assert.deepEqual(controls.at(-1), ["measurementReadSequence", 4]);
  const retry = f.advance();
  assert.equal(c.spectrum_measurement_frame(...retry), false);
  assert.deepEqual(controls.at(-1), ["measurementAcknowledged", 3]);
  assert.equal(c.spectrum_measurement_frame(...retry), true);
  assert.deepEqual(controls.at(-1), ["measurementReadSequence", 6]);
  assert.deepEqual(
    packets
      .filter((p) => p[2] === "spectrum-json")
      .map((p) => JSON.parse(p[3])[4]),
    [67584, 69632, 71680, 73728, 75776],
  );
  c.spectrum_measurement_frame(...f.advance());
  assert.deepEqual(controls.at(-1), ["measurementAcknowledged", 5]);
});

test("overflow is a failed FFT family, but actual cleared FIFO still provides genuine resource-disarm evidence", () => {
  const f = spectrumFixture();
  f.begin();
  for (let n = 0; n < 129; n++) f.advance();
  f.poll();
  const reader = f.io.retentionReader;
  assert.equal(reader.stats().reason, "unread_capacity_overflow");
  f.request();
  acquire(f);
  disabled(f);
  assert.equal(reader.stats().state, "failed");
  assert.equal(f.evidence().receipt.value.raw[9], 0);
  assert(!f.packets.some((p) => p[2] === "ioError"));
});

for (const behavior of ["reject", "throw"])
  test(`synchronous owned forwarding ${behavior} never ACKs or invents a second reader`, () => {
    const f = spectrumFixture({
      send: (packet) => {
        if (packet[2] !== "spectrum") return;
        if (behavior === "throw") throw new Error("private forwarding failure");
        return false;
      },
    });
    f.begin();
    f.advance();
    const reader = f.io.retentionReader;
    f.poll();
    assert.equal(f.poll(), false);
    assert.equal(f.io.retentionReader, reader);
    assert.equal(reader.stats().accepted, 0);
    assert.equal(reader.stats().state, "failed");
    assert(!f.packets.some((p) => p[2] === "ioError"));
    assert(
      !f.controls.some((c) => c[0] === "measurementAcknowledged" && c[1] > 0),
    );
    assert.doesNotMatch(
      JSON.stringify(f.packets),
      /private|forwarding failure/,
    );
    f.request("failed");
    acquire(f);
    disabled(f);
  });

for (const stage of [0, 1, 2, 3])
  test(`cleanup event ${stage} delivery failure disables source and remains diagnostic-only`, () => {
    let reject = true;
    const f = spectrumFixture({
      send: (packet) => {
        if (
          reject &&
          packet[2] === "spectrum-cleanup-state" &&
          packet[4] === stage
        ) {
          reject = false;
          throw new Error("private event secret");
        }
      },
    });
    f.begin();
    deliverOne(f);
    if (stage < 2) assert.throws(() => f.request(), /private event secret/);
    else {
      f.request();
      if (stage === 3) acquire(f);
      f.advance();
      assert.throws(() => f.poll(), /private event secret/);
    }
    assert.equal(f.evidence().status, "failed");
    assert.equal(f.evidence().reason, "event_delivery_failed");
    assert.equal(f.evidence().diagnosticOnly, true);
    assert.equal(f.evidence().receipt.available, stage === 3);
    assert.equal(f.io.retentionReader, null);
    assert.deepEqual(f.controls.at(-1), ["measurementEpoch", 0]);
    assert.doesNotMatch(JSON.stringify(f.evidence()), /private|secret/);
    assert.deepEqual(f.diagnostics, [
      "native_io_spectrum_cleanup_event_failed",
    ]);
  });

test("control delivery failure cannot become a completed receipt when a later disabled row arrives", () => {
  const f = spectrumFixture({
    control: ([name, value]) => {
      if (name === "measurementEpoch" && value === 0)
        throw new Error("private control failure");
    },
  });
  f.begin();
  deliverOne(f);
  f.request();
  f.advance();
  assert.throws(() => f.poll(), /private control failure/);
  assert.equal(f.evidence().reason, "control_failed");
  assert.equal(f.evidence().status, "failed");
  assert.equal(f.poll(f.advance()), false);
});

for (const value of ["throw", "nan", "regress"])
  test(`host clock ${value} fails without source-counter substitution`, () => {
    let bad = false;
    const f = spectrumFixture({
      now: (time) => {
        if (!bad) return time;
        if (value === "throw") throw new Error("private clock failure");
        return value === "nan" ? Number.NaN : 9;
      },
    });
    f.begin();
    deliverOne(f);
    f.request();
    bad = true;
    if (value === "throw")
      assert.throws(
        () => f.io.spectrumCleanupTick(GENERATION, EPOCH),
        /private clock failure/,
      );
    else assert.equal(f.io.spectrumCleanupTick(GENERATION, EPOCH), false);
    assert.equal(f.evidence().status, "failed");
    assert.equal(f.evidence().stopWatermark, null);
    assert.equal(f.evidence().receipt.available, false);
    assert.doesNotMatch(JSON.stringify(f.evidence()), /private/);
  });

for (const phase of ["queued", "acquired", "completed", "control"])
  test(`reentrant replacement at ${phase} cannot disable, fail or ACK the new owner`, () => {
    let replace = true;
    function replacement(io) {
      replace = false;
      assert.equal(io.release(GENERATION), true);
      assert.equal(io.begin(OTHER, EPOCH + 1, 48000), true);
    }
    const f = spectrumFixture({
      send: (packet, io) => {
        const stage = { queued: 0, acquired: 2, completed: 3 }[phase];
        if (
          replace &&
          packet[2] === "spectrum-cleanup-state" &&
          packet[4] === stage
        )
          replacement(io);
      },
      control: ([name, value], io) => {
        if (
          replace &&
          phase === "control" &&
          name === "measurementEpoch" &&
          value === 0
        ) {
          replacement(io);
          throw new Error("old callback failure");
        }
      },
    });
    f.begin();
    deliverOne(f);
    if (phase === "queued") assert.equal(f.request(), false);
    else {
      f.request();
      f.advance();
      if (phase === "control")
        assert.throws(() => f.poll(), /old callback failure/);
      else {
        f.poll();
        if (phase === "completed") f.poll(f.advance());
      }
    }
    assert.equal(f.io.generation, OTHER);
    assert.equal(f.io.retentionEpoch, EPOCH + 1);
    assert.equal(f.io.retentionReader.stats().state, "started");
    assert.deepEqual(
      f.controls.filter((control) => control[0] === "measurementEpoch").at(-1),
      ["measurementEpoch", EPOCH + 1],
    );
    assert.equal(f.evidence(), false);
  });

test("early release explicitly fails while owner is retained; no completed/stopped substitute", () => {
  let observed = false;
  const f = spectrumFixture({
    send: (packet, io) => {
      if (packet[2] === "spectrum-cleanup-state" && packet[4] === 4)
        observed = io.generation === GENERATION && io.retentionEpoch === EPOCH;
    },
  });
  f.begin();
  f.request();
  assert.equal(f.io.release(GENERATION), true);
  assert.equal(observed, true);
  assert.equal(f.io.generation, null);
  assert(!f.packets.some((p) => p[2] === "stopped"));
});

test("receipts are fixed-size immutable slots and explicit getters never refresh acquisition age", () => {
  const f = spectrumFixture();
  f.begin();
  deliverOne(f);
  f.request();
  acquire(f);
  disabled(f);
  const evidence = f.evidence(),
    count = f.packets.length;
  assert(Object.isFrozen(evidence));
  for (const name of ["watermarkReceipt", "receipt"]) {
    assert(Object.isFrozen(evidence[name]));
    assert(Object.isFrozen(evidence[name].value));
    assert(Object.isFrozen(evidence[name].value.raw));
    assert.throws(() => {
      evidence[name].value.raw[0] = 0;
    }, TypeError);
  }
  assert(JSON.stringify(evidence).length < 4096);
  for (let n = 0; n < 100; n++) {
    f.setTime(1000 + n);
    assert.deepEqual(f.evidence(), evidence);
    assert.equal(f.poll(f.advance()), false);
  }
  assert.equal(f.packets.length, count);
});

test("executed counter tap preserves all production Gen outputs and crosses split-counter carry exactly", () => {
  const source = retainedNativeSpectrumSource({ stereo: true });
  const plain = genModel(source.code, source.outputs);
  const tapped = genModel(
    `${source.code}\nout${source.outputs + 1} = sourceClock;`,
    source.outputs + 1,
  );
  for (let n = 0; n < 4096; n++) {
    const counter = 1048576 - 2048 + n;
    const args = [
      0,
      0,
      0,
      0,
      n % 2048,
      counter % 1048576,
      Math.floor(counter / 1048576),
    ];
    const actual = tapped.step(...args);
    assert.deepEqual(actual.slice(0, -1), plain.step(...args));
    assert.equal(actual.at(-1), counter);
  }
});

test("compact new-path diagnostics are bounded, redacted, throttled and reject former framing", () => {
  const f = spectrumFixture({ deferControls: true });
  f.begin();
  for (let t = 0; t <= 1000; t += 10) {
    f.setTime(t);
    f.poll(f.advance());
  }
  const snapshots = f.packets.filter((p) => p[2] === "retention-snapshot");
  assert.equal(snapshots.length, 5);
  for (const p of snapshots) {
    assert.equal(p.length - 3, RETENTION_SNAPSHOT_LENGTH);
    const decoded = decodeRetentionSnapshot(p.slice(3));
    assert.equal(decoded.family, 2);
    assert(decoded.readbacks.length <= 3);
    assert(decoded.readbacks.every((r) => r.cells.length <= 22));
  }
  assert.equal(decodeRetentionSnapshot(Array(188).fill(0)), null);
  assert.equal(decodeRetentionRejection(Array(187).fill(0)), null);
  assert.equal(decodeIORejection(Array(71).fill(0)), null);
  const bad = spectrumFixture();
  bad.begin();
  const raw = bad.advance();
  const corrupted = [...raw];
  corrupted[11] = "private bearer token";
  bad.poll(corrupted);
  const rejection = bad.packets.find(
    (packet) => packet[2] === "retention-rejection",
  );
  assert.equal(
    decodeRetentionRejection(rejection.slice(3)).readerReadbacks.at(-1)
      .cells[10],
    "invalid:string",
  );
  assert.doesNotMatch(JSON.stringify(bad.packets), /private|bearer|token/);
  const invalidMetadata = spectrumFixture();
  invalidMetadata.begin();
  invalidMetadata.io.spectrumDiagnostics([0, "private bearer token", 0, 0, 0]);
  assert.doesNotMatch(
    JSON.stringify(invalidMetadata.packets),
    /private|bearer|token/,
  );
  const io = invalidMetadata.packets.find((p) => p[2] === "io-rejection");
  assert.equal(io.length - 3, IO_REJECTION_LENGTH);
  assert.equal(decodeIORejection(io.slice(3)).nativeEpoch, EPOCH);
  assert.equal(RETENTION_REJECTION_LENGTH, 139);
});

test("single new Max entry owns real numeric banks and the explicit evidence/tick/release selectors", () => {
  const { f, context: c, packets, controls, setThrowGetter } = classicFixture();
  c.begin(GENERATION, EPOCH, 48000);
  f.advance();
  c.spectrum_measurement_frame(...f.frame);
  c.spectrum_measurement_frame(...f.frame);
  const before = controls.length;
  assert.equal(
    c.request_spectrum_stop(GENERATION, EPOCH, "complete", 100),
    true,
  );
  assert.equal(controls.length, before);
  f.setTime(20);
  const watermark = f.advance();
  assert.equal(c.spectrum_measurement_frame(...watermark), false);
  f.setTime(23);
  const zero = f.advance();
  assert.equal(c.spectrum_measurement_frame(...zero), true);
  assert(!packets.some((p) => p[0] === "native_metric_spectrum_cleanup"));
  c.spectrum_cleanup_evidence(GENERATION, EPOCH);
  const evidence = JSON.parse(packets.at(-1)[1]);
  assert.equal(packets.at(-1)[0], "native_metric_spectrum_cleanup");
  assert.deepEqual(evidence.watermarkReceipt.value.raw, evidenceRow(watermark));
  assert.deepEqual(evidence.receipt.value.raw, evidenceRow(zero));
  assert.equal(
    evidence.watermarkReceipt.value.nativeSourceCounter,
    watermark[0],
  );
  assert.equal(evidence.receipt.value.nativeSourceCounter, zero[0]);
  assert.equal(evidence.receipt.value.observedHostReceiptMs, 23);
  setThrowGetter(true);
  assert.throws(
    () => c.spectrum_cleanup_evidence(GENERATION, EPOCH),
    /private getter/,
  );
  setThrowGetter(false);
  c.spectrum_cleanup_evidence(GENERATION, EPOCH);
  assert.deepEqual(JSON.parse(packets.at(-1)[1]), evidence);
  assert.equal(c.release(GENERATION), true);
  assert.equal(c.spectrum_cleanup_evidence(GENERATION, EPOCH), false);
  assert.equal(c.stop, undefined);
  assert.equal(c.measurement_frame, undefined);
  assert.equal(c.envelope_frame, undefined);
});

for (const phase of ["active", "acquiring", "disabled", "completed"])
  test(`Max deletion during ${phase} never fabricates resource confirmation`, () => {
    const { f, context: c, packets } = classicFixture();
    c.begin(GENERATION, EPOCH, 48000);
    f.advance();
    c.spectrum_measurement_frame(...f.frame);
    if (phase !== "active")
      c.request_spectrum_stop(GENERATION, EPOCH, "cancelled", 100);
    if (["disabled", "completed"].includes(phase))
      c.spectrum_measurement_frame(...f.advance());
    if (phase === "completed") c.spectrum_measurement_frame(...f.advance());
    c.notifydeleted();
    assert.equal(c.nativeIO.retentionReader, null);
    assert.equal(f.advance()[2], 0);
    assert(!packets.some((p) => p[2] === "stopped"));
    const stages = packets
      .filter((p) => p[2] === "spectrum-cleanup-state")
      .map((p) => p[4]);
    if (phase !== "completed") assert(!stages.includes(3));
  });

test("only clock/spectrum metric-v1 can load; no versions, opt-ins, coupled capture, or latest/raw20 fallback", () => {
  for (const args of [
    ["spectrum", 2, "retention-v1", "spectrum-cleanup-v5"],
    ["spectrum", 2],
    ["envelope", "metric-v1"],
    ["clock", 1],
  ])
    assert.throws(
      () => classicFixture("spectrum", args),
      /unsupported_metric_io_mode|invalid_native_io_mode/,
    );
  for (const options of [
    { retainedMeasurements: true },
    { spectrumCleanupV5: true },
    2,
  ])
    assert.throws(
      () =>
        new NativeMessageIO(
          "spectrum",
          () => {},
          () => {},
          () => {},
          options,
        ),
      /invalid_metric_io_options/,
    );
  const f = spectrumFixture();
  for (const method of [
    "stop",
    "stopSpectrumV5",
    "releaseSpectrumV5",
    "retainedFrame",
    "arm",
    "configureV2",
    "configurationFrame",
    "envelope",
  ])
    assert.equal(f.io[method], undefined);
  const parse = createRequire(require.resolve("eslint/package.json"))(
    "espree",
  ).parse;
  parse(
    readFileSync(
      new URL("./audio_listener_native_io.js", import.meta.url),
      "utf8",
    ),
    { ecmaVersion: 5 },
  );
});
