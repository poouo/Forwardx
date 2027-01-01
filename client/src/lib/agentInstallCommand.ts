/** Keep appended installer arguments available to every download fallback. */
export function wrapAgentInstallPipelines(pipelines: string[]) {
  const body = `set -o pipefail; ${pipelines.map(pipeline => `${pipeline} "$@"`).join(" || ")}`;
  return `bash -c '${body.replace(/'/g, `'"'"'`)}' --`;
}

// Keep credentials out of PowerShell history. install.ps1 prompts for them.
export function windowsAgentInstallCommand(panelUrl: string, recover = false) {
  try {
    const url = new URL(panelUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return "";
    if (url.username || url.password || url.search || url.hash) return "";
    const endpoint = url.href.replace(/\/+$/, "").replace(/'/g, "''");
    return `powershell.exe -NoProfile -File .\\install.ps1 -PanelUrl '${endpoint}'${recover ? " -Recover" : ""}`;
  } catch {
    return "";
  }
}
