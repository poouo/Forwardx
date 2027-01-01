import { serveAppAssets } from "./appPackages";
import "dotenv/config";
import express from "express";
import { registerGoogleAuthRoutes } from "./googleAuthRoutes";
import cookieParser from "cookie-parser";
import { createServer as createHttpServer } from "http";
import { createServer as createHttpsServer } from "https";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { getActiveRouter } from "./activeRouter";
import { createContext } from "./_core/context";
import { agentRouter } from "./agentRoutes";
import { paymentCallbackRouter } from "./paymentCore";
import { telegramWebhookRouter } from "./telegramWebhookRoutes";
import { migrationRouter } from "./migration";
import { initDatabase } from "./db";
import { installPanelLogger } from "./_core/panelLogger";
import { loadPanelSslRuntimeConfig } from "./panelSsl";
import { startBackgroundServices } from "./backgroundServices";
import { seamlessAgentProxy } from "./seamlessMigrationProxy";
import { seamlessAdmissionMiddleware } from "./seamlessMigrationState";
import { initializePanelClock } from "./panelClock";
import { ENV } from "./env";
import { resolveTrustProxySetting } from "./trustProxy";
import { authCapRouter } from "./authCaptcha";
import { registerDatabaseHealthRoutes, databaseUnavailableApiGuard, databaseRequestErrorHandler } from "./databaseHealthRoutes";
import { startDatabaseHealthMonitor } from "./databaseHealthMonitor";
import { registerLocaleHintRoute } from "./localeHint";
import { serveClient } from "./clientStatic";
import { mcpHttpRouter } from "./mcpRoutes";
import { billingExportRouter } from "./billingExportRoutes";
import { createBoundedBodyParser } from "./requestBodyParser";
import { createThemeUploadBodyParser } from "./themeUpload";
import { observeHostMetricsHttp } from "./hostMetricsDiagnostics";

installPanelLogger();

// Express 4 does not catch a rejected async route handler, and Node ends the
// process on an unhandled rejection by default. One missed catch must not take
// the panel down for every user and Agent: log it and keep serving.
process.on("unhandledRejection", (reason) => {
  console.error("[Process] Unhandled promise rejection:", reason instanceof Error ? reason.stack || reason.message : reason);
});

const serverDir = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

function isPortAvailable(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    const onListening = () => {
      server.close(() => resolve(true));
    };
    if (host) server.listen(port, host, onListening);
    else server.listen(port, onListening);
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort = 9810, host?: string): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port, host)) return port;
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

function serveStatic(app: express.Express) {
  const clientDist = path.resolve(serverDir, "../client/dist");
  serveAppAssets(app);
  serveClient(app, clientDist);
}

function installMobileCors(app: express.Express) {
  const allowedOrigins = new Set([
    "capacitor://localhost",
    "ionic://localhost",
    "http://localhost",
    "https://localhost",
  ]);

  app.use((req, res, next) => {
    const origin = String(req.headers.origin || "");
    const allowed = allowedOrigins.has(origin) || /^https?:\/\/localhost:\d+$/i.test(origin);
    if (allowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,x-forwardx-mobile,trpc-accept,x-trpc-source");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS" && allowed) {
      res.status(204).end();
      return;
    }
    next();
  });
}

function installSecurityHeaders(app: express.Express) {
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const customSidebarEmbed = String(req.query?.__forwardx_embed || "") === "1";
    const frameAncestors = customSidebarEmbed ? "'self'" : "'none'";
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Only a custom sidebar iframe may opt the panel's own pages into
    // same-origin framing. External sites still control their own
    // X-Frame-Options/CSP response headers.
    res.setHeader("X-Frame-Options", customSidebarEmbed ? "SAMEORIGIN" : "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; base-uri 'self'; frame-ancestors ${frameAncestors}; object-src 'none'; img-src 'self' data: blob: https: http:; font-src 'self' data:; style-src 'self' 'unsafe-inline' https://fastly.jsdelivr.net; script-src 'self' 'unsafe-inline' https://fastly.jsdelivr.net https://cdn.jsdelivr.net https://cubism.live2d.com https://telegram.org/js/telegram-web-app.js; connect-src 'self' https: http: wss: ws:; worker-src 'self' blob:; child-src 'self' blob:; frame-src 'self' data: https: http:; media-src 'self' data: blob: https: http:`,
    );
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });
}

async function startServer() {
  const startupStartedAt = Date.now();
  const runStartupStep = async <T>(name: string, work: () => Promise<T> | T) => {
    const startedAt = Date.now();
    try {
      return await work();
    } finally {
      const durationMs = Date.now() - startedAt;
      if (durationMs >= 2_000) {
        console.warn(`[Server] startup step slow step=${name} durationMs=${durationMs}`);
      }
    }
  };

  await runStartupStep("panel-clock", () => initializePanelClock());
  const databaseStatus = await runStartupStep("database", () => initDatabase());

  const app = express();
  app.set("trust proxy", resolveTrustProxySetting(ENV.trustProxy));
  const panelSsl = await runStartupStep("panel-ssl", () => loadPanelSslRuntimeConfig());
  const protocol = panelSsl.enabled ? "https" : "http";
  const server = panelSsl.enabled && panelSsl.options
    ? createHttpsServer(panelSsl.options, app)
    : createHttpServer(app);
  installSecurityHeaders(app);
  installMobileCors(app);
  registerDatabaseHealthRoutes(app);
  registerLocaleHintRoute(app);
  app.use(seamlessAgentProxy);
  app.use(seamlessAdmissionMiddleware);
  app.use(databaseUnavailableApiGuard);

  // Payment webhooks need the original request body for signature verification.
  app.use(paymentCallbackRouter);
  app.use(telegramWebhookRouter);
  // Bound MCP JSON before the larger plugin upload parser; authentication is token-only.
  app.use(mcpHttpRouter);
  app.use(cookieParser());
  // Theme archives use an authenticated, bounded upload budget; other APIs keep 10MB JSON.
  app.use(createThemeUploadBodyParser(createBoundedBodyParser()));
  app.use(billingExportRouter);
  registerGoogleAuthRoutes(app);
  app.use(authCapRouter);
  app.use(agentRouter);
  app.use(migrationRouter);
  const handlers = new WeakMap<Awaited<ReturnType<typeof getActiveRouter>>, express.RequestHandler>();
  app.use(
    "/api/trpc",
    observeHostMetricsHttp,
    (req, res, next) => {
      getActiveRouter(req.path.slice(1)).then(router => {
        let handler = handlers.get(router);
        if (!handler) {
          handler = createExpressMiddleware({ router, createContext });
          handlers.set(router, handler);
        }
        return handler(req, res, next);
      }).catch(next);
    },
  );
  app.use(databaseRequestErrorHandler);
  serveStatic(app);

  const preferredPort = Number.parseInt(process.env.PORT || "9810", 10);
  const isProduction = process.env.NODE_ENV === "production";
  const isDevPanel = process.env.FORWARDX_DEV_PANEL === "1";
  const listenHost = isDevPanel ? (process.env.FORWARDX_DEV_SERVER_HOST || "127.0.0.1") : undefined;
  const port = isProduction
    ? preferredPort
    : await runStartupStep("find-port", () => findAvailablePort(preferredPort, listenHost));

  if (isProduction && !(await isPortAvailable(preferredPort, listenHost))) {
    throw new Error(`Port ${preferredPort} is already in use`);
  }

  if (port !== preferredPort) {
    console.warn(`[Server] Port ${preferredPort} is busy, using port ${port} instead`);
  }

  const onListening = () => {
    console.info(`Server running on ${protocol}://localhost:${port}/`);
    console.info(
      `[Server] ForwardX panel started on ${protocol.toUpperCase()} port ${port}`
        + ` startupMs=${Date.now() - startupStartedAt} database=${databaseStatus.ready ? "ready" : "not-ready"}`,
    );
  };
  if (listenHost) server.listen(port, listenHost, onListening);
  else server.listen(port, onListening);

  if (databaseStatus.ready) {
    startBackgroundServices();
  } else {
    console.warn("[Server] Database is not ready; Web diagnostics remain available and background tasks will start after database recovery");
  }
  startDatabaseHealthMonitor({ initialized: databaseStatus.ready, initialize: initDatabase, onReady: () => { startBackgroundServices(); } });
}

startServer().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
