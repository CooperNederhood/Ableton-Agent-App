import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { inspectClip, runPass } from "./decision-live.mjs";
import { localArrangement, prepare } from "./lib/decision-arrangement.mjs";
import {
  bars,
  evidence,
  readLoops,
  replay,
  schema,
} from "./lib/decision-dataset.mjs";
import { LiveProcessController } from "./lib/live-process-controller.mjs";

const {
  values: { set, out },
} = parseArgs({
  options: {
    set: { type: "string" },
    out: { type: "string", default: ".test-artifacts/system-one" },
  },
});
assert(set?.endsWith(".als"), "Supply --set /path/to/system-one-failures.als");
const preflight = new LiveProcessController();
await preflight.assertNoPreExistingLive();
await preflight.close();
const signal = globalThis.AbortSignal.timeout(240000);
const root = resolve(".test-artifacts");
await mkdir(root, { recursive: true });
const dir = await mkdtemp(join(root, "decision-capture-"));
const local = await localArrangement(dir, set, signal);
const workingRoot = join(dir, "live");
await mkdir(workingRoot);
const path = join(dir, "capture.jsonl");
const file = await open(path, "wx");
const write = async (value) => file.writeFile(JSON.stringify(value) + "\n");
const observed = [];
let loops,
  started = false;
try {
  await runPass(
    workingRoot,
    signal,
    undefined,
    0,
    async (runtime) => {
      const { live, host, context } = runtime;
      const {
        wires: [{ listenerId }],
        track,
        clips,
      } = await prepare(runtime, {});
      loops = await readLoops(live, track, clips, inspectClip);
      const { registry } = host.monitors;
      const armed = await registry.arm(
        { listenerIds: [listenerId], maxBars: bars },
        context,
      );
      assert.equal(armed.status, "armed", armed.error);
      assert((await live.setPlaying(true)).afterIsPlaying);
      for (;;) {
        await sleep(250, undefined, { signal });
        const view = registry.snapshot();
        assert(!view.error, view.error);
        if (view.status === "off") break;
        assert(["armed", "monitoring"].includes(view.status), view.status);
      }
    },
    {
      ...local,
      onBar(report) {
        observed.push(evidence(report));
      },
      wrapMonitoringSink(sink, alignment) {
        return {
          async begin(descriptor) {
            assert(
              !started,
              "Capture interrupted; cannot join different passes",
            );
            started = true;
            await sink.begin(descriptor);
            await write({
              schema,
              setHash: local.fixture.resources[0].sha256,
              alignment,
              loops,
              descriptor,
            });
          },
          async append(chunk) {
            await sink.append(chunk);
            await write(chunk);
          },
          async finalize(manifest) {
            await sink.finalize(manifest);
            await write({ manifest });
          },
          abort: (reason) => sink.abort(reason),
        };
      },
    },
  );
} finally {
  await file.close();
}
const { observations, digest } = await replay(path);
assert.deepEqual(
  observations,
  observed,
  "Replay disagrees with live measurements",
);
await mkdir(out, { recursive: true });
const target = join(out, "capture.jsonl");
await link(path, target);
await unlink(path);
console.log(target, digest);
