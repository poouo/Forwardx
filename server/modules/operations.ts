import { operationsRouter } from "../routers/operations";

export const routes = {
  operations: operationsRouter,
};
export { runOperationsDailyReport as runScheduled } from "../operationsDailyReport";
