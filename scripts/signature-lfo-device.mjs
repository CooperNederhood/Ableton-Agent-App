import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename } from "node:path";
import { decodeAmxd, encodeAmxd, freezeAmxd } from "./max-device-publisher.mjs";
import { genDocument } from "../max-patches/audio-listener/native-source.mjs";
import {
  lfoRateExponent,
  lfoRateMaxHz,
} from "../packages/shared/dist/lfo-rate.js";

export const lfoDeviceFile = "Signature LFO.amxd";
export async function buildSignatureLfo() {
  const template = decodeAmxd(
    await readFile(
      new URL(
        "../max-patches/audio-listener/audio-effect-template.amxd",
        import.meta.url,
      ),
    ),
  );
  const boxes = [],
    lines = [],
    parameters = {};
  const add = (id, text, attrs = {}) => {
    const n = boxes.length;
    boxes.push({
      box: {
        id,
        varname: id,
        maxclass: "newobj",
        patching_rect: [
          10 + (n % 6) * 130,
          12 + Math.floor(n / 6) * 40,
          125,
          22,
        ],
        ...(text ? { text } : {}),
        ...attrs,
      },
    });
  };
  const connect = (a, b, inlet = 0, outlet = 0) =>
    lines.push({ patchline: { source: [a, outlet], destination: [b, inlet] } });
  const present = (x, y, w, h) => ({
    presentation: 1,
    presentation_rect: [x, y, w, h],
  });
  add("lcd", null, {
    maxclass: "panel",
    background: 1,
    ignoreclick: 1,
    border: 0,
    rounded: 0,
    mode: 0,
    saved_attribute_attributes: {
      bgfillcolor: { expression: "themecolor.live_lcd_bg" },
    },
    ...present(4, 3, 202, 103),
  });
  add("divider", null, {
    maxclass: "panel",
    background: 1,
    ignoreclick: 1,
    border: 0,
    rounded: 0,
    mode: 0,
    saved_attribute_attributes: {
      bgfillcolor: { expression: "themecolor.live_lcd_frame" },
    },
    ...present(4, 88, 202, 1),
  });
  const lcdLabel = (id, text, x, y, w) =>
    add(id, null, {
      maxclass: "live.comment",
      text,
      ignoreclick: 1,
      saved_attribute_attributes: {
        bgcolor: { expression: "themecolor.live_lcd_bg" },
        textcolor: { expression: "themecolor.live_lcd_control_fg" },
      },
      ...present(x, y, w, 16),
    });
  const parameter = (id, name, min, max, initial, integer = false, ui) => {
    const choices = ui?.choices;
    add(id, null, {
      maxclass:
        id === "shape"
          ? "live.menu"
          : choices
            ? "live.tab"
            : ui
              ? ui.number
                ? "live.numbox"
                : "live.dial"
              : "live.numbox",
      ...(id === "shape" && { appearance: 1 }),
      ...(ui?.number && { appearance: 4 }),
      ...(id === "sync" && { num_lines_presentation: 2 }),
      parameter_enable: 1,
      ...(ui && present(...ui.rect)),
      saved_attribute_attributes: {
        ...(ui?.borderless && {
          bordercolor: { expression: "themecolor.live_lcd_bg" },
        }),
        valueof: {
          parameter_longname: name,
          parameter_shortname: ui?.label ?? name,
          parameter_type: choices ? 2 : integer ? 1 : 0,
          ...(ui && !choices && { parameter_unitstyle: id === "free" ? 3 : 1 }),
          ...(id === "free" && { parameter_exponent: lfoRateExponent }),
          ...(ui?.percent && { parameter_unitstyle: 5 }),
          ...(choices && { parameter_enum: choices, parameter_unitstyle: 9 }),
          parameter_mmin: min,
          parameter_mmax: max,
          parameter_initial_enable: 1,
          parameter_initial: [initial],
        },
      },
    });
    parameters[id] = [name, name, 0];
  };
  parameter("shape", "Shape", 0, 6, 0, true, {
    choices: ["Sine", "Up", "Down", "Triangle", "Square", "Random", "Bin"],
    borderless: true,
    rect: [4, 90, 46, 16],
  });
  parameter("free", "Rate Hz", 0, lfoRateMaxHz, 0.6, false, {
    label: "Rate",
    rect: [2, 114, 44, 50],
  });
  parameter("sync", "Sync", 0, 1, 0, true, {
    choices: ["Hz", "Sync"],
    rect: [47, 122, 25, 29],
  });
  parameter("beats", "Beats", 0.0625, 16, 2, false, {
    label: "Beats",
    rect: [2, 114, 44, 50],
  });
  parameter("depth", "Depth", 0, 100, 100, false, {
    percent: true,
    rect: [73, 114, 42, 50],
  });
  parameter("offset", "Offset", -100, 100, 0, false, {
    percent: true,
    rect: [117, 114, 42, 50],
  });
  parameter("phase", "Phase", 0, 100, 0, false, {
    percent: true,
    rect: [162, 114, 44, 50],
  });
  lcdLabel("targetName", "Unmapped", 4, 3, 110);
  parameter("low", "Low", 0, 100, 0, false, {
    percent: true,
    number: true,
    rect: [115, 3, 44, 16],
  });
  parameter("high", "High", 0, 100, 100, false, {
    percent: true,
    number: true,
    rect: [161, 3, 45, 16],
  });
  lcdLabel("jitterLabel", "Jitter", 52, 90, 28);
  parameter("jitter", "Jitter", 0, 100, 0, false, {
    percent: true,
    number: true,
    borderless: true,
    rect: [80, 90, 44, 16],
  });
  lcdLabel("smoothLabel", "Smooth", 126, 90, 36);
  parameter("smooth", "Smooth", 0, 100, 0, false, {
    percent: true,
    number: true,
    borderless: true,
    rect: [162, 90, 44, 16],
  });
  for (const [id, name, min, max, init] of [
    ["destination", "Target Device", 0, 4095, 0],
    ["parameter", "Target Parameter", 0, 4095, 0],
    ["cmd", "Signature LFO Command", 0, 32767, 0],
    ["ack", "Signature LFO Ack", -32767, 32767, 0],
    ["boundDevice", "Bound Device", -2, 4095, -2],
    ["boundParameter", "Bound Parameter", -1, 4095, -1],
  ])
    parameter(id, name, min, max, init, true);
  add("in", "plugin~");
  add("out", "plugout~");
  connect("in", "out");
  connect("in", "out", 1, 1);
  add("tempoPath", "live.path live_set");
  add("tempoObs", "live.observer @property tempo");
  add("clock", "pak 0.6 0 2. 120.");
  add("freq", "expr (1 - $i2) * $f1 + $i2 * $f4 / (60. * max(0.0625\\, $f3))");
  connect("free", "clock");
  connect("sync", "clock", 1);
  connect("beats", "clock", 2);
  connect("tempoObs", "clock", 3);
  connect("clock", "freq");
  const dsp = await readFile(
    new URL("../max-patches/signature-lfo/oscillator.genexpr", import.meta.url),
    "utf8",
  );
  add("wave", "gen~", {
    patcher: genDocument(dsp, 7, 1).patcher,
    numinlets: 7,
    numoutlets: 1,
    outlettype: ["signal"],
  });
  for (const [inlet, control] of [
    "freq",
    "shape",
    "depth",
    "offset",
    "phase",
    "jitter",
    "smooth",
  ].entries()) {
    add(`${control}Signal`, "sig~");
    connect(control, `${control}Signal`);
    connect(`${control}Signal`, "wave", inlet);
  }
  add("scale", "scale~ -1. 1. 0. 1.");
  connect("wave", "scale");
  for (const [id, inlet] of [
    ["low", 3],
    ["high", 4],
  ]) {
    add(`${id}Ratio`, "* 0.01");
    connect(id, `${id}Ratio`);
    connect(`${id}Ratio`, "scale", inlet);
  }
  add("scope", null, {
    maxclass: "live.scope~",
    ...present(4, 19, 202, 68),
    mode: 0,
    range: [-1.12, 1.12],
    samples: 192000,
    interval: 40,
    rounded: 0,
    grid: 0,
    line_width: 1.5,
    ignoreclick: 1,
  });
  connect("wave", "scope");
  add("remote", "live.remote~", {
    saved_object_attributes: { _persistence: 1 },
  });
  add("native", "scale~ 0. 1. 0. 1.");
  connect("scale", "native");
  connect("native", "remote");
  add("binding", "live.object", {
    saved_object_attributes: { _persistence: 1 },
  });
  add("js", "js signature_lfo.js");
  add("clockMode", "prepend clockmode");
  connect("sync", "clockMode");
  connect("clockMode", "js");
  connect("js", "binding");
  connect("js", "remote", 1, 1);
  connect("js", "binding", 1, 1);
  connect("binding", "js");
  connect("js", "native", 3, 2);
  connect("js", "native", 4, 3);
  add("cmdMsg", "prepend command");
  connect("cmd", "cmdMsg");
  add("defer", "deferlow");
  connect("cmdMsg", "defer");
  connect("defer", "js");
  add("live", "live.thisdevice");
  add("start", "initialize", { maxclass: "message" });
  connect("live", "start");
  connect("start", "js");
  connect("live", "tempoPath");
  connect("tempoPath", "tempoObs", 1);
  add("on", "1", { maxclass: "message" });
  add("poller", "qmetro 250");
  add("poll", "poll", { maxclass: "message" });
  connect("live", "on");
  connect("on", "poller");
  connect("poller", "poll");
  connect("poll", "js");
  for (const id of [
    "shape",
    "free",
    "sync",
    "beats",
    "low",
    "high",
    "depth",
    "offset",
    "phase",
    "jitter",
    "smooth",
  ])
    connect("live", id);
  const raw = encodeAmxd(template, {
    patcher: {
      fileversion: 1,
      appversion: {
        major: 8,
        minor: 5,
        revision: 5,
        architecture: "x64",
        modernui: 1,
      },
      classnamespace: "box",
      rect: [0, 0, 800, 400],
      openinpresentation: 1,
      devicewidth: 210,
      boxes,
      lines,
      parameters,
    },
  });
  return freezeAmxd(
    raw,
    lfoDeviceFile,
    new Map([
      [
        "signature_lfo.js",
        await readFile(
          new URL(
            "../max-patches/signature-lfo/signature_lfo.js",
            import.meta.url,
          ),
        ),
      ],
    ]),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const output =
    process.argv[2] ??
    fileURLToPath(
      new URL(`../max-patches/signature-lfo/${lfoDeviceFile}`, import.meta.url),
    );
  if (basename(output) !== lfoDeviceFile)
    throw new Error(`Output must be named ${lfoDeviceFile}`);
  await writeFile(output, await buildSignatureLfo(), { flag: "wx" });
}
