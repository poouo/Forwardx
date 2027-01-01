import { readFileSync } from "node:fs";
import { resolve } from "node:path";

let cleanupScripts: { services: string; uninstall: string } | undefined;

// The standalone installer carries the same POSIX helper embedded by the Go Agent.
export function agentServiceCleanupScript(uninstall = false) {
  if (!cleanupScripts) {
    const script = managementAsset("install-agent.sh");
    const start = script.indexOf("# BEGIN ForwardX service cleanup");
    const marker = "# END ForwardX service cleanup";
    const end = script.indexOf(marker, start);
    const all = script.indexOf("\n# END ForwardX uninstall helpers", end);
    if (start < 0 || end < 0 || all < 0) throw new Error("Missing Agent service cleanup helpers");
    cleanupScripts = { services: script.slice(start, end + marker.length), uninstall: script.slice(start, all).trimEnd() };
  }
  return uninstall ? cleanupScripts.uninstall : cleanupScripts.services;
}

export function managementAsset(name: "agent-proxy.sh" | "install-agent.sh" | "forwardx-manage.sh" | "agent-discovery.sh") {
  // The release build copies these into dist; source development reads scripts.
  for (const directory of ["scripts", "dist/management"]) {
    try { return readFileSync(resolve(process.cwd(), directory, name), "utf8").replace(/\r\n/g, "\n"); }
    catch (error: any) { if (error.code !== "ENOENT") throw error; }
  }
  throw new Error(`Missing bundled management asset: ${name}`);
}
