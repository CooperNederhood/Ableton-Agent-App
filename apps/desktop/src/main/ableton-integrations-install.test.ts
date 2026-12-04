import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type * as FsPromises from "node:fs/promises";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  decodeAmxd,
  encodeAmxd,
  FLUCOMA_DEPENDENCY_FILES,
  isFlucomaDependencyResource,
} from "@ableton-agent/shared/m4l-devices";
import type * as Shared from "@ableton-agent/shared/m4l-devices";
import { resolveLiveAgentStorage } from "@ableton-agent/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  IntegrationInstallError,
  inspectAbletonIntegrations,
  installAbletonIntegrations,
  type IntegrationInstallEvent,
} from "./ableton-integrations-install.js";
import * as hostProcess from "./ableton-host-process.js";
import { runRestrictiveUmaskChild } from "../../../../scripts/lib/umask-child-test-support.js";

const payloadReader = vi.hoisted(() => vi.fn());
const fileFaults = vi.hoisted(() => ({
  rename: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FsPromises>();
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      fileFaults.rename(...args);
      return fs.rename(...args);
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      fileFaults.write(...args);
      return fs.writeFile(...args);
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      fileFaults.remove(...args);
      return fs.rm(...args);
    },
  };
});
vi.mock("@ableton-agent/shared/m4l-devices", async (original) => ({
  ...(await original<object>()),
  readIntegrationDevicePayloads: payloadReader,
}));

const roots: string[] = [];
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const deviceBytes = (marker = "device-one") =>
  encodeAmxd(
    {
      prefix: Buffer.from(
        "616d706604000000616161616d657461040000000100000070746368",
        "hex",
      ),
      suffix: Buffer.alloc(0),
    },
    { patcher: { boxes: [], lines: [], marker } },
  );
const deviceMarker = async (path: string) =>
  (decodeAmxd(await readFile(path)).document as { patcher: { marker: string } })
    .patcher.marker;
async function fixture() {
  const root = join(
    process.cwd(),
    ".test-artifacts",
    `integrations-${randomUUID()}`,
  );
  roots.push(root);
  const source = join(root, "resources", "AbletonAgent");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "__init__.py"), "# one\n");
  const payloads = [];
  for (const [id, deviceFile] of [
    ["machine-listening", "Machine-Listening-Development.amxd"],
    ["midi-capture", "Midi-Capture.amxd"],
    ["signature-lfo", "Signature LFO.amxd"],
  ] as const) {
    const sourceDirectory = join(root, "resources", id);
    await mkdir(sourceDirectory);
    await writeFile(join(sourceDirectory, deviceFile), deviceBytes());
    const files: Shared.IntegrationDevicePayload["files"][number][] = [
      {
        name: deviceFile,
        sha256: hash(deviceBytes()),
        bytes: deviceBytes().length,
      },
    ];
    if (id !== "signature-lfo") {
      await writeFile(
        join(sourceDirectory, "agent_signal_client.js"),
        "client-one",
      );
      files.push({
        name: "agent_signal_client.js",
        sha256: hash("client-one"),
        bytes: 10,
      });
    }
    if (id === "machine-listening") {
      const manifest = JSON.stringify({
        discoveryConfigured: false,
        resources: [],
      });
      await writeFile(
        join(sourceDirectory, "audio-listener-manifest.json"),
        manifest,
      );
      files.push({
        name: "audio-listener-manifest.json",
        sha256: hash(manifest),
        bytes: Buffer.byteLength(manifest),
      });
    }
    payloads.push({
      id,
      deviceFile,
      sourceDirectory,
      files,
    });
  }
  payloadReader.mockResolvedValue(payloads);
  const events: IntegrationInstallEvent[] = [];
  const options = {
    payloadDirectory: join(root, "resources"),
    remoteScriptSourcePath: source,
    userLibraryPath: join(root, "Custom User Library"),
    storage: resolveLiveAgentStorage({
      homeDirectory: root,
      profile: "installer-test",
    }),
    remoteScriptVersion: "one",
    confirmed: true,
    assertHostStopped: vi.fn(async () => undefined),
    onEvent: (event: IntegrationInstallEvent) => {
      events.push(event);
    },
  };
  return { root, options, events, payloads };
}

beforeEach(() => {
  payloadReader.mockReset();
  for (const fault of Object.values(fileFaults)) fault.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fault of Object.values(fileFaults)) fault.mockReset();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("typed Ableton integration installation", () => {
  it("preserves pinned modes under restrictive umask in an isolated installer process", async () => {
    const { root, options } = await fixture();
    const payloadDirectory = join(root, "umask-payload");
    const stdout = await runRestrictiveUmaskChild(`
        import assert from "node:assert/strict";
        import { stat } from "node:fs/promises";
        import { join } from "node:path";
        import { buildAbletonIntegrations } from "./scripts/build-ableton-integrations.mjs";
        import { installAbletonIntegrations } from "./apps/desktop/src/main/ableton-integrations-install.ts";
        import { FLUCOMA_DEPENDENCY_FILES, validateFlucomaDependency } from "@ableton-agent/shared/m4l-devices";
        assert.equal(process.umask(), 0o077);
        await buildAbletonIntegrations(${JSON.stringify(payloadDirectory)});
        const options = ${JSON.stringify({ ...options, payloadDirectory, components: ["machine-listening"] })};
        options.assertHostStopped = async () => {};
        const result = await installAbletonIntegrations(options);
        const target = result.components.find(item => item.component === "machine-listening").destination;
        await validateFlucomaDependency(target);
        for (const pin of FLUCOMA_DEPENDENCY_FILES)
          assert.equal((await stat(join(target, pin.name))).mode & 0o777, pin.mode, pin.name);
        assert.equal((await stat(join(target, "agent_signal_storage.js"))).mode & 0o777, 0o600);
        assert.equal((await installAbletonIntegrations(options)).components.find(item => item.component === "machine-listening").status, "current");
        console.log("umask-verified");
      `);
    expect(stdout.trim()).toBe("umask-verified");
  });

  it("rechecks pinned dependency bytes after payload validation and denies self-rehashed replacements", async () => {
    const { options, payloads, events } = await fixture();
    const payload = payloads.find((item) => item.id === "machine-listening")!;
    const pin = FLUCOMA_DEPENDENCY_FILES.find((file) => file.mode === 0o755)!;
    const raw = Buffer.alloc(pin.bytes, 1);
    const file = join(payload.sourceDirectory, pin.name);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, raw, { mode: pin.mode });
    payload.files.push({
      name: pin.name,
      bytes: raw.length,
      sha256: hash(raw),
    });
    await expect(
      installAbletonIntegrations({
        ...options,
        components: ["machine-listening"],
      }),
    ).rejects.toThrow();
    expect(events.some((event) => event.name === "publication")).toBe(false);
    expect(events.some((event) => event.stage === "failed")).toBe(true);
    await expect(
      lstat(join(options.userLibraryPath, "Presets")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("upgrades a device whose installed dependency matches its own receipt but an older pin", async () => {
    const { options, payloads } = await fixture();
    const payload = payloads.find((item) => item.id === "machine-listening")!;
    for (const dependency of FLUCOMA_DEPENDENCY_FILES) {
      const raw = await readFile(
        join(process.cwd(), "max-patches/audio-listener", dependency.name),
      );
      const file = join(payload.sourceDirectory, dependency.name);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, raw, { mode: dependency.mode });
      payload.files.push({
        name: dependency.name,
        bytes: raw.length,
        sha256: hash(raw),
      });
    }
    const pin = FLUCOMA_DEPENDENCY_FILES.find((file) =>
      file.name.endsWith("listener-mel-build.json"),
    )!;
    const current = await readFile(join(payload.sourceDirectory, pin.name));
    const first = await installAbletonIntegrations({
      ...options,
      components: ["machine-listening"],
    });
    const target = first.components[1]!.destination;
    const older = Buffer.from('{"previous":"native build"}');
    await writeFile(join(target, pin.name), older);
    const receiptPath = join(target, ".ableton-agent-device-install.json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as {
      installedHashes: Record<string, string>;
    };
    receipt.installedHashes[pin.name] = hash(older);
    await writeFile(receiptPath, JSON.stringify(receipt));

    const upgraded = await installAbletonIntegrations({
      ...options,
      components: ["machine-listening"],
    });

    expect(upgraded.components[1]!.status).toBe("installed");
    expect(await readFile(join(target, pin.name))).toEqual(current);
  });

  it("installs and verifies canonical listening, MIDI and frozen LFO resources through the production validator", async () => {
    const { root, options } = await fixture();
    const generated = join(root, "generated-integrations");
    await promisify(execFile)(
      process.execPath,
      ["scripts/build-ableton-integrations.mjs", "--out", generated],
      { cwd: process.cwd() },
    );
    const shared = await vi.importActual<typeof Shared>(
      "@ableton-agent/shared/m4l-devices",
    );
    payloadReader.mockImplementation(shared.readIntegrationDevicePayloads);
    const first = await installAbletonIntegrations({
      ...options,
      payloadDirectory: generated,
    });
    const payloads = await shared.readIntegrationDevicePayloads(generated);
    for (const payload of payloads) {
      const target = first.components.find(
        (item) => item.component === payload.id,
      )!.destination;
      const names = await readdir(target);
      expect(names.sort()).toEqual(
        [
          ...new Set(payload.files.map((file) => file.name.split("/")[0]!)),
          ...(payload.id === "signature-lfo"
            ? []
            : ["agent_signal_storage.js"]),
          ".ableton-agent-device-install.json",
        ].sort(),
      );
      const metadata = JSON.parse(
        await readFile(
          join(target, ".ableton-agent-device-install.json"),
          "utf8",
        ),
      ) as { nativeVersion?: number; nativeAbiVersion?: number };
      if (payload.id === "machine-listening")
        expect(metadata).toMatchObject({
          nativeVersion: 5,
          nativeAbiVersion: 3,
        });
      if (payload.id === "machine-listening") {
        const installedDevice = await readFile(
          join(target, payload.deviceFile),
        );
        const files = decodeAmxd(installedDevice).frozenFiles;
        expect(decodeAmxd(installedDevice).document).toMatchObject({
          patcher: {
            project: {
              searchpath: {
                "0": {
                  bootpath: join(target, "dependencies/flucoma"),
                  enabled: 1,
                  recursive: 0,
                  includeincollective: 0,
                },
              },
            },
          },
        });
        expect(
          JSON.stringify(decodeAmxd(installedDevice).document),
        ).not.toMatch(/projectrelativepath|\.ableton-agent-stage-/);
        expect(
          files,
          "installed listener must contain its complete frozen bundle",
        ).toBeDefined();
        expect(files!.map((file) => file.name).sort()).toEqual(
          [
            ...payload.files
              .map((file) => file.name)
              .filter(
                (name) =>
                  name !== "audio-listener-manifest.json" &&
                  !isFlucomaDependencyResource(name),
              ),
            "agent_signal_storage.js",
          ].sort(),
        );
        for (const dependency of FLUCOMA_DEPENDENCY_FILES) {
          const path = join(target, dependency.name);
          expect(hash(await readFile(path))).toBe(dependency.sha256);
          expect((await lstat(path)).mode & 0o777).toBe(dependency.mode);
        }
        expect(files![0]).toMatchObject({
          name: payload.deviceFile,
          flags: 17,
          type: "JSON",
        });
        expect(
          files!.find((file) => file.name === "audio_listener_native_v5_max.js")
            ?.flags,
        ).toBe(8);
        for (const file of files!.slice(1)) {
          expect(file.data).toEqual(await readFile(join(target, file.name)));
          expect(file.flags).toBe(
            /\.(?:[cm]?js|json)$/u.test(file.name) ? 8 : 0,
          );
        }
        const portableManifest = await readFile(
          join(payload.sourceDirectory, "audio-listener-manifest.json"),
        );
        const installedManifest = await readFile(
          join(target, "audio-listener-manifest.json"),
        );
        const discovery = JSON.parse(installedManifest.toString("utf8")) as {
          deviceSha256: string;
          discoveryConfigured: boolean;
          resources: {
            name: string;
            sha256: string;
            bytes: number;
            scope: string;
          }[];
        };
        const configuration = await readFile(
          join(target, "agent_signal_storage.js"),
        );
        expect(discovery.discoveryConfigured).toBe(true);
        expect(discovery.deviceSha256).toBe(
          createHash("sha256").update(installedDevice).digest("hex"),
        );
        expect(
          (await lstat(join(target, payload.deviceFile))).mode & 0o777,
        ).toBe(0o600);
        expect(discovery.resources.at(-1)).toEqual({
          name: "agent_signal_storage.js",
          sha256: createHash("sha256").update(configuration).digest("hex"),
          bytes: configuration.length,
          scope: "profile",
        });
        expect(
          JSON.parse(portableManifest.toString("utf8")) as {
            discoveryConfigured: boolean;
          },
        ).toMatchObject({ discoveryConfigured: false });
        const receipt = JSON.parse(
          await readFile(
            join(target, ".ableton-agent-device-install.json"),
            "utf8",
          ),
        ) as {
          sourceIdentity: string;
          installedHashes: Record<string, string>;
        };
        expect(receipt.sourceIdentity).toBe(
          hash(JSON.stringify(payload.files)),
        );
        expect(receipt.installedHashes["audio-listener-manifest.json"]).toBe(
          createHash("sha256").update(installedManifest).digest("hex"),
        );
        expect(
          receipt.installedHashes["audio-listener-manifest.json"],
        ).not.toBe(createHash("sha256").update(portableManifest).digest("hex"));
        await promisify(execFile)(
          process.execPath,
          ["scripts/audio-listener-device.mjs", "check-artifact", target],
          { cwd: process.cwd() },
        );
        const container = decodeAmxd(installedDevice);
        const tampered = encodeAmxd(
          {
            ...container,
            frozenFiles: container.frozenFiles!.map((file) =>
              file.name === "audio_listener_guard.js"
                ? {
                    ...file,
                    data: Buffer.from("// tampered embedded dependency"),
                  }
                : file,
            ),
          },
          container.document,
        );
        await writeFile(join(target, payload.deviceFile), tampered);
        await writeFile(
          join(target, "audio-listener-manifest.json"),
          JSON.stringify({
            ...discovery,
            deviceSha256: hash(tampered),
          }),
        );
        try {
          await expect(
            promisify(execFile)(
              process.execPath,
              ["scripts/audio-listener-device.mjs", "check-artifact", target],
              { cwd: process.cwd() },
            ),
          ).rejects.toThrow("embedded resources mismatch");
        } finally {
          await writeFile(join(target, payload.deviceFile), installedDevice);
          await writeFile(
            join(target, "audio-listener-manifest.json"),
            installedManifest,
          );
        }
        expect(
          await readFile(
            join(payload.sourceDirectory, "audio-listener-manifest.json"),
          ),
        ).toEqual(portableManifest);
      }
      const device = decodeAmxd(
        await readFile(join(target, payload.deviceFile)),
      );
      if (payload.id === "signature-lfo") {
        expect(target).toBe(
          join(
            options.userLibraryPath,
            "Presets",
            "Audio Effects",
            "Max Audio Effect",
            "Signature LFO",
          ),
        );
        expect(await readFile(join(target, payload.deviceFile))).toEqual(
          await readFile(join(payload.sourceDirectory, payload.deviceFile)),
        );
        expect(device.frozenFiles?.map((file) => file.name)).toEqual([
          "Signature LFO.amxd",
          "signature_lfo.js",
        ]);
      }
      if (payload.id === "midi-capture") {
        expect(JSON.stringify(device.document)).toContain(target);
        expect(JSON.stringify(device.document)).not.toContain(
          "__ABLETON_AGENT_MIDI_CAPTURE_DIR__",
        );
      }
    }
    const repeated = await installAbletonIntegrations({
      ...options,
      payloadDirectory: generated,
    });
    expect(repeated.components.every((item) => item.status === "current")).toBe(
      true,
    );
    const otherProfile = resolveLiveAgentStorage({
      homeDirectory: root,
      profile: "listener-profile-change",
    });
    const reconfigured = await installAbletonIntegrations({
      ...options,
      payloadDirectory: generated,
      storage: otherProfile,
      components: ["machine-listening"],
    });
    expect(reconfigured.components[1]!.status).toBe("installed");
    const listenerTarget = reconfigured.components[1]!.destination;
    await promisify(execFile)(
      process.execPath,
      ["scripts/audio-listener-device.mjs", "check-artifact", listenerTarget],
      { cwd: process.cwd() },
    );
    const stable = await installAbletonIntegrations({
      ...options,
      payloadDirectory: generated,
      storage: otherProfile,
      components: ["machine-listening"],
    });
    expect(stable.components[1]!.status).toBe("current");
    await writeFile(
      join(generated, "midi-capture", "midi_capture_writer.js"),
      "// corrupt packaged file",
    );
    await expect(
      installAbletonIntegrations({ ...options, payloadDirectory: generated }),
    ).rejects.toBeInstanceOf(IntegrationInstallError);
    const midiTarget = first.components.find(
      (item) => item.component === "midi-capture",
    )!.destination;
    expect(
      await readFile(join(midiTarget, "midi_capture_writer.js"), "utf8"),
    ).not.toContain("// corrupt packaged file");
  }, 30_000);

  it("supports read-only detection and dry-run without confirmation, host checks, locks or Library creation", async () => {
    const { options, events } = await fixture();
    fileFaults.write.mockClear();
    fileFaults.rename.mockClear();
    fileFaults.remove.mockClear();
    const guard = vi
      .spyOn(hostProcess, "assertAbletonLive11Stopped")
      .mockRejectedValue(new Error("Live running"));
    const result = await inspectAbletonIntegrations(options);
    expect(result.components.map((item) => item.status)).toEqual([
      "missing",
      "missing",
      "missing",
      "missing",
    ]);
    expect(guard).not.toHaveBeenCalled();
    await expect(lstat(options.userLibraryPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const selected = await installAbletonIntegrations({
      ...options,
      confirmed: false,
      dryRun: true,
      components: ["midi-capture"],
      assertHostStopped: () => hostProcess.assertAbletonLive11Stopped(),
    });
    expect(selected.components.map((item) => item.status)).toEqual([
      "skipped",
      "skipped",
      "planned",
      "skipped",
    ]);
    expect(fileFaults.write).not.toHaveBeenCalled();
    expect(fileFaults.rename).not.toHaveBeenCalled();
    expect(fileFaults.remove).not.toHaveBeenCalled();
    expect(
      events.some((event) =>
        /staging|publication|lock|cleanup/u.test(event.name),
      ),
    ).toBe(false);
    await expect(lstat(options.storage.root)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(options.storage.profileRoot)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await installAbletonIntegrations(options);
    const repeated = await installAbletonIntegrations({
      ...options,
      confirmed: false,
      dryRun: true,
      assertHostStopped: () => hostProcess.assertAbletonLive11Stopped(),
    });
    expect(repeated.components.map((item) => item.status)).toEqual([
      "current",
      "current",
      "current",
      "current",
    ]);
    expect(guard).not.toHaveBeenCalled();
    payloadReader.mockRejectedValueOnce(new Error("invalid generated payload"));
    await expect(inspectAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
  });

  it("inspects current, outdated and unmanaged components with the installer's exact receipt/hash/profile rules", async () => {
    const { options, payloads, root } = await fixture();
    const installed = await installAbletonIntegrations(options);
    const remote = installed.components[0]!.destination;
    const machine = installed.components[1]!.destination;
    const midi = installed.components[2]!.destination;
    fileFaults.write.mockClear();
    fileFaults.rename.mockClear();
    fileFaults.remove.mockClear();
    const current = await inspectAbletonIntegrations(options);
    expect(current.components).toEqual(
      installed.components.map((item) => ({ ...item, status: "current" })),
    );
    const otherProfile = await inspectAbletonIntegrations({
      ...options,
      storage: resolveLiveAgentStorage({
        homeDirectory: root,
        profile: "second",
      }),
    });
    expect(otherProfile.components.map((item) => item.status)).toEqual([
      "current",
      "outdated",
      "outdated",
      "current",
    ]);
    expect(fileFaults.write).not.toHaveBeenCalled();
    expect(fileFaults.rename).not.toHaveBeenCalled();
    expect(fileFaults.remove).not.toHaveBeenCalled();

    await writeFile(
      join(options.remoteScriptSourcePath, "__init__.py"),
      "# new release\n",
    );
    const payload = payloads[0]!;
    await writeFile(
      join(payload.sourceDirectory, payload.deviceFile),
      deviceBytes("device-two"),
    );
    payload.files[0] = {
      name: payload.deviceFile,
      sha256: hash(deviceBytes("device-two")),
      bytes: deviceBytes("device-two").length,
    };
    const outdated = await inspectAbletonIntegrations({
      ...options,
      remoteScriptVersion: "two",
    });
    expect(outdated.components.map((item) => item.status)).toEqual([
      "outdated",
      "outdated",
      "current",
      "current",
    ]);

    await writeFile(join(machine, "unrelated.txt"), "keep");
    await writeFile(
      join(midi, ".ableton-agent-device-install.json"),
      "{invalid",
    );
    await rm(join(remote, ".ableton-agent-install.json"));
    const unmanaged = await inspectAbletonIntegrations(options);
    expect(unmanaged.components.map((item) => item.status)).toEqual([
      "unmanaged",
      "unmanaged",
      "unmanaged",
      "current",
    ]);
    expect(await readFile(join(machine, "unrelated.txt"), "utf8")).toBe("keep");
    expect(
      await readFile(join(midi, ".ableton-agent-device-install.json"), "utf8"),
    ).toBe("{invalid");
    expect(await readFile(join(remote, "__init__.py"), "utf8")).toBe("# one\n");
  });

  it("reports unsafe managed destinations as unmanaged without traversing symlinks or mutating other components", async () => {
    const { options, root } = await fixture();
    const installed = await installAbletonIntegrations(options);
    const machine = installed.components[1]!.destination;
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "untouched");
    await rm(machine, { recursive: true });
    await symlink(outside, machine);
    const inspected = await inspectAbletonIntegrations(options);
    expect(inspected.components.map((item) => item.status)).toEqual([
      "current",
      "unmanaged",
      "current",
      "current",
    ]);
    expect(await readdir(outside)).toEqual(["private.txt"]);
    expect(await readFile(join(outside, "private.txt"), "utf8")).toBe(
      "untouched",
    );
  });

  it("renders MIDI paths with the shared AMXD primitives and records portable versus installed hashes separately", async () => {
    const { options, payloads } = await fixture();
    const midi = payloads[1]!;
    const pathPlaceholder = "__ABLETON_AGENT_MIDI_CAPTURE_DIR__";
    const portable = encodeAmxd(
      { prefix: Buffer.from("ampfmmmmptch"), suffix: Buffer.from("suffix") },
      {
        patcher: {
          boxes: [
            {
              box: {
                text: `node.script "${pathPlaceholder}/midi_capture_writer.js"`,
              },
            },
          ],
        },
      },
    );
    await writeFile(join(midi.sourceDirectory, midi.deviceFile), portable);
    payloadReader.mockResolvedValue([
      payloads[0],
      {
        ...midi,
        pathPlaceholder,
        files: [
          {
            name: midi.deviceFile,
            sha256: createHash("sha256").update(portable).digest("hex"),
            bytes: portable.length,
          },
          midi.files[1],
        ],
      },
    ]);
    const result = await installAbletonIntegrations({
      ...options,
      components: ["midi-capture"],
    });
    const target = result.components[2]!.destination;
    const rendered = await readFile(join(target, midi.deviceFile));
    expect(JSON.stringify(decodeAmxd(rendered).document)).toContain(target);
    expect(JSON.stringify(decodeAmxd(rendered).document)).not.toContain(
      pathPlaceholder,
    );
    const metadata = JSON.parse(
      await readFile(
        join(target, ".ableton-agent-device-install.json"),
        "utf8",
      ),
    ) as { installedHashes: Record<string, string> };
    expect(metadata.installedHashes[midi.deviceFile]).toBe(
      createHash("sha256").update(rendered).digest("hex"),
    );
    expect(metadata.installedHashes[midi.deviceFile]).not.toBe(
      createHash("sha256").update(portable).digest("hex"),
    );
    expect(await readFile(join(midi.sourceDirectory, midi.deviceFile))).toEqual(
      portable,
    );
  });

  it("installs complete dedicated payloads into a custom Library, preserves tokens and unrelated copies, and repeats idempotently", async () => {
    const { options, root } = await fixture();
    const unrelated = join(root, "unrelated.amxd");
    await writeFile(unrelated, "keep");
    const first = await installAbletonIntegrations(options);
    expect(first.components.map((item) => item.status)).toEqual([
      "installed",
      "installed",
      "installed",
      "installed",
    ]);
    const remote = first.components[0]!.destination;
    const token = await readFile(join(remote, ".ableton-agent-token"), "utf8");
    for (const item of first.components.slice(1)) {
      expect(item.destination.startsWith(options.userLibraryPath)).toBe(true);
      if (item.component === "signature-lfo") {
        expect(await readdir(item.destination)).not.toContain(
          "agent_signal_storage.js",
        );
        continue;
      }
      const config = await readFile(
        join(item.destination, "agent_signal_storage.js"),
        "utf8",
      );
      expect(config).toContain(options.storage.signalIngressDescriptorPath);
      expect(config).toContain(options.storage.signalIngressSecretPath);
      expect(
        (await lstat(join(item.destination, "agent_signal_storage.js"))).mode &
          0o777,
      ).toBe(0o600);
    }
    const repeated = await installAbletonIntegrations(options);
    expect(repeated.components[0]!.status).toBe("current");
    expect(repeated.components.slice(1).map((item) => item.status)).toEqual([
      "current",
      "current",
      "current",
    ]);
    expect(await readFile(join(remote, ".ableton-agent-token"), "utf8")).toBe(
      token,
    );
    expect(await readFile(unrelated, "utf8")).toBe("keep");
    expect(await readdir(options.userLibraryPath)).not.toContain(
      ".ableton-agent-integrations.lock",
    );
  });

  it("supports Remote Script-only installation without requiring unselected device artifacts", async () => {
    const { options } = await fixture();
    payloadReader.mockRejectedValue(new Error("device payload absent"));
    const result = await installAbletonIntegrations({
      ...options,
      components: ["remote-script"],
    });
    expect(result.components.map((item) => item.status)).toEqual([
      "installed",
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(payloadReader).not.toHaveBeenCalled();
    expect(options.assertHostStopped).toHaveBeenCalled();
  });

  it("can install Signature LFO alone beside an unmanaged listener without touching it", async () => {
    const { options } = await fixture();
    const effects = join(
      options.userLibraryPath,
      "Presets",
      "Audio Effects",
      "Max Audio Effect",
    );
    const listener = join(effects, "Machine-Listening-Development");
    await mkdir(listener, { recursive: true });
    await writeFile(join(listener, "user.amxd"), "keep");
    const result = await installAbletonIntegrations({
      ...options,
      components: ["signature-lfo"],
    });
    const target = join(effects, "Signature LFO");
    expect(
      result.components.filter((item) => item.status !== "skipped"),
    ).toEqual([
      {
        component: "signature-lfo",
        status: "installed",
        destination: target,
      },
    ]);
    expect((await readdir(target)).sort()).toEqual([
      ".ableton-agent-device-install.json",
      "Signature LFO.amxd",
    ]);
    expect(await readdir(listener)).toEqual(["user.amxd"]);
    expect(await readFile(join(listener, "user.amxd"), "utf8")).toBe("keep");
  });

  it("preserves the Remote Script token and backup during a Python/version update and cleans source staging", async () => {
    const { options } = await fixture();
    const first = await installAbletonIntegrations(options);
    const target = first.components[0]!.destination;
    const token = await readFile(join(target, ".ableton-agent-token"), "utf8");
    await writeFile(
      join(options.remoteScriptSourcePath, "__init__.py"),
      "# updated\n",
    );
    const updated = await installAbletonIntegrations({
      ...options,
      remoteScriptVersion: "two",
      components: ["remote-script"],
    });
    expect(updated.components[0]!.status).toBe("installed");
    expect(await readFile(join(target, ".ableton-agent-token"), "utf8")).toBe(
      token,
    );
    expect(await readFile(join(target, "__init__.py"), "utf8")).toBe(
      "# updated\n",
    );
    const backups = join(target, "..", ".ableton-agent-backups");
    const entries = await readdir(backups);
    expect(entries).toHaveLength(1);
    expect(
      await readFile(join(backups, entries[0]!, "__init__.py"), "utf8"),
    ).toBe("# one\n");
    expect(
      (await readdir(join(target, ".."))).some((name) =>
        name.startsWith(".ableton-agent-source-"),
      ),
    ).toBe(false);
  });

  it("updates changed bundled Python without a version bump while preserving the token and allowing owned metadata/pycache", async () => {
    const { options } = await fixture();
    const first = await installAbletonIntegrations({
      ...options,
      components: ["remote-script"],
    });
    const target = first.components[0]!.destination;
    const token = await readFile(join(target, ".ableton-agent-token"), "utf8");
    await mkdir(join(target, "__pycache__"));
    await writeFile(
      join(target, "__pycache__", "__init__.cpython-37.pyc"),
      "runtime-cache",
    );
    const unchanged = await installAbletonIntegrations({
      ...options,
      components: ["remote-script"],
    });
    expect(unchanged.components[0]!.status).toBe("current");
    expect(
      (await inspectAbletonIntegrations(options)).components[0]!.status,
    ).toBe("current");

    await writeFile(
      join(options.remoteScriptSourcePath, "__init__.py"),
      "# development edit, unchanged product version\n",
    );
    await writeFile(
      join(options.remoteScriptSourcePath, "new_resource.py"),
      "# added resource\n",
    );
    const detected = await inspectAbletonIntegrations(options);
    expect(detected.components[0]!.status).toBe("outdated");
    const updated = await installAbletonIntegrations({
      ...options,
      components: ["remote-script"],
    });
    expect(updated.components[0]!.status).toBe("installed");
    expect(await readFile(join(target, "__init__.py"), "utf8")).toBe(
      "# development edit, unchanged product version\n",
    );
    expect(await readFile(join(target, "new_resource.py"), "utf8")).toBe(
      "# added resource\n",
    );
    expect(await readFile(join(target, ".ableton-agent-token"), "utf8")).toBe(
      token,
    );
    const receipt = JSON.parse(
      await readFile(join(target, ".ableton-agent-install.json"), "utf8"),
    ) as { remoteScriptVersion: string };
    expect(receipt.remoteScriptVersion).toBe(options.remoteScriptVersion);
    const repeated = await installAbletonIntegrations({
      ...options,
      components: ["remote-script"],
    });
    expect(repeated.components[0]!.status).toBe("current");
    expect(
      (await inspectAbletonIntegrations(options)).components[0]!.status,
    ).toBe("current");
    const backups = join(target, "..", ".ableton-agent-backups");
    const entries = await readdir(backups);
    expect(entries).toHaveLength(1);
    expect(
      await readFile(join(backups, entries[0]!, "__init__.py"), "utf8"),
    ).toBe("# one\n");
    expect(
      await readFile(
        join(backups, entries[0]!, "__pycache__", "__init__.cpython-37.pyc"),
        "utf8",
      ),
    ).toBe("runtime-cache");
  });

  it("rejects unsafe Remote Script source files before creating a Library", async () => {
    const { options, root } = await fixture();
    const outside = join(root, "external.py");
    await writeFile(outside, "# external\n");
    const entry = join(options.remoteScriptSourcePath, "__init__.py");
    await rm(entry);
    await symlink(outside, entry);
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    await expect(lstat(options.userLibraryPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(outside, "utf8")).toBe("# external\n");
  });

  it("refuses an unmanaged canonical folder and destination symlink while leaving unrelated Library copies untouched", async () => {
    const { options, root } = await fixture();
    const parent = join(
      options.userLibraryPath,
      "Presets",
      "Audio Effects",
      "Max Audio Effect",
    );
    const canonical = join(parent, "Machine-Listening-Development");
    await mkdir(canonical, { recursive: true });
    await writeFile(join(canonical, "user.amxd"), "keep");
    const duplicate = join(parent, "Machine-Listening-Development.amxd");
    await writeFile(duplicate, "old copy");
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    expect(await readFile(join(canonical, "user.amxd"), "utf8")).toBe("keep");
    await rm(canonical, { recursive: true });
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, canonical);
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(duplicate, "utf8")).toBe("old copy");
    await expect(
      lstat(join(options.userLibraryPath, "Remote Scripts")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("updates validated source identity and rerenders changed profile discovery paths without reading secrets", async () => {
    const { options, payloads, root } = await fixture();
    const initial = await installAbletonIntegrations(options);
    const machine = payloads[0]!;
    await writeFile(
      join(machine.sourceDirectory, machine.deviceFile),
      deviceBytes("device-two"),
    );
    machine.files[0] = {
      name: machine.deviceFile,
      sha256: hash(deviceBytes("device-two")),
      bytes: deviceBytes("device-two").length,
    };
    const second = await installAbletonIntegrations({
      ...options,
      storage: resolveLiveAgentStorage({
        homeDirectory: root,
        profile: "second",
      }),
    });
    expect(second.components.slice(1)).toMatchObject([
      { component: "machine-listening", status: "installed" },
      { component: "midi-capture", status: "installed" },
      { component: "signature-lfo", status: "current" },
    ]);
    expect(
      await deviceMarker(
        join(initial.components[1]!.destination, machine.deviceFile),
      ),
    ).toBe("device-two");
    const metadata = JSON.parse(
      await readFile(
        join(
          initial.components[1]!.destination,
          ".ableton-agent-device-install.json",
        ),
        "utf8",
      ),
    ) as { sourceIdentity: string; installedHashes: Record<string, string> };
    expect(metadata.sourceIdentity).toMatch(/^[a-f0-9]{64}$/u);
    expect(metadata.installedHashes["agent_signal_storage.js"]).toMatch(
      /^[a-f0-9]{64}$/u,
    );
  });

  it("refuses unconfirmed, running Live (including devices-only), and corrupted payloads before mutation", async () => {
    const { options } = await fixture();
    await expect(
      installAbletonIntegrations({ ...options, confirmed: false }),
    ).rejects.toBeInstanceOf(IntegrationInstallError);
    expect(options.assertHostStopped).not.toHaveBeenCalled();
    await expect(
      installAbletonIntegrations({
        ...options,
        components: ["machine-listening"],
        assertHostStopped: async () => {
          throw new Error("Live running");
        },
      }),
    ).rejects.toBeInstanceOf(IntegrationInstallError);
    payloadReader.mockRejectedValue(new Error("corrupt artifact"));
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    await expect(lstat(options.userLibraryPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses source changes after preflight validation", async () => {
    const { options, payloads } = await fixture();
    await writeFile(
      join(payloads[1]!.sourceDirectory, payloads[1]!.deviceFile),
      "corrupt",
    );
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    await expect(lstat(options.userLibraryPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("leaves unmanaged collisions and modified managed files untouched", async () => {
    const { options } = await fixture();
    const first = await installAbletonIntegrations(options);
    const target = first.components[1]!.destination;
    await writeFile(join(target, "unrelated.txt"), "keep");
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    expect(await readFile(join(target, "unrelated.txt"), "utf8")).toBe("keep");
    await rm(join(target, "unrelated.txt"));
    await writeFile(
      join(target, "Machine-Listening-Development.amxd"),
      "user-modified",
    );
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    expect(
      await readFile(
        join(target, "Machine-Listening-Development.amxd"),
        "utf8",
      ),
    ).toBe("user-modified");
  });

  it("rejects Library, destination and Remote Script token symlinks without following them", async () => {
    const { options, root } = await fixture();
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, options.userLibraryPath);
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    expect(await readdir(outside)).toEqual([]);
    await rm(options.userLibraryPath);
    const first = await installAbletonIntegrations(options);
    const token = join(
      first.components[0]!.destination,
      ".ableton-agent-token",
    );
    await rm(token);
    await symlink(join(outside, "secret"), token);
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
  });

  it("cancels before publication, cleans staging and lock, and preserves the prior component", async () => {
    const { options, payloads } = await fixture();
    const first = await installAbletonIntegrations(options);
    const machine = payloads[0]!;
    await writeFile(
      join(machine.sourceDirectory, machine.deviceFile),
      deviceBytes("device-two"),
    );
    machine.files[0] = {
      name: machine.deviceFile,
      sha256: hash(deviceBytes("device-two")),
      bytes: deviceBytes("device-two").length,
    };
    const abort = new AbortController();
    await expect(
      installAbletonIntegrations({
        ...options,
        components: ["machine-listening"],
        signal: abort.signal,
        onEvent: (event) => {
          if (
            event.name === "integrations.staging" &&
            event.stage === "completed"
          )
            abort.abort();
        },
      }),
    ).rejects.toMatchObject({ cancelled: true });
    const target = first.components[1]!.destination;
    expect(await deviceMarker(join(target, machine.deviceFile))).toBe(
      "device-one",
    );
    expect(
      (await readdir(join(target, ".."))).filter((name) =>
        name.startsWith(".ableton-agent"),
      ),
    ).toEqual([]);
    expect(await readdir(options.userLibraryPath)).not.toContain(
      ".ableton-agent-integrations.lock",
    );
  });

  it("rejects conflicting concurrent runs and never removes another run's lock", async () => {
    const { options } = await fixture();
    let unblock!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((done) => {
      entered = done;
    });
    let guards = 0;
    const running = installAbletonIntegrations({
      ...options,
      assertHostStopped: async () => {
        guards++;
        if (guards === 2) {
          entered();
          await new Promise<void>((done) => {
            unblock = done;
          });
        }
      },
    });
    await waiting;
    await expect(installAbletonIntegrations(options)).rejects.toBeInstanceOf(
      IntegrationInstallError,
    );
    expect(
      (
        await lstat(
          join(options.userLibraryPath, ".ableton-agent-integrations.lock"),
        )
      ).isDirectory(),
    ).toBe(true);
    unblock();
    await running;
  });

  it("retains committed partial outcomes when a later guard fails and keeps event data bounded and secret-free", async () => {
    const { options, events } = await fixture();
    let calls = 0;
    let failure: IntegrationInstallError | undefined;
    try {
      await installAbletonIntegrations({
        ...options,
        assertHostStopped: async () => {
          if (++calls === 3) throw new Error("token=super-secret");
        },
      });
    } catch (error) {
      failure = error as IntegrationInstallError;
    }
    expect(failure?.components).toMatchObject([
      { component: "remote-script", status: "installed" },
      { component: "machine-listening", status: "failed", committed: false },
    ]);
    expect(events[0]).toMatchObject({
      name: "integrations.install",
      stage: "queued",
    });
    expect(events.at(-1)).toMatchObject({
      name: "integrations.install",
      stage: "failed",
    });
    expect(
      events.every(
        (event) => Number.isFinite(event.durationMs) && event.durationMs >= 0,
      ),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain("super-secret");
    expect(JSON.stringify(events)).not.toContain(
      options.storage.signalIngressSecretPath,
    );
  });

  it("fails closed on event callback failure, reports already-committed outcomes and cleans locks", async () => {
    const { options } = await fixture();
    let failure: IntegrationInstallError | undefined;
    try {
      await installAbletonIntegrations({
        ...options,
        onEvent: (event) => {
          if (
            event.name === "integrations.publication" &&
            event.stage === "completed"
          )
            throw new Error("journal unavailable");
        },
      });
    } catch (error) {
      failure = error as IntegrationInstallError;
    }
    expect(failure?.components[0]).toMatchObject({
      component: "remote-script",
      status: "failed",
      committed: true,
    });
    expect(failure?.failures.length).toBeGreaterThan(0);
    expect(await readdir(options.userLibraryPath)).not.toContain(
      ".ableton-agent-integrations.lock",
    );
  });

  it.each(["write", "rename"] as const)(
    "preserves the previous device after deterministic %s failure and cleans staging",
    async (kind) => {
      const { options, payloads } = await fixture();
      const first = await installAbletonIntegrations(options);
      const device = payloads[0]!;
      await writeFile(
        join(device.sourceDirectory, device.deviceFile),
        deviceBytes("device-two"),
      );
      device.files[0] = {
        name: device.deviceFile,
        sha256: hash(deviceBytes("device-two")),
        bytes: deviceBytes("device-two").length,
      };
      fileFaults[kind].mockImplementation((path: string) => {
        if (path.includes(".ableton-agent-stage-")) {
          throw Object.assign(new Error("injected filesystem denial"), {
            code: "EACCES",
          });
        }
      });
      let failure: IntegrationInstallError | undefined;
      try {
        await installAbletonIntegrations({
          ...options,
          components: ["machine-listening"],
        });
      } catch (error) {
        failure = error as IntegrationInstallError;
      }
      expect(failure?.components.at(-1)).toEqual({
        component: "machine-listening",
        status: "failed",
        destination: first.components[1]!.destination,
        committed: false,
      });
      expect(
        await deviceMarker(
          join(first.components[1]!.destination, device.deviceFile),
        ),
      ).toBe("device-one");
      expect(
        (await readdir(join(first.components[1]!.destination, ".."))).filter(
          (name) => name.startsWith(".ableton-agent"),
        ),
      ).toEqual([]);
    },
  );

  it("retains rollback and cleanup errors rather than claiming everything was unchanged", async () => {
    const { options, payloads } = await fixture();
    await installAbletonIntegrations(options);
    const device = payloads[0]!;
    await writeFile(
      join(device.sourceDirectory, device.deviceFile),
      deviceBytes("device-two"),
    );
    device.files[0] = {
      name: device.deviceFile,
      sha256: hash(deviceBytes("device-two")),
      bytes: deviceBytes("device-two").length,
    };
    fileFaults.rename.mockImplementation((path: string) => {
      if (
        path.includes(".ableton-agent-stage-") ||
        path.includes(".ableton-agent-previous-")
      )
        throw new Error("rename denied");
    });
    fileFaults.remove.mockImplementation((path: string) => {
      if (path.includes(".ableton-agent-stage-"))
        throw new Error("cleanup denied");
    });
    let failure: IntegrationInstallError | undefined;
    try {
      await installAbletonIntegrations({
        ...options,
        components: ["machine-listening"],
      });
    } catch (error) {
      failure = error as IntegrationInstallError;
    }
    expect(failure).toBeInstanceOf(IntegrationInstallError);
    expect(failure?.failures.length).toBe(3);
    expect(failure?.components.at(-1)).toMatchObject({
      component: "machine-listening",
      status: "failed",
    });
  });

  it("reports completed commits truthfully even when cancellation arrives after publication", async () => {
    const { options } = await fixture();
    const abort = new AbortController();
    const events: IntegrationInstallEvent[] = [];
    const result = await installAbletonIntegrations({
      ...options,
      components: ["midi-capture"],
      signal: abort.signal,
      onEvent: (event) => {
        events.push(event);
        if (
          event.name === "integrations.publication" &&
          event.stage === "completed"
        )
          abort.abort();
      },
    });
    expect(
      result.components.find((item) => item.component === "midi-capture")
        ?.status,
    ).toBe("installed");
    expect(events.at(-1)?.stage).toBe("completed");
    expect(events.some((event) => event.stage === "cancelled")).toBe(false);
  });

  it("orders each validation, staging, publication and verification lifecycle", async () => {
    const { options, events } = await fixture();
    await installAbletonIntegrations(options);
    const machine = events.filter(
      (event) => event.component === "machine-listening",
    );
    for (const name of [
      "validation",
      "freeze",
      "staging",
      "publication",
      "verification",
    ]) {
      const stages = machine
        .filter((event) => event.name === `integrations.${name}`)
        .map((event) => event.stage);
      expect(stages[0]).toBe("queued");
      expect(stages[1]).toBe("started");
      expect(stages.at(-1)).toBe("completed");
      const durations = machine
        .filter((event) => event.name === `integrations.${name}`)
        .map((event) => event.durationMs);
      expect(durations).toEqual([...durations].sort((a, b) => a - b));
    }
    const publication = machine.findIndex(
      (event) =>
        event.name === "integrations.publication" &&
        event.stage === "completed",
    );
    const verification = machine.findIndex(
      (event) =>
        event.name === "integrations.verification" && event.stage === "started",
    );
    expect(verification).toBeGreaterThan(publication);
    const frozen = machine.filter(
      (event) => event.name === "integrations.freeze",
    );
    expect(frozen.map((event) => event.stage)).toEqual([
      "queued",
      "started",
      "progress",
      "completed",
    ]);
    expect(frozen[2]?.attributes).toMatchObject({
      embeddedFiles: 3,
    });
    expect(frozen[2]?.attributes?.bytes).toBeGreaterThan(0);
    expect(machine.indexOf(frozen.at(-1)!)).toBeLessThan(
      machine.findIndex((event) => event.name === "integrations.staging"),
    );
    expect(
      Math.max(...events.map((event) => JSON.stringify(event).length)),
    ).toBeLessThan(1024);
  });

  it.each(["started", "progress"] as const)(
    "cancels freezing at %s without publishing or changing a prior install",
    async (at) => {
      const { options, events, payloads } = await fixture();
      const first = await installAbletonIntegrations(options);
      const path = join(
        first.components[1]!.destination,
        payloads[0]!.deviceFile,
      );
      const before = await readFile(path);
      events.length = 0;
      const abort = new AbortController();
      await expect(
        installAbletonIntegrations({
          ...options,
          signal: abort.signal,
          onEvent: (event) => {
            options.onEvent(event);
            if (event.name === "integrations.freeze" && event.stage === at)
              abort.abort();
          },
        }),
      ).rejects.toMatchObject({ cancelled: true });
      expect(
        events
          .filter((event) => event.name === "integrations.freeze")
          .map((event) => event.stage),
      ).toEqual(
        at === "started"
          ? ["queued", "started", "cancelled"]
          : ["queued", "started", "progress", "cancelled"],
      );
      expect(
        events.some((event) => event.name === "integrations.publication"),
      ).toBe(false);
      expect(await readFile(path)).toEqual(before);
      expect(await readdir(options.userLibraryPath)).not.toContain(
        ".ableton-agent-integrations.lock",
      );
    },
  );

  it("reports invalid source freeze failure before creating the Library, without falling back to sidecars", async () => {
    const { options, events, payloads } = await fixture();
    const payload = payloads[0]!;
    const bytes = Buffer.from("not an AMXD");
    await writeFile(join(payload.sourceDirectory, payload.deviceFile), bytes);
    payload.files[0] = {
      name: payload.deviceFile,
      sha256: hash(bytes),
      bytes: bytes.length,
    };
    await expect(installAbletonIntegrations(options)).rejects.toMatchObject({
      cancelled: false,
    });
    expect(
      events
        .filter((event) => event.name === "integrations.freeze")
        .map((event) => event.stage),
    ).toEqual(["queued", "started", "failed"]);
    expect(
      events.some((event) => event.name === "integrations.publication"),
    ).toBe(false);
    await expect(lstat(options.userLibraryPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(JSON.stringify(events)).not.toContain(
      options.storage.signalIngressSecretPath,
    );
  });
});
