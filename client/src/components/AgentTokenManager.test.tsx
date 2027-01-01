import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("./AgentTokenManager.tsx", import.meta.url), "utf8");

test("recovery installation checks current binding before copying", () => {
  assert.match(source, /copyInstallCommand\(scriptToken\)/);
  assert.match(source, /getInstallToken\.fetch\(\{ id \}, \{ staleTime: 0 \}\)/);
  assert.doesNotMatch(source, /getInstallToken\.fetch\(\{ token/);
  assert.match(source, /if \(data\.boundHost\) \{[\s\S]*?setReuseInstall\([\s\S]*?return;/);
  assert.doesNotMatch(source, /on(?:Copy|Click)=\{[^\n]*copyToClipboard\(getInstallCommand/);
});

test("reuse confirmation applies to offline bindings too, with explicit cancel and confirm", () => {
  assert.match(source, /<Dialog open=\{!!reuseInstall\}/);
  assert.match(source, /此 Token 已关联 Agent/);
  assert.match(source, /reuseInstall\?\.online \? translateText\("在线"\) : translateText\("离线"\)/);
  assert.match(source, /如需添加新机器，请使用统一安装指令/);
  assert.match(source, /setReuseInstall\(null\)[\s\S]*?取消/);
  assert.match(source, /copyToClipboard\(reuseInstall\.command\)/);
  assert.match(source, /确认并复制/);
});

test("unified enrollment reuses command rows without restoring general token creation", () => {
  assert.match(source, /configureDiscovery\.useMutation/);
  assert.match(source, /api\/agent\/discovery\.sh/);
  assert.doesNotMatch(source, /agentTokens\.create|EnrollmentCard|DEV_ENROLLMENT|registrationMode/);
  const dialog = source.slice(source.indexOf('<Dialog open={showCreate'), source.indexOf('<Dialog open={!!editingToken}'));
  for (const label of ["安装命令", "卸载命令", "升级命令"]) assert.ok(dialog.includes(`label={"Linux " + translateText("${label}")}`));
  assert.match(dialog, /<WindowsAgentInstall\s+panelUrl=\{defaultCommandPanelUrl\} ready=\{enrollmentReady\}/);
  assert.doesNotMatch(dialog, /<details|<summary/);
  assert.match(dialog, /max-w-\[42rem\]/);
});

test("each OpenWrt row shows and copies only its own credential", () => {
  const create = source.slice(source.indexOf("<Dialog open={showCreate"), source.indexOf("<Dialog open={!!editingToken}"));
  const install = source.slice(source.indexOf("<Dialog open={showScript"), source.indexOf("<Dialog open={!!reuseInstall}"));
  assert.match(create, /OpenWrt 接入密钥[\s\S]*?command=\{enrollmentKey\}[\s\S]*?copyToClipboard\(enrollmentKey\)/);
  assert.match(install, /Agent 令牌[\s\S]*?command=\{scriptToken\}[\s\S]*?copyToClipboard\(scriptToken\)/);
  assert.doesNotMatch(create, /scriptToken|createOpenWrtToken|openWrtConnectionMode/);
  assert.doesNotMatch(install, /discovery|enrollmentKey|接入密钥/);
  assert.doesNotMatch(install, /恢复用 Agent Token|OpenWrt Agent Token/);
  assert.doesNotMatch(create + install, /label=\{translateText\("面板地址"\)\}/);
  const openInstall = source.slice(source.indexOf("const openScriptDialog"), source.indexOf("const copyToClipboard"));
  assert.doesNotMatch(openInstall, /discoveryMutation|configureDiscovery/);
});

test("initial enrollment loading keeps the command and key rows mounted", () => {
  const create = source.slice(source.indexOf("<Dialog open={showCreate"), source.indexOf("<Dialog open={!!editingToken}"));
  assert.doesNotMatch(create, /DataSectionLoading/);
  assert.equal(create.match(/<CommandRow\b/g)?.length, 4);
  assert.equal(create.match(/copyDisabled=\{!enrollmentReady\}/g)?.length, 2);
  assert.match(create, /placeholder=\{enrollmentLoading/);
  assert.match(create, /<InstallAddressSelector/);
  const selector = source.slice(source.indexOf("function InstallAddressSelector"), source.indexOf("export default function AgentTokenManager"));
  assert.doesNotMatch(selector, /options\.length <= 1/);
  assert.match(source, /enabled: user\?\.role === "admin" && !dialogOnly/);
});
