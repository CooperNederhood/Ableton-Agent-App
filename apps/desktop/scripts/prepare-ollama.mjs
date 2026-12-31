import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";

const version = "0.40.17";
const build = fileURLToPath(new URL("../build/", import.meta.url));
mkdirSync(build, { recursive: true });
function asset(name, url, digest) {
  const path = `${build}ollama-${version}.${name}`;
  const valid = (file) =>
    existsSync(file) &&
    createHash("sha256").update(readFileSync(file)).digest("hex") === digest;
  if (!valid(path)) {
    const temp = `${path}.${process.pid}`;
    execFileSync("curl", ["-fsSL", "--retry", "3", url, "-o", temp]);
    if (!valid(temp)) throw new Error(`Invalid Ollama ${name} checksum`);
    renameSync(temp, path);
  }
  return path;
}
const archive = asset(
  "tgz",
  `https://github.com/ollama/ollama/releases/download/v${version}/ollama-darwin.tgz`,
  "4b9db20d077c5a1e52fb4a6f2e6791f76ae945fd07c9b1a5647c82e927826653",
);
const license = asset(
  "LICENSE",
  `https://raw.githubusercontent.com/ollama/ollama/v${version}/LICENSE`,
  "5934ed2ce0d15154bcdb9c85203210abac0da4314af34081e36df4599f90b226",
);
const runtime = `${build}ollama`;
mkdirSync(runtime, { recursive: true });
execFileSync("tar", ["-xzf", archive, "-C", runtime]);
execFileSync("cp", [license, `${runtime}/OLLAMA_LICENSE`]);
