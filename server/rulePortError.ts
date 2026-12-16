/** Only pre-commit source port errors are eligible for a retry. */
export class RuleSourcePortError extends Error {
  readonly code = "RULE_SOURCE_PORT_CONFLICT";
}

export function isRuleTaskPortConflict(reason: unknown) {
  return reason instanceof RuleSourcePortError ||
    (reason instanceof Error && reason.cause instanceof RuleSourcePortError);
}
