import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const {
  upsertInstallationMock,
  getInstallationMock,
  getAgencyInstallationMock,
  getAgencyInstallationsMock,
  getValidAccessTokenMock,
  updateCustomValuesOnInstallMock,
} = vi.hoisted(() => ({
  upsertInstallationMock: vi.fn(),
  getInstallationMock: vi.fn(),
  getAgencyInstallationMock: vi.fn(),
  getAgencyInstallationsMock: vi.fn(),
  getValidAccessTokenMock: vi.fn(),
  updateCustomValuesOnInstallMock: vi.fn(),
}));

vi.mock("./ghl-service.js", () => ({
  exchangeCodeForTokens: vi.fn(),
  upsertInstallation: upsertInstallationMock,
  getInstallation: getInstallationMock,
  getAgencyInstallation: getAgencyInstallationMock,
  getAgencyInstallations: getAgencyInstallationsMock,
  getValidAccessToken: getValidAccessTokenMock,
  updateCustomValuesOnInstall: updateCustomValuesOnInstallMock,
  removeInstallation: vi.fn(),
  GHLReauthRequiredError: class GHLReauthRequiredError extends Error {},
}));

import {
  processLocationInstall,
  recoverMissingLocationInstallation,
  registerGHLOAuthRoutes,
} from "./ghl-oauth.js";

const originalFetch = globalThis.fetch;

describe("processLocationInstall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("exchanges the agency token for a location token and stores it by locationId", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ access_token: "location_token", locationId: "loc_123" }),
    });

    await processLocationInstall("agency_token", "company_123", "loc_123");

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://services.leadconnectorhq.com/oauth/locationToken",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer agency_token",
          Version: "2021-07-28",
        }),
      })
    );

    expect(upsertInstallationMock).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: "location_token" }),
      "loc_123"
    );
  });

  it("retries the location-token exchange before succeeding", async () => {
    process.env.GHL_LOCATION_TOKEN_RETRY_DELAY_MS = "1";

    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: () => Promise.resolve('{"statusCode":401,"message":"This token\'s user type is not yet supported!"}'),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: () => Promise.resolve('{"statusCode":401,"message":"This token\'s user type is not yet supported!"}'),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ access_token: "location_token", locationId: "loc_123" }),
      });

    await processLocationInstall("agency_token", "company_123", "loc_123");

    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(upsertInstallationMock).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: "location_token" }),
      "loc_123"
    );
  });

  it("throws when the location-token exchange is rejected", async () => {
    process.env.GHL_LOCATION_TOKEN_RETRY_DELAY_MS = "1";

    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve('{"statusCode":401,"message":"This token\'s user type is not yet supported!"}'),
    });

    await expect(processLocationInstall("agency_token", "company_123", "loc_123")).rejects.toThrow(
      "GHL location-token exchange failed: 401"
    );

    expect(upsertInstallationMock).not.toHaveBeenCalled();
  });
});

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

function captureWebhookHandler(): Handler {
  const handlers: Record<string, Handler> = {};
  registerGHLOAuthRoutes({
    get: vi.fn(),
    post: (path: string, handler: Handler) => {
      handlers[path] = handler;
    },
  } as never);
  return handlers["/api/ghl/webhook"];
}

function fakeResponse() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  return res;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("INSTALL webhook (SaaS / snapshot auto-install)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GHL_LOCATION_TOKEN_RETRY_DELAY_MS = "1";
    globalThis.fetch = vi.fn();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("acknowledges at once and mints the location token with the refreshed agency token", async () => {
    getAgencyInstallationMock.mockResolvedValue({ locationId: "company_1", accessToken: "stale_agency_token" });
    getValidAccessTokenMock.mockResolvedValue("fresh_agency_token");
    updateCustomValuesOnInstallMock.mockResolvedValue(undefined);
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ access_token: "location_token" }),
    });

    const res = fakeResponse();
    await captureWebhookHandler()(
      { body: { type: "INSTALL", installType: "Location", companyId: "company_1", locationId: "loc_1" } },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true });

    await flush();
    await flush();

    expect(getValidAccessTokenMock).toHaveBeenCalledWith("company_1");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://services.leadconnectorhq.com/oauth/locationToken",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer fresh_agency_token" }),
      })
    );
    expect(upsertInstallationMock).toHaveBeenCalledWith(expect.objectContaining({ access_token: "location_token" }), "loc_1");
  });

  it("still answers 200 when the agency token is broken", async () => {
    getAgencyInstallationMock.mockResolvedValue({ locationId: "company_1", accessToken: "x" });
    getValidAccessTokenMock.mockRejectedValue(new Error("refresh failed"));

    const res = fakeResponse();
    await captureWebhookHandler()(
      { body: { type: "INSTALL", installType: "Location", companyId: "company_1", locationId: "loc_2" } },
      res
    );
    await flush();

    expect(res.statusCode).toBe(200);
    expect(upsertInstallationMock).not.toHaveBeenCalled();
  });
});

describe("recoverMissingLocationInstallation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GHL_LOCATION_TOKEN_RETRY_DELAY_MS = "1";
    delete process.env.GHL_COMPANY_ID;
    globalThis.fetch = vi.fn();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("connects a location whose webhook was missed, using the stored agency token", async () => {
    getInstallationMock.mockResolvedValue(undefined);
    getAgencyInstallationsMock.mockResolvedValue([{ locationId: "company_1" }]);
    getAgencyInstallationMock.mockResolvedValue({ locationId: "company_1", accessToken: "agency" });
    getValidAccessTokenMock.mockResolvedValue("fresh_agency_token");
    updateCustomValuesOnInstallMock.mockResolvedValue(undefined);
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ access_token: "location_token" }),
    });

    await expect(recoverMissingLocationInstallation("L00i7moJ4e0RKGXAY4oR")).resolves.toBe(true);
    expect(upsertInstallationMock).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: "location_token" }),
      "L00i7moJ4e0RKGXAY4oR"
    );
  });

  it("does not retry the same location within a minute after a failure", async () => {
    getInstallationMock.mockResolvedValue(undefined);
    getAgencyInstallationsMock.mockResolvedValue([]);

    await expect(recoverMissingLocationInstallation("locThrottle01")).resolves.toBe(false);
    await expect(recoverMissingLocationInstallation("locThrottle01")).resolves.toBe(false);
    expect(getAgencyInstallationsMock).toHaveBeenCalledTimes(1);
  });
});
