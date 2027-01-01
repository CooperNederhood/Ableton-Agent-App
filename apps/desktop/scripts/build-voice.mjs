import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin" && process.arch === "arm64") {
  const cwd = fileURLToPath(new URL("../voice/", import.meta.url));
  execFileSync(
    "swift",
    ["build", "-c", "release", "--product", "SignatureVoice"],
    {
      cwd,
      stdio: "inherit",
    },
  );
  const destination = new URL("../build/voice/", import.meta.url);
  mkdirSync(destination, { recursive: true });
  copyFileSync(
    `${cwd}/.build/release/SignatureVoice`,
    new URL("SignatureVoice", destination),
  );
  const license = new URL("FLUIDAUDIO_LICENSE", destination);
  // SwiftPM checks out read-only files; replace the copy on subsequent builds.
  rmSync(license, { force: true });
  copyFileSync(`${cwd}/.build/checkouts/FluidAudio/LICENSE`, license);
}
