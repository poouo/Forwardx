import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { strToU8, zipSync } from "fflate";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = path.join(root, "dist/agent");
mkdirSync(out, { recursive: true });
const version = readFileSync(path.join(root, "shared/versions.ts"), "utf8").match(/AGENT_VERSION\s*=\s*["']v?([\d.]+)["']/)?.[1];
if (!version) throw Error("Missing AGENT_VERSION");
const sha = data => createHash("sha256").update(data).digest("hex");
// Keep the Windows runtime manifest separate from the published Linux pins.
const runtimeDir = path.join(root,"dist/windows-runtime");
const runtimeFile = name => path.join(runtimeDir,name);
const pin = readFileSync(path.join(root,"shared/runtimeBuild.ts"),"utf8");
const runtimeVersion = pin.match(/FORWARDX_RUNTIME_VERSION = "([^"]+)"/)[1];
const commit = pin.match(/FORWARDX_RUNTIME_SOURCE_COMMIT = "([^"]+)"/)[1];
const manifest = runtimeFile("RUNTIME_BUILD.txt");
function validRuntime() {
  if (!existsSync(manifest)) return false;
  const meta = readFileSync(manifest,"utf8").replace(/\r/g,"").replace(/ \*/g,"  ");
  return meta.includes("version="+runtimeVersion+"\n") && meta.includes("sourceCommit="+commit+"\n") &&
    ["amd64","arm64"].every(arch => {
      const name = "forwardx-runtime-windows-"+arch+".exe";
      return existsSync(runtimeFile(name)) && meta.includes(sha(readFileSync(runtimeFile(name)))+"  "+name);
    });
}
if (!validRuntime()) {
  const gitBash = path.join(process.env.ProgramFiles || "C:\\Program Files","Git/bin/bash.exe");
  execFileSync(process.platform==="win32" && existsSync(gitBash) ? gitBash : "bash", ["scripts/build-runtime.sh"],{
    cwd:root,stdio:"inherit",env:{...process.env,FORWARDX_RUNTIME_GOOS:"windows",FORWARDX_RUNTIME_OUT_DIR:"dist/windows-runtime"},
  });
  if (!validRuntime()) throw Error("Windows runtime build did not match the project pin");
}
// A single AnyCPU desktop application runs under the 64-bit .NET Framework.
// Use the existing PNG as an ICO image without any raster conversion.
const obj = path.join(out, "config-obj") + path.sep;
mkdirSync(obj, {recursive:true});
const png = readFileSync(path.join(root, "client/public/favicon.png"));
const entry = Buffer.alloc(22);
entry.writeUInt16LE(1, 2);
entry.writeUInt16LE(1, 4);
entry[6] = png.readUInt32BE(16);
entry[7] = png.readUInt32BE(20);
entry.writeUInt16LE(1, 10);
entry.writeUInt16LE(32, 12);
entry.writeUInt32LE(png.length, 14);
entry.writeUInt32LE(22, 18);
writeFileSync(path.join(obj, "ForwardX.ico"), Buffer.concat([entry,png]));
execFileSync("dotnet", ["build", "scripts/windows-agent/config/ForwardX.Config.csproj",
  "-c", "Release", "--output", out, "--nologo", "-p:Version=" + version,
  "-p:BaseIntermediateOutputPath=" + obj], {cwd:root,stdio:"inherit"});
const gui = readFileSync(path.join(out,"ForwardX.Config.exe"));
const entries = [];
for (const arch of ["amd64", "arm64"]) {
  const exe = path.join(out, "forwardx-agent-windows-" + arch + ".exe");
  execFileSync("go", ["build", "-trimpath", "-ldflags", "-s -w -X main.Version=" + version, "-o", exe, "."], {
    cwd: path.join(root, "agent"), env: { ...process.env, GOOS: "windows", GOARCH: arch, CGO_ENABLED: "0" }, stdio: "inherit",
  });
  const fxp = path.join(out, "forwardx-fxp-windows-"+arch+".exe");
  execFileSync("go",["build","-trimpath","-ldflags","-s -w","-o",fxp,"."],{
    cwd:path.join(root,"forwardx-fxp"),env:{...process.env,GOOS:"windows", GOARCH:arch,CGO_ENABLED:"0"},stdio:"inherit",
  });
  const data = readFileSync(exe);
  const engines = { "forwardx-fxp.exe":readFileSync(fxp),
    "forwardx-runtime.exe":readFileSync(runtimeFile("forwardx-runtime-windows-"+arch+".exe")) };
  const hashes = Object.entries(engines).map(([file, bytes]) => sha(bytes)+"  "+file).join("\r\n");
  const name = "forwardx-agent-bundle-windows-" + arch + ".zip";
  const zip = zipSync({
    "forwardx-agent.exe": data,
    "ForwardX.Config.exe": gui,
    "ForwardX.Config.exe.config": readFileSync(path.join(out,"ForwardX.Config.exe.config")),
    "config-app.sha256": strToU8(sha(gui) + "\r\n"),
    ...engines,
    "engines.sha256":strToU8(hashes+"\r\n"),
    "RUNTIME_LICENSE.txt":readFileSync(runtimeFile("RUNTIME_LICENSE.txt")),
    "RUNTIME_BUILD.txt":readFileSync(manifest),
    "THIRD_PARTY_NOTICES.md":readFileSync(path.join(root,"THIRD_PARTY_NOTICES.md")),
    "agent.sha256": strToU8(sha(data) + "\r\n"),
    "install.ps1": readFileSync(path.join(root, "scripts/windows-agent/install.ps1")),
    "README.md": readFileSync(path.join(root, "scripts/windows-agent/README.md")),
    "LICENSE": readFileSync(path.join(root, "LICENSE")),
  }, { level: 6 });
  writeFileSync(path.join(out, name), zip);
  entries.push(sha(zip) + "  " + name);
  console.log(name, zip.length);
}
writeFileSync(path.join(out, "SHA256SUMS.windows"), entries.join("\n") + "\n");
