import { router } from "./_core/trpc";
import { coreRouters } from "./coreRouters";
import { routes as commerce } from "./modules/commerce";
import { routes as payments } from "./modules/payments";
import { routes as operations } from "./modules/operations";
import { routes as tickets } from "./modules/tickets";
import { routes as announcements } from "./modules/announcements";
import { routes as affiliates } from "./modules/affiliates";
import { routes as lookingGlass } from "./modules/lookingGlass";
import { routes as messaging } from "./modules/messaging";

// Complete type contract and unbundled development router.
export const appRouter = router({
  ...coreRouters,
  ...commerce,
  ...payments,
  ...operations,
  ...tickets,
  ...announcements,
  ...affiliates,
  ...lookingGlass,
  ...messaging,
});

export type AppRouter = typeof appRouter;
