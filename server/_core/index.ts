import "dotenv/config";
import { createServer } from "http";
import net from "net";
import { setupVite } from "./vite.js";
import { createApp } from "./app.js";
import { keepAgencyTokensAlive } from "../ghl-service.js";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const app = await createApp({ serveClient: process.env.NODE_ENV !== "development" });
  const server = createServer(app);

  // Development mode uses Vite middleware. Production serves static files from dist/public.
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port =
    process.env.NODE_ENV === "production"
      ? preferredPort
      : await findAvailablePort(preferredPort);

  if (process.env.NODE_ENV !== "production" && port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, () => {
    console.log(`Server running on http://localhost:${port}/`);
  });

  startAgencyTokenKeepAlive();
}

/**
 * SaaS / snapshot auto-installs depend on the stored agency token. Refresh it
 * before it expires so its refresh token stays in use, and so a dead one is
 * logged ("AGENCY MUST REINSTALL THE APP") within the hour, not at a customer's install.
 * Only runs in this long-lived server (not the Vercel function).
 */
function startAgencyTokenKeepAlive() {
  if (process.env.GHL_AGENCY_KEEPALIVE_DISABLED === "true") return;

  const checkEveryMs = Number(process.env.GHL_AGENCY_KEEPALIVE_INTERVAL_MS) || 60 * 60 * 1000;
  const refreshWithinMs = Number(process.env.GHL_AGENCY_KEEPALIVE_WINDOW_MS) || 12 * 60 * 60 * 1000;

  const run = () => {
    keepAgencyTokensAlive(refreshWithinMs).catch((error) => {
      console.error("[GHL] Agency token keep-alive run failed:", error);
    });
  };

  setTimeout(run, 30 * 1000).unref();
  setInterval(run, checkEveryMs).unref();
}

startServer().catch(console.error);
