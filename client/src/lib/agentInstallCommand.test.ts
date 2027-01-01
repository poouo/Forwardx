import assert from "node:assert/strict";
import test from "node:test";
import { windowsAgentInstallCommand } from "./agentInstallCommand";

test("Windows prompt-based enrollment and recovery quote the panel URL", () => {
  assert.equal(windowsAgentInstallCommand("https://panel.example/a'b/"), "powershell.exe -NoProfile -File .\\install.ps1 -PanelUrl 'https://panel.example/a''b'");
  assert.ok(windowsAgentInstallCommand("http://127.0.0.1:8080", true).endsWith(" -Recover"));
  for (const url of ["http://example.org", "https://u:p@host", "https://example.org/?key=a", "file:///abc", ""]) {
    assert.equal(windowsAgentInstallCommand(url), "");
  }
});
