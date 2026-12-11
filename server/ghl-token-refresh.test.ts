import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./_core/env", () => ({
  ENV: { ghlClientId: "client", ghlClientSecret: "secret" },
}));

vi.mock("./db", () => ({ getDb: vi.fn() }));

import { getDb } from "./db";
import {
  getValidAccessToken,
  GHLReauthRequiredError,
  keepAgencyTokensAlive,
  refreshInstallationAccessToken,
} from "./ghl-service.js";

const originalFetch = globalThis.fetch;

type Row = {
  locationId: string;
  companyId: string | null;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string | null;
};

/** A fake drizzle db holding one ghl_installations row. */
function mockDb(row: Row) {
  const selectChain = () => ({
    from: () => ({
      where: () => {
        const result = Promise.resolve([{ ...row }]);
        return Object.assign(result, { limit: () => Promise.resolve([{ ...row }]) });
      },
    }),
  });
  const updates: Partial<Row>[] = [];
  const tx = {
    execute: vi.fn().mockResolvedValue(undefined),
    select: selectChain,
    update: () => ({
      set: (values: Partial<Row>) => ({
        where: () => {
          updates.push(values);
          Object.assign(row, values);
          return Promise.resolve();
        },
      }),
    }),
  };
  vi.mocked(getDb).mockResolvedValue({
    select: selectChain,
    transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as Awaited<ReturnType<typeof getDb>>);
  return { row, updates, tx };
}

function refreshResponse(accessToken: string, refreshToken: string) {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 86399,
        scope: "contacts.write",
        userType: "Company",
        companyId: "company_1",
      }),
  };
}

describe("serialized token refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("refreshes an expired agency token once when requests arrive together", async () => {
    const { updates, tx } = mockDb({
      locationId: "company_1",
      companyId: "company_1",
      accessToken: "old_access",
      refreshToken: "old_refresh",
      expiresAt: Date.now() - 1000,
      scopes: null,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(refreshResponse("new_access", "new_refresh") as Response);

    const tokens = await Promise.all([
      getValidAccessToken("company_1"),
      getValidAccessToken("company_1"),
      getValidAccessToken("company_1"),
    ]);

    expect(tokens).toEqual(["new_access", "new_access", "new_access"]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(tx.execute).toHaveBeenCalledTimes(1); // advisory lock taken
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ accessToken: "new_access", refreshToken: "new_refresh" });
  });

  it("reports a dead agency refresh token as a reinstall-required error", async () => {
    mockDb({
      locationId: "company_1",
      companyId: "company_1",
      accessToken: "old_access",
      refreshToken: "dead_refresh",
      expiresAt: Date.now() - 1000,
      scopes: null,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve('{"error":"UnAuthorized!","error_description":"Invalid refresh token"}'),
    } as Response);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const failure = await getValidAccessToken("company_1").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GHLReauthRequiredError);
    expect((failure as GHLReauthRequiredError).isAgency).toBe(true);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("AGENCY MUST REINSTALL THE APP"));
    errorLog.mockRestore();
  });

  it("reuses a token another request already refreshed after a 401", async () => {
    mockDb({
      locationId: "loc_1",
      companyId: "company_1",
      accessToken: "already_refreshed",
      refreshToken: "current_refresh",
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: null,
    });

    const token = await refreshInstallationAccessToken("loc_1", "rejected_access");

    expect(token).toBe("already_refreshed");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("keeps the old refresh token when GHL returns none", async () => {
    const { row } = mockDb({
      locationId: "loc_1",
      companyId: "company_1",
      accessToken: "rejected_access",
      refreshToken: "current_refresh",
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: null,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ access_token: "new_access", expires_in: 86399 }),
    } as Response);

    await refreshInstallationAccessToken("loc_1", "rejected_access");

    expect(row.refreshToken).toBe("current_refresh");
    expect(row.accessToken).toBe("new_access");
  });

  it("keep-alive refreshes an agency token close to expiry", async () => {
    const { row } = mockDb({
      locationId: "company_1",
      companyId: "company_1",
      accessToken: "old_access",
      refreshToken: "old_refresh",
      expiresAt: Date.now() + 2 * 60 * 60 * 1000, // 2h left
      scopes: null,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(refreshResponse("kept_alive", "rotated") as Response);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await keepAgencyTokensAlive(12 * 60 * 60 * 1000);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ accessToken: "kept_alive", refreshToken: "rotated" });
  });
});
