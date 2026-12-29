import { marketRouter } from "./routers/market";
import { appsRouter } from "./routers/apps";
import { systemRouter } from "./_core/systemRouter";
import { themesRouter } from "./routers/themes";
import { agentTokensRouter } from "./routers/agentTokens";
import { mcpRouter } from "./routers/mcp";
import { authRouter } from "./routers/auth";
import { googleRouter } from "./routers/google";
import { dashboardRouter } from "./routers/dashboard";
import { forwardGroupsRouter } from "./routers/forwardGroups";
import { hostsRouter } from "./routers/hosts";
import { linkSpeedRouter } from "./routers/linkSpeed";
import { pluginsRouter } from "./routers/plugins";
import { rulesRouter } from "./routers/rules";
import { setupRouter } from "./routers/setup";
import { tunnelsRouter } from "./routers/tunnels";
import { usersRouter } from "./routers/users";

export const coreRouters = {
  system: systemRouter,
  apps: appsRouter,
  market: marketRouter,
  themes: themesRouter,
  setup: setupRouter,
  plugins: pluginsRouter,
  auth: authRouter,
  google: googleRouter,
  dashboard: dashboardRouter,
  users: usersRouter,
  hosts: hostsRouter,
  linkSpeed: linkSpeedRouter,
  rules: rulesRouter,
  forwardGroups: forwardGroupsRouter,
  tunnels: tunnelsRouter,
  agentTokens: agentTokensRouter,
  mcp: mcpRouter,
};
