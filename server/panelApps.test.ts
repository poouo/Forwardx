import test from "node:test";
import assert from "node:assert/strict";
import { appForPage, appForPath, appIds, apps, changeApp, liteApps, readAppState } from "../shared/panelApps";
import { clientRoutes } from "../shared/clientRoutes";
import { requiredApp } from "./panelApps";

test("legacy installs retain every optional module and empty installs opt in", () => {
  assert.deepEqual(readAppState(undefined).enabled, appIds);
  assert.deepEqual(readAppState(JSON.stringify(liteApps)), liteApps);
  assert.throws(() => readAppState("invalid"));
  assert.throws(() => changeApp(liteApps, "tickets", "enable"));
  assert.throws(() => changeApp(liteApps, "payments", "install"));
  const withCommerce = changeApp(liteApps, "commerce", "install");
  const withPayment = changeApp(withCommerce, "payments", "install");
  assert.throws(() => changeApp(withPayment, "commerce", "disable"));
  const stopped = changeApp(withPayment, "payments", "disable");
  assert.deepEqual(stopped.enabled, ["commerce"]);
  assert.throws(() => changeApp(stopped, "commerce", "uninstall"));
  assert.deepEqual(changeApp(stopped, "payments", "uninstall"), withCommerce);
  assert.deepEqual(changeApp(stopped, "payments", "enable"), withPayment);
  assert.deepEqual(readAppState('{"installed":["payments"],"enabled":["payments","tickets"]}').enabled, []);
});

test("optional menu paths and registered pages agree, core paths remain available", () => {
  for (const id of appIds) {
    for (const path of apps[id].paths) {
      assert.equal(appForPath(path), id);
      if (id === "messaging") continue;
      const route = clientRoutes.find(r => r.path === path);
      assert.ok(route);
      assert.equal(appForPage(route.page), id);
    }
  }
  for (const path of ["/", "/apps", "/settings", "/hosts", "/rules", "/tunnels"]) {
    assert.equal(appForPath(path), undefined);
  }
  assert.equal(requiredApp("payment.createOrder"), "payments");
  assert.equal(requiredApp("payment.queryOrder"), undefined);
  assert.equal(requiredApp("supportTickets.settings"), "tickets");
  assert.equal(requiredApp("system.listAiModels"), "messaging");
  assert.equal(requiredApp("announcements.upgradePopup"), undefined);
});
