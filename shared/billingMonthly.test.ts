import assert from "node:assert/strict";
import test from "node:test";
import { billingAddMonthsClamped, billingAnchorDayFor, billingDateTime, billingPlanMonths } from "./billingTime";

test("plan durations map to calendar months", () => {
  assert.deepEqual([30, 60, 90, 180, 365, 730, 7].map(days => billingPlanMonths(days)), [1, 2, 3, 6, 12, 24, null]);
});

test("monthly renewals keep the billing day and second", () => {
  const jan = billingDateTime(2027, 1, 31, 10, 20, 30);
  const feb = billingAddMonthsClamped(jan, 1, 31);
  assert.equal(feb.getTime(), billingDateTime(2027, 2, 28, 10, 20, 30).getTime());
  assert.equal(billingAddMonthsClamped(feb, 1, 31).getTime(), billingDateTime(2027, 3, 31, 10, 20, 30).getTime());
});

test("a manually changed date replaces the old billing day", () => {
  assert.equal(billingAnchorDayFor(billingDateTime(2027, 3, 10), 31), 10);
  assert.equal(billingAnchorDayFor(billingDateTime(2027, 2, 28), 99), 28);
});

test("purchased cycle and quantity distinguish equal nominal day totals", () => {
  assert.equal(billingPlanMonths(2190, 73), 73);
  assert.equal(billingPlanMonths(2190, 6), 72);
  const leap = billingDateTime(2028, 2, 29, 23, 59, 59);
  const next = billingAddMonthsClamped(leap, 12, 29);
  assert.equal(next.getTime(), billingDateTime(2029, 2, 28, 23, 59, 59).getTime());
  assert.equal(billingAddMonthsClamped(next, 1, 29).getTime(), billingDateTime(2029, 3, 29, 23, 59, 59).getTime());
});
