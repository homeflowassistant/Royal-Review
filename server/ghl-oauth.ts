/**
 * GHL OAuth Callback Route
 *
 * Handles the OAuth redirect from GoHighLevel after a sub-account installs the app.
 * Exchanges the authorization code for tokens and stores them in the database.
 *
 * Route: GET /api/ghl/oauth/callback?code=...
 */

import type { Express, Request, Response } from "express";
import {
  exchangeCodeForTokens,
  getAgencyInstallation,
  getAgencyInstallations,
  getInstallation,
  removeInstallation,
  upsertInstallation,
  updateCustomValuesOnInstall,
  getValidAccessToken,
} from "./ghl-service.js";

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function processLocationInstall(
  agencyToken: string,
  companyId: string,
  locationId: string,
  maxAttempts = 3
): Promise<void> {
  const delayMs = Number(process.env.GHL_LOCATION_TOKEN_RETRY_DELAY_MS || 3000);

  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch("https://services.leadconnectorhq.com/oauth/locationToken", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Bearer ${agencyToken}`,
          Version: "2021-07-28",
        },
        body: new URLSearchParams({ companyId, locationId }).toString(),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        const parsedError = (() => {
          try {
            return JSON.parse(errorBody);
          } catch {
            return null;
          }
        })();
        const message = parsedError && typeof parsedError === "object" && "message" in parsedError
          ? String((parsedError as Record<string, unknown>).message)
          : errorBody;

        const isScopeError = /scope|oauth\.write|permission/i.test(message);
        const isUserTypeError = /user type|supported/i.test(message);
        console.error("[GHL Webhook] Location-token exchange failed", {
          attempt,
          maxAttempts,
          companyId,
          locationId,
          status: response.status,
          message,
          isScopeError,
          isUserTypeError,
        });

        lastError = new Error(`GHL location-token exchange failed: ${response.status} ${message}`);
        if (attempt < maxAttempts) {
          await delay(delayMs);
          continue;
        }
        throw lastError;
      }

      const locationTokenResponse = (await response.json()) as { access_token?: string };
      if (!locationTokenResponse.access_token) {
        lastError = new Error("GHL location-token exchange returned no access token");
        if (attempt < maxAttempts) {
          await delay(delayMs);
          continue;
        }
        throw lastError;
      }

      await upsertInstallation(locationTokenResponse as Parameters<typeof upsertInstallation>[0], locationId);
      console.log("[GHL Webhook] Location token stored", { companyId, locationId, attempt });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < maxAttempts) {
        await delay(delayMs);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("GHL location-token exchange failed");
}

// ─── Location installs from the agency token ─────────────────────────
//
// With the app in a snapshot / SaaS plan, GHL installs it in new sub-accounts
// without an OAuth screen: no callback, only the INSTALL webhook. The
// sub-account's token must be minted from the stored agency token.

type EnsureLocationOptions = {
  /** Agency that owns the location. When unknown, every stored agency is tried. */
  companyId?: string;
  /** Mint a new token even if the location already has one (INSTALL webhook). */
  replaceExisting?: boolean;
  /** How long to wait for the agency row to appear (the OAuth callback can lag the webhook). */
  waitForAgency?: boolean;
  /** Attempts per location-token exchange. */
  maxAttempts?: number;
};

const locationInstallsInFlight = new Map<string, Promise<boolean>>();

/**
 * Make sure a sub-account has its own stored token, minting one from the agency
 * token when needed. Concurrent calls for one location share a single attempt.
 * Resolves true when the location has a token afterwards; never throws.
 */
export function ensureLocationInstallation(locationId: string, options: EnsureLocationOptions = {}): Promise<boolean> {
  const key = locationId.trim();
  const inFlight = locationInstallsInFlight.get(key);
  if (inFlight) return inFlight;

  const attempt = installLocationFromAgency(key, options)
    .catch((error: unknown) => {
      // GHLReauthRequiredError is already logged loudly where it is raised.
      if ((error as Error | undefined)?.name !== "GHLReauthRequiredError") {
        console.error("[GHL Install] Could not connect location", { locationId: key, error });
      }
      return false;
    })
    .finally(() => locationInstallsInFlight.delete(key));
  locationInstallsInFlight.set(key, attempt);
  return attempt;
}

async function waitForAgencyInstallation(companyId: string, locationId: string) {
  const maxAttempts = 5;
  let agencyInstallation = await getAgencyInstallation(companyId);
  for (let attempt = 1; !agencyInstallation && attempt <= maxAttempts; attempt += 1) {
    const waitMs = 3000 * 2 ** (attempt - 1);
    console.warn("[GHL Install] Agency token not ready; retrying", { companyId, locationId, attempt, waitMs });
    await delay(waitMs);
    agencyInstallation = await getAgencyInstallation(companyId);
  }
  return agencyInstallation;
}

async function installLocationFromAgency(locationId: string, options: EnsureLocationOptions): Promise<boolean> {
  if (!options.replaceExisting && (await getInstallation(locationId))) {
    return true;
  }

  const envCompanyId = process.env.GHL_COMPANY_ID?.trim();
  const companyIds = options.companyId
    ? [options.companyId]
    : envCompanyId
      ? [envCompanyId]
      : (await getAgencyInstallations()).map((agency) => agency.locationId);

  if (companyIds.length === 0) {
    console.error("[GHL Install] No agency token stored; the agency must install the app first", { locationId });
    return false;
  }

  for (const companyId of companyIds) {
    const agencyInstallation = options.waitForAgency
      ? await waitForAgencyInstallation(companyId, locationId)
      : await getAgencyInstallation(companyId);
    if (!agencyInstallation) {
      console.error("[GHL Install] No agency token stored for company", { companyId, locationId });
      continue;
    }

    // Refreshes (serialized) when the stored agency token has expired.
    const agencyToken = await getValidAccessToken(companyId);
    try {
      await processLocationInstall(agencyToken, companyId, locationId, options.maxAttempts);
    } catch (error) {
      console.error("[GHL Install] Location-token exchange failed for company", { companyId, locationId, error });
      continue;
    }

    updateCustomValuesOnInstall(locationId).catch(console.error);
    return true;
  }

  return false;
}

const RECOVERY_RETRY_INTERVAL_MS = 60 * 1000;
const lastRecoveryAttempt = new Map<string, number>();

/**
 * Connect a sub-account that opened the app but has no stored token, for example
 * because its INSTALL webhook arrived while the agency token was broken. Throttled
 * per location so page polling does not hammer GHL.
 */
export async function recoverMissingLocationInstallation(locationId: string): Promise<boolean> {
  const key = locationId.trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(key)) return false;

  const last = lastRecoveryAttempt.get(key);
  if (last && Date.now() - last < RECOVERY_RETRY_INTERVAL_MS) return false;
  lastRecoveryAttempt.set(key, Date.now());

  console.warn("[GHL Install] No token for location; trying to connect it from the agency token", { locationId: key });
  const connected = await ensureLocationInstallation(key, { maxAttempts: 1 });
  if (connected) {
    lastRecoveryAttempt.delete(key);
    console.log("[GHL Install] Recovered missing location install", { locationId: key });
  }
  return connected;
}

export function registerGHLOAuthRoutes(app: Express): void {
  /**
   * OAuth callback endpoint.
   * GHL redirects here after the user authorizes the app.
   * The `code` query parameter contains the authorization code.
   */
  app.get("/api/ghl/oauth/callback", async (req: Request, res: Response) => {
    const code = req.query.code as string | undefined;

    if (!code) {
      res.status(400).send(`
        <html>
          <body style="font-family: sans-serif; text-align: center; padding: 60px;">
            <h2 style="color: #dc2626;">Installation Failed</h2>
            <p>No authorization code received from GoHighLevel.</p>
            <p>Please try installing the app again from the GHL Marketplace.</p>
          </body>
        </html>
      `);
      return;
    }

    try {
      // Build the redirect URI (must match what's registered in GHL app settings)
      const protocol = req.headers["x-forwarded-proto"] || req.protocol;
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const redirectUri = `${protocol}://${host}/api/ghl/oauth/callback`;

      // Exchange authorization code for tokens
      const tokenResponse = await exchangeCodeForTokens(code, redirectUri);

      const companyId = tokenResponse.companyId;
      if (!companyId) {
        throw new Error("No companyId returned from GHL token exchange");
      }

      console.log("[GHL OAuth] Callback received", {
        companyId,
        scope: tokenResponse.scope,
        userType: tokenResponse.userType,
        isBulkInstallation: true,
      });

      if (tokenResponse.userType === "Company") {
        await upsertInstallation(tokenResponse, companyId);
        console.log(`[GHL OAuth] Agency token stored for companyId: ${companyId}`);
      } else if (tokenResponse.userType === "Location" && tokenResponse.locationId) {
        await upsertInstallation(tokenResponse, tokenResponse.locationId);
        console.log(`[GHL OAuth] Location token stored for locationId: ${tokenResponse.locationId}`);
      } else {
        await upsertInstallation(tokenResponse, companyId);
        console.log(`[GHL OAuth] Token stored for companyId: ${companyId}`);
      }

      // Show success page
      res.send(`
        <html>
          <body style="font-family: sans-serif; text-align: center; padding: 60px;">
            <div style="max-width: 400px; margin: 0 auto;">
              <div style="width: 64px; height: 64px; background: #16a34a; border-radius: 50%; margin: 0 auto 20px; display: flex; align-items: center; justify-content: center;">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
              </div>
              <h2 style="color: #16a34a; margin-bottom: 8px;">App Installed Successfully!</h2>
              <p style="color: #6b7280;">Royal Review Add Contacts has been connected to your GoHighLevel account.</p>
              <p style="color: #6b7280; font-size: 14px;">You can now close this window and access the app from your GHL sidebar.</p>
            </div>
          </body>
        </html>
      `);
    } catch (error) {
      console.error("[GHL OAuth] Callback error:", error);
      res.status(500).send(`
        <html>
          <body style="font-family: sans-serif; text-align: center; padding: 60px;">
            <h2 style="color: #dc2626;">Installation Failed</h2>
            <p>There was an error connecting to GoHighLevel.</p>
            <p style="color: #6b7280; font-size: 14px;">${error instanceof Error ? error.message : "Unknown error"}</p>
            <p>Please try installing the app again.</p>
          </body>
        </html>
      `);
    }
  });

  /**
   * Webhook endpoint for GHL app install events.
   * GHL sends a POST when the app is installed/uninstalled.
   */
  app.post("/api/ghl/webhook", async (req: Request, res: Response) => {
    try {
      const payload = req.body;
      console.log("[GHL Webhook] Received:", JSON.stringify(payload));

      if (payload.type === "INSTALL" && payload.locationId) {
        const { locationId, companyId, installType } = payload as {
          locationId?: string;
          companyId?: string;
          installType?: string;
        };

        if (!companyId || !locationId) {
          console.error("[GHL Webhook] Missing companyId or locationId for install event");
          return res.status(400).json({ error: "Missing companyId or locationId" });
        }

        console.log("[GHL Webhook] Location install received", {
          companyId,
          locationId,
          installType,
        });

        // Acknowledge at once and connect the location in the background. Holding the
        // request open made GHL resend the webhook, which started overlapping agency
        // token refreshes. A location this misses is recovered the next time the app
        // opens in it (recoverMissingLocationInstallation).
        res.json({ success: true, accepted: true });

        void ensureLocationInstallation(locationId, {
          companyId,
          replaceExisting: true,
          waitForAgency: true,
        }).then((connected) => {
          if (connected) {
            console.log("[GHL Webhook] Location connected", { companyId, locationId });
          } else {
            console.error("[GHL Webhook] Location NOT connected; it will be retried when the app is opened in it", {
              companyId,
              locationId,
            });
          }
        });
        return;
      } else if (payload.type === "UNINSTALL" && payload.locationId) {
        await removeInstallation(payload.locationId);
        console.log(`[GHL Webhook] App uninstalled for location: ${payload.locationId}`);
      }

      res.json({ success: true });
    } catch (error) {
      console.error("[GHL Webhook] Error:", error);
      res.status(500).json({ error: "Webhook processing failed" });
    }
  });
}
