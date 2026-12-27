import { billingRouter } from "../routers/billing";
import { plansRouter } from "../routers/plans";
import { trafficBillingRouter } from "../routers/trafficBilling";

export const routes = {
  billing: billingRouter,
  plans: plansRouter,
  trafficBilling: trafficBillingRouter,
};
