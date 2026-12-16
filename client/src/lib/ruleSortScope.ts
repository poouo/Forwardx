type RuleSortCategory = "all" | "local" | "tunnel" | "chain" | "group";

/** A type-only filter still shows the whole category; a resource ID does not. */
export function isCompleteRuleSortScope(category: RuleSortCategory, resource: string): boolean {
  // Page offsets are category-wide, so sorting a mixed or partial scope is unsafe.
  return category !== "all" && (resource === "all" || resource === category);
}

export function ruleSortAvailability(scope: {
  category: RuleSortCategory; resource: string; personalGroupId: number | null;
  admin: boolean; hasManagedRows: boolean; view: string; search: string;
  filterUser: string | number; placeholder: boolean;
}) {
  const enabled = isCompleteRuleSortScope(scope.category, scope.resource)
    && scope.personalGroupId === null
    && (scope.admin || !scope.hasManagedRows)
    && (scope.view === "card" || scope.view === "table")
    && scope.search.trim() === ""
    && (!scope.admin || scope.filterUser !== "all");
  return { enabled, ready: enabled && !scope.placeholder };
}
