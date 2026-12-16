import assert from "node:assert/strict";
import test from "node:test";
import { isCompleteRuleSortScope, ruleSortAvailability } from "./ruleSortScope";

const categories = ["local", "tunnel", "chain", "group"] as const;

for (const category of categories) {
  test(`${category}: permits the type-only filter selected by the category tab`, () => {
    assert.equal(isCompleteRuleSortScope(category, category), true);
    assert.equal(isCompleteRuleSortScope(category, "all"), true);
  });

  test(`${category}: rejects individual resources and other categories`, () => {
    for (const resourceType of categories) {
      assert.equal(isCompleteRuleSortScope(category, `${resourceType}:123`), false);
      if (resourceType !== category) {
        assert.equal(isCompleteRuleSortScope(category, resourceType), false);
      }
    }
  });
}

test("mixed categories are not sortable", () => {
  for (const resource of ["all", ...categories, "local:123"]) {
    assert.equal(isCompleteRuleSortScope("all", resource), false);
  }
});

test("only a complete, settled and editable category can be reordered", () => {
  const base = { category: "local" as const, resource: "all", personalGroupId: null, admin: false,
    hasManagedRows: false, view: "card", search: " ", filterUser: "all", placeholder: false };
  assert.equal(ruleSortAvailability(base).ready, true);
  assert.equal(ruleSortAvailability({ ...base, admin: true, filterUser: 1, hasManagedRows: true, view: "table" }).ready, true);
  assert.deepEqual(ruleSortAvailability({ ...base, placeholder: true }), { enabled: true, ready: false });
  for (const patch of [{ personalGroupId: 1 }, { admin: true }, { hasManagedRows: true },
    { resource: "local:1" }, { view: "globe" }, { search: "test" }]) {
    assert.equal(ruleSortAvailability({ ...base, ...patch }).enabled, false);
  }
});
