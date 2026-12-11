/**
 * GoHighLevel Service Module
 *
 * Handles:
 * - OAuth token exchange (authorization code → access + refresh tokens)
 * - Automatic token refresh before expiry
 * - GHL API calls (create contact, add to workflow)
 * - Installation management (CRUD on ghl_installations table)
 */

import { delete as deleteDb, eq, or, sql } from "drizzle-orm";
import { getDb } from "./db.js";
import { ENV } from "./_core/env.js";
import { ghlInstallations, type GHLInstallation } from "../drizzle/schema.js";
import {
  calculateReviewContactStatus,
  findReviewPipelineId,
  normalize,
  type ReviewContactStatus,
} from "../shared/reviewStatus.js";

const GHL_BASE_URL = "https://services.leadconnectorhq.com";
const GHL_API_VERSION = "2021-07-28";
// Refresh tokens 10 minutes before they expire
const TOKEN_REFRESH_BUFFER_MS = 10 * 60 * 1000;
const PIPELINE_CACHE_TTL_MS = 10 * 60 * 1000;

type PipelineRecord = { id: string; name: string };
type PipelineCacheEntry = {
  cachedAt: number;
  promise: Promise<PipelineRecord[]>;
};

const pipelineCache = new Map<string, PipelineCacheEntry>();

// ─── Types ───────────────────────────────────────────────────────────

export interface GHLTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
  userType: string;
  locationId?: string;
  companyId?: string;
  userId?: string;
}

export interface GHLContactData {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  dnd?: boolean;
}

export interface GHLCreateContactResponse {
  contact: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    locationId: string;
    dnd: boolean;
  };
}

export type GHLContactStatusFilter = "stopped" | "clicked" | "dnc";

export interface GHLListedContact {
  id: string;
  name: string;
  phone: string;
  email: string;
  smsStatus: "Follow up" | "Clicked" | "Do Not Contact" | "Finished";
  emailStatus: "Follow up" | "Clicked" | "Do Not Contact" | "Finished";
  dateAdded: string;
}

export interface GHLContactsPage {
  contacts: GHLListedContact[];
  pagination: {
    total: number;
    searchAfter: string[] | null;
    pageLimit: number;
  };
}

export interface GHLMessagingContext {
  ownerFirstName: string;
  businessName: string;
  businessId: string;
  companyId: string;
  personalizedImageBaseUrl: string;
  customMessage: string;
  personalizedImageEnabled: boolean;
  personalizedImageUrl: string;
  googleReviewLink: string;
}

export interface GHLSearchContactsOptions {
  query?: string;
  pageLimit?: number;
  searchAfter?: string[];
  statusFilters?: GHLContactStatusFilter[];
}

export interface GHLWorkflowSummary {
  id: string;
  name: string;
  status: string;
}

const REVIEW_WORKFLOW_NAMES = ["01. Review Reactivation", "02. Review Request"];
const MESSAGING_CUSTOM_KEYS = {
  businessName: {
    token: "business_name",
    displayName: "05_business_name_for_texts__emails_senderid",
    aliases: ["05_business_name_for_texts__emails_senderid"],
  },
  businessOwnerName: {
    token: "business_owner_name",
    displayName: "04. Business Owner First Name For Texts & Emails",
    aliases: [
      "04. Business Owner First Name For Texts & Emails",
      "04_business_owner_first_name_for_texts_emails",
      "04_business_owner_first_name_for_texts__emails",
    ],
  },
  personalizedImageBaseUrl: {
    token: "03_nifty_personalized_image",
    displayName: "03. Nifty Personalized Image",
  },
  customMessage: { token: "review_request_message", displayName: "Review Request Message" },
  personalizedImageEnabled: { token: "personalized_image_enabled", displayName: "Personalized Image Enabled" },
  googleReviewLink: { token: "google_review_link", displayName: "01. Google Review Link" },
} as const;

type MessagingCustomKey = typeof MESSAGING_CUSTOM_KEYS;

const CUSTOM_VALUE_NAME_ALIASES: Record<string, readonly string[]> = {
  business_name: ["05_business_name_for_texts__emails_senderid"],
  "04. Business Owner First Name For Texts & Emails": ["business_owner_name"],
  "04_business_owner_first_name_for_texts_emails": ["business_owner_name"],
  "04_business_owner_first_name_for_texts__emails": ["business_owner_name"],
  business_owner_name: [
    "04. Business Owner First Name For Texts & Emails",
    "04_business_owner_first_name_for_texts_emails",
    "04_business_owner_first_name_for_texts__emails",
  ],
  "03_nifty_personalized_image": [],
  review_request_message: [],
  personalized_image_enabled: [],
  google_review_link: [],
};

function matchesCustomKey(apiKey: string, configKey: string): boolean {
  try {
    const a = normalizeFieldName(apiKey || "");
    const b = normalizeFieldName(configKey || "");

    if (a === b || a === `contact.${b}` || apiKey === configKey) {
      return true;
    }

    return a.includes(b) || b.includes(a);
  } catch (err) {
    const normalize = (value: string) => value.toLowerCase().replace(/[\s-]/g, "_");
    const a = normalize(apiKey);
    const b = normalize(configKey);
    return a === b || a === `contact.${b}` || a.includes(b) || b.includes(a) || apiKey === configKey;
  }
}

function getCustomValueMap(customValues: Record<string, unknown>[]): Map<string, { id: string; value: string }> {
  const map = new Map<string, { id: string; value: string }>();

  for (const customValue of customValues) {
    const keyCandidates = [
      typeof customValue.fieldKey === "string" ? customValue.fieldKey : undefined,
      typeof customValue.key === "string" ? customValue.key : undefined,
      typeof customValue.name === "string" ? customValue.name : undefined,
      typeof customValue.displayName === "string" ? customValue.displayName : undefined,
    ].filter((value): value is string => !!value);

    const id = typeof customValue.id === "string" ? customValue.id : "";
    const value = typeof customValue.value === "string" ? customValue.value : "";

    if (!id) continue;
    for (const keyCandidate of keyCandidates) {
      map.set(normalizeFieldName(keyCandidate), { id, value });
    }
  }

  return map;
}

export async function getLocationCustomValueMap(locationId: string): Promise<Map<string, { id: string; value: string }>> {
  const { accessToken } = await getAccessTokenAndInstallation(locationId);
  const response = await fetchJson<{ customValues?: Record<string, unknown>[] }>(
    `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}/customValues`,
    accessToken,
    { method: "GET" }
  );

  return getCustomValueMap(response.customValues ?? []);
}

async function getAccessTokenAndInstallation(locationId: string) {
  const installation = await getInstallation(locationId);
  if (!installation) {
    throw new Error(`No GHL installation found for location: ${locationId}`);
  }

  return {
    installation,
    accessToken: await getValidAccessToken(locationId),
  };
}

async function fetchJson<T>(url: string, accessToken: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`GHL request failed: ${response.status} ${errorBody}`);
  }

  return response.json() as Promise<T>;
}

async function fetchMaybeJson(url: string, accessToken: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: unknown }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
  });

  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value
    .flatMap((item) => {
      if (typeof item === "string") return [item];
      if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        return [record.id, record.name, record.title, record.label, record.workflowId]
          .filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
      }
      return [];
    })
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function getContactTags(contact: Record<string, unknown>): string[] {
  return toStringArray(contact.tags ?? contact.tagIds ?? contact.tagNames);
}

function getContactWorkflows(contact: Record<string, unknown>, field: "activeWorkflows" | "finishedWorkflows"): string[] {
  return toStringArray(contact[field]);
}

function determineContactStatus(contact: Record<string, unknown>): GHLListedContact["smsStatus"] {
  // Check DND first
  const dnd = Boolean(contact.dnd);
  if (dnd) return "Do Not Contact";

  // Check tags using normalized comparison
  const rawTags = contact.tags ?? [];
  if (!Array.isArray(rawTags)) {
    // If no tags, return Finished as default
    return "Finished";
  }

  const normalizedTags = rawTags
    .map((tag) => {
      if (typeof tag === "string") return tag.toLowerCase().trim();
      if (tag && typeof tag === "object") {
        const name = (tag as Record<string, unknown>).name ?? (tag as Record<string, unknown>).tag ?? "";
        return String(name).toLowerCase().trim();
      }
      return "";
    })
    .filter(Boolean);

  // Check for finished workflow tags
  const hasFinishedReviewTag = normalizedTags.some(
    (tag) =>
      tag === "review_reactivation_finished" ||
      tag === "review_request_finished"
  );
  if (hasFinishedReviewTag) return "Finished";

  // Check for "clicked" tag for backward compatibility
  const hasClickedTag = normalizedTags.some((tag) => tag === "clicked");
  if (hasClickedTag) return "Clicked";

  // Check for active workflow tags
  const hasActiveReviewTag = normalizedTags.some(
    (tag) =>
      tag === "review_reactivation_active" ||
      tag === "review_request_active"
  );
  if (hasActiveReviewTag) return "Follow up";

  // Default to blank when there is no matching status
  return "Finished";
}

function normalizeContact(contact: Record<string, unknown>): GHLListedContact {
  const firstName = typeof contact.firstName === "string" ? contact.firstName : "";
  const lastName = typeof contact.lastName === "string" ? contact.lastName : "";
  const name = typeof contact.name === "string" && contact.name.trim().length > 0
    ? contact.name.trim()
    : `${firstName} ${lastName}`.trim() || "Unnamed contact";

  const dateAddedValue = contact.dateAdded ?? contact.createdAt ?? contact.dateCreated ?? contact.created_at;

  return {
    id: typeof contact.id === "string" ? contact.id : crypto.randomUUID(),
    name,
    phone: typeof contact.phone === "string" ? contact.phone : "",
    email: typeof contact.email === "string" ? contact.email : "",
    smsStatus: determineContactStatus(contact),
    emailStatus: determineContactStatus(contact),
    dateAdded:
      typeof dateAddedValue === "string"
        ? dateAddedValue
        : typeof dateAddedValue === "number"
          ? new Date(dateAddedValue).toISOString()
          : new Date().toISOString(),
  };
}

function extractSearchResponse(body: unknown): { contacts: Record<string, unknown>[]; total: number; searchAfter: string[] | null } {
  if (!body || typeof body !== "object") {
    return { contacts: [], total: 0, searchAfter: null };
  }

  const record = body as Record<string, unknown>;
  const contactsCandidate = record.contacts ?? record.data ?? record.items ?? record.results ?? [];
  const contacts = Array.isArray(contactsCandidate)
    ? contactsCandidate.filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    : [];

  const totalCandidate = record.total ?? record.totalCount ?? record.paginationTotal ?? record.meta;
  const total =
    typeof totalCandidate === "number"
      ? totalCandidate
      : typeof totalCandidate === "object" && totalCandidate !== null && typeof (totalCandidate as Record<string, unknown>).total === "number"
        ? (totalCandidate as Record<string, unknown>).total as number
        : contacts.length;

  const searchAfterCandidate = record.searchAfter ?? record.nextSearchAfter ?? record.nextCursor;
  const searchAfter = Array.isArray(searchAfterCandidate)
    ? searchAfterCandidate.filter((entry): entry is string => typeof entry === "string")
    : null;

  return { contacts, total, searchAfter };
}

function extractWorkflowResponse(body: unknown): GHLWorkflowSummary[] {
  if (!body || typeof body !== "object") return [];

  const record = body as Record<string, unknown>;
  const workflowsCandidate = record.workflows ?? record.data ?? record.items ?? record.results ?? [];
  const workflows = Array.isArray(workflowsCandidate)
    ? workflowsCandidate.filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    : [];

  return workflows
    .map((workflow) => {
      const id = typeof workflow.id === "string" ? workflow.id : typeof workflow.workflowId === "string" ? workflow.workflowId : "";
      const name = typeof workflow.name === "string" ? workflow.name : typeof workflow.title === "string" ? workflow.title : "Unnamed workflow";
      const status = typeof workflow.status === "string" ? workflow.status : typeof workflow.active === "boolean" ? (workflow.active ? "active" : "inactive") : "unknown";
      return { id, name, status };
    })
    .filter((workflow) => workflow.id.length > 0);
}

export async function searchContacts(
  locationId: string,
  options: GHLSearchContactsOptions = {}
): Promise<GHLContactsPage> {
  const accessToken = await getValidAccessToken(locationId);
  const pageLimit = options.pageLimit ?? 50;

  const payload: Record<string, unknown> = {
    locationId,
    pageLimit,
  };

  if (options.query && options.query.trim().length > 0) {
    payload.query = options.query.trim();
  }

  if (options.searchAfter && options.searchAfter.length > 0) {
    payload.searchAfter = options.searchAfter;
  }

  const response = await fetch(`${GHL_BASE_URL}/contacts/search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to search contacts: ${response.status} ${errorBody}`);
  }

  const body = await response.json().catch(() => ({}));
  const { contacts, total, searchAfter } = extractSearchResponse(body);
  const normalized = contacts.map(normalizeContact);

  const filtered = options.statusFilters && options.statusFilters.length > 0
    ? normalized.filter((contact) => {
        const matchedFilters = new Set(options.statusFilters);

        return (
          (matchedFilters.has("clicked") && contact.smsStatus === "Clicked") ||
          (matchedFilters.has("dnc") && contact.smsStatus === "Do Not Contact") ||
          (matchedFilters.has("stopped") && contact.smsStatus === "Finished")
        );
      })
    : normalized;

  return {
    contacts: filtered,
    pagination: {
      total: options.statusFilters && options.statusFilters.length > 0 ? filtered.length : total,
      searchAfter,
      pageLimit,
    },
  };
}

// ─── Pipelines & Opportunities (Tag-Based Status) ──────────────────

/**
 * Fetch pipelines for a location.
 * Used to find the Review pipeline ID dynamically.
 */
export async function getPipelines(
  locationId: string
): Promise<Array<{ id: string; name: string }>> {
  const accessToken = await getValidAccessToken(locationId);

  const response = await fetch(`${GHL_BASE_URL}/opportunities/pipelines?locationId=${encodeURIComponent(locationId)}`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error(`[GHL] Failed to fetch pipelines: ${response.status} ${errorBody}`);
    return [];
  }

  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const pipelinesArray = Array.isArray(body.pipelines)
    ? body.pipelines
    : Array.isArray(body.data)
      ? body.data
      : [];

  return pipelinesArray
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((pipeline) => ({
      id: typeof pipeline.id === "string" ? pipeline.id : "",
      name: typeof pipeline.name === "string" ? pipeline.name : "",
    }))
    .filter((p) => p.id && p.name);
}

async function getPipelinesCached(locationId: string): Promise<PipelineRecord[]> {
  const now = Date.now();
  const cached = pipelineCache.get(locationId);

  if (cached && now - cached.cachedAt < PIPELINE_CACHE_TTL_MS) {
    return cached.promise;
  }

  const promise = getPipelines(locationId).catch((error) => {
    pipelineCache.delete(locationId);
    throw error;
  });

  pipelineCache.set(locationId, {
    cachedAt: now,
    promise,
  });

  return promise;
}

export async function getReviewPipelineId(locationId: string): Promise<string | null> {
  const pipelines = await getPipelinesCached(locationId);
  return findReviewPipelineId(pipelines);
}

/**
 * Search opportunities for a contact in a specific pipeline with a given status.
 * Returns true if at least one matching opportunity exists.
 */
export async function hasOpportunityInStatus(
  locationId: string,
  contactId: string,
  pipelineId: string,
  status: string
): Promise<boolean> {
  const accessToken = await getValidAccessToken(locationId);

  const response = await fetch(
    `${GHL_BASE_URL}/opportunities/search?location_id=${encodeURIComponent(locationId)}&contact_id=${encodeURIComponent(contactId)}&pipeline_id=${encodeURIComponent(pipelineId)}&status=${encodeURIComponent(status)}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
    }
  );

  if (!response.ok) {
    const errorBody = await response.text();
    console.error(
      `[GHL] Failed to search opportunities for contact ${contactId}: ${response.status} ${errorBody}`
    );
    return false;
  }

  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const opportunities = Array.isArray(body.opportunities)
    ? body.opportunities
    : Array.isArray(body.data)
      ? body.data
      : [];

  return Array.isArray(opportunities) && opportunities.length > 0;
}

export async function getMessagingContext(locationId: string): Promise<GHLMessagingContext> {
  const { accessToken } = await getAccessTokenAndInstallation(locationId);

  const [locationResponse, businessesResponse, customValuesResponse] = await Promise.all([
    fetchJson<Record<string, unknown> | { location?: Record<string, unknown> }>(
      `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}`,
      accessToken,
      { method: "GET" }
    ),
    fetchJson<{ businesses?: Record<string, unknown>[] }>(
      `${GHL_BASE_URL}/businesses/?locationId=${encodeURIComponent(locationId)}`,
      accessToken,
      { method: "GET" }
    ),
    fetchJson<{ customValues?: Record<string, unknown>[] }>(
      `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}/customValues`,
      accessToken,
      { method: "GET" }
    ),
  ]);

  const location = ("location" in locationResponse ? locationResponse.location ?? {} : locationResponse) as Record<string, unknown>;
  const business = businessesResponse.businesses?.[0] ?? {};
  const customValues = customValuesResponse.customValues ?? [];
  const customValueMap = getCustomValueMap(customValues);

  const getCustomValue = (key: { token?: string; displayName?: string; aliases?: readonly string[] } | string) => {
    const candidates: string[] = [];
    if (typeof key === "string") candidates.push(key);
    else {
      if (key.token) candidates.push(key.token);
      if (key.displayName) candidates.push(key.displayName);
      if (Array.isArray(key.aliases)) candidates.push(...key.aliases);
    }

    for (const candidate of candidates) {
      for (const [apiKey, entry] of Array.from(customValueMap.entries())) {
        if (matchesCustomKey(apiKey, candidate)) return entry.value;
        // also check displayName exact match
        if (candidate === apiKey) return entry.value;
      }
    }

    return "";
  };

  const ownerFirstName = typeof (location.prospectInfo as Record<string, unknown> | undefined)?.firstName === "string"
    ? String((location.prospectInfo as Record<string, unknown>).firstName)
    : typeof location.firstName === "string"
      ? String(location.firstName)
      : "";

  const businessName = typeof business.name === "string" ? business.name : "";
  const businessNameCustomValue = getCustomValue(MESSAGING_CUSTOM_KEYS.businessName);
  const ownerFirstNameCustomValue = getCustomValue(MESSAGING_CUSTOM_KEYS.businessOwnerName);
  // Debug: show what customValues map contains for the personalization key
  try {
    const discoveredPersonalizedImage = getCustomValue(MESSAGING_CUSTOM_KEYS.personalizedImageBaseUrl);
    console.log("[GHL][DEBUG] discovered personalizedImageBaseUrl for location", locationId, "->", discoveredPersonalizedImage ? discoveredPersonalizedImage.slice(0,200) : "<empty>");
  } catch (err) {
    console.warn("[GHL][DEBUG] failed to read personalizedImageBaseUrl from custom values:", err);
  }

  return {
    ownerFirstName: ownerFirstNameCustomValue || ownerFirstName,
    businessName: businessNameCustomValue || businessName,
    businessId: typeof business.id === "string" ? business.id : "",
    companyId: typeof location.companyId === "string" ? location.companyId : "",
    personalizedImageBaseUrl: getCustomValue(MESSAGING_CUSTOM_KEYS.personalizedImageBaseUrl),
    customMessage: getCustomValue(MESSAGING_CUSTOM_KEYS.customMessage),
    personalizedImageEnabled: (() => {
      const value = getCustomValue(MESSAGING_CUSTOM_KEYS.personalizedImageEnabled);
      if (value === "") return true; // Default ON
      return value === "true" || value === "1";
    })(),
    googleReviewLink: getCustomValue(MESSAGING_CUSTOM_KEYS.googleReviewLink),
    personalizedImageUrl: "",
  };
}

export async function updateMessagingSettings(
  locationId: string,
  input: {
    ownerFirstName: string;
    businessName: string;
    businessId?: string;
    companyId?: string;
    customMessage: string;
    personalizedImageEnabled: boolean;
    personalizedImageBaseUrl: string;
    googleReviewLink: string;
  }
): Promise<void> {
  const { accessToken } = await getAccessTokenAndInstallation(locationId);

  const ownerFirstName = input.ownerFirstName.trim();
  const businessName = input.businessName.trim();

  await Promise.all([
    upsertGhlCustomValue(locationId, MESSAGING_CUSTOM_KEYS.customMessage.displayName, input.customMessage || ""),
    upsertGhlCustomValue(locationId, MESSAGING_CUSTOM_KEYS.personalizedImageEnabled.displayName, input.personalizedImageEnabled ? "true" : "false"),
    // Debug: log personalized image upsert inputs and result/errors
    (async () => {
      try {
        console.log("[GHL][DEBUG] upsert personalizedImageBaseUrl ->", {
          locationId,
          key: MESSAGING_CUSTOM_KEYS.personalizedImageBaseUrl,
          valuePreview: String(input.personalizedImageBaseUrl).slice(0, 200),
        });
        const res = await upsertGhlCustomValue(locationId, MESSAGING_CUSTOM_KEYS.personalizedImageBaseUrl.displayName, input.personalizedImageBaseUrl || "");
        console.log("[GHL][DEBUG] upsert personalizedImageBaseUrl result ->", res);
        return res;
      } catch (err) {
        console.error("[GHL][DEBUG] upsert personalizedImageBaseUrl error ->", err);
        throw err;
      }
    })(),
    upsertGhlCustomValue(locationId, MESSAGING_CUSTOM_KEYS.businessName.displayName, input.businessName || ""),
    upsertGhlCustomValue(locationId, MESSAGING_CUSTOM_KEYS.businessOwnerName.displayName, input.ownerFirstName || ""),
    upsertGhlCustomValue(locationId, MESSAGING_CUSTOM_KEYS.googleReviewLink.displayName, input.googleReviewLink || ""),
  ]);
}

export async function sendTestMessage(
  locationId: string,
  input: { contactId: string; message: string; attachmentUrl?: string }
): Promise<void> {
  const accessToken = await getValidAccessToken(locationId);
  const body: Record<string, unknown> = {
    type: "SMS",
    contactId: input.contactId,
    message: input.message,
  };

  if (input.attachmentUrl) {
    body.attachments = [input.attachmentUrl];
  }

  const response = await fetch(`${GHL_BASE_URL}/conversations/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: "2021-04-15",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to send message: ${response.status} ${errorBody}`);
  }
}

// ─── Custom Field Discovery ──────────────────────────────────────────

// In-memory cache for custom field lookups (fieldKey -> fieldId) per location
// Keyed by locationId
const customFieldCache = new Map<string, Map<string, string>>();

/**
 * Normalize a field name for comparison.
 * Converts to lowercase and replaces spaces/hyphens with underscores.
 */
function normalizeFieldName(name: string): string {
  // Convert camelCase to snake_case, replace spaces/hyphens/other non-alphanumerics with
  // underscores, collapse multiple underscores, trim leading/trailing underscores,
  // and lowercase the result. This makes matching robust against keys like
  // "initialRequestDelay", "initial-request-delay", or "Initial Request Delay".
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s\-]+/g, "_")
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

/**
 * Fetch all custom fields for a location from GHL API.
 * Used internally by getCustomFieldIdByName.
 */
async function fetchLocationCustomFields(
  locationId: string,
  accessToken: string
): Promise<Array<{ id: string; fieldKey: string; displayName?: string }>> {
  // GHL API endpoint to list custom fields for a location
  const response = await fetch(
    `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}/custom-fields`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
    }
  );

  if (!response.ok) {
    const errorBody = await response.text();
    console.error(`[GHL] Failed to fetch custom fields: ${response.status} ${errorBody}`);
    return [];
  }

  const data = (await response.json()) as Record<string, unknown>;
  const fieldsArray = Array.isArray(data.customFields)
    ? data.customFields
    : Array.isArray(data.fields)
    ? data.fields
    : [];

  return fieldsArray
    .filter((field): field is Record<string, unknown> => !!field && typeof field === "object")
    .map((field: Record<string, unknown>) => ({
      id: typeof field.id === "string" ? field.id : "",
      fieldKey: typeof field.fieldKey === "string" ? field.fieldKey : typeof field.name === "string" ? field.name : "",
      displayName: typeof field.displayName === "string" ? field.displayName : typeof field.name === "string" ? field.name : "",
    }))
    .filter((field) => field.id && field.fieldKey);
}

/**
 * Get a custom field ID by searching for a field with a matching name.
 * Uses in-memory cache per location to minimize API calls.
 *
 * @param locationId - The GHL location ID
 * @param fieldNamePattern - The field name or key to search for (e.g., "initial_request_delay")
 * @returns The field ID if found, or null if not found
 */
export async function getCustomFieldIdByName(
  locationId: string,
  fieldNamePattern: string
): Promise<string | null> {
  const normalizedPattern = normalizeFieldName(fieldNamePattern);

  // Check cache first
  if (customFieldCache.has(locationId)) {
    const cachedFields = customFieldCache.get(locationId);
    if (cachedFields && cachedFields.has(normalizedPattern)) {
      return cachedFields.get(normalizedPattern) ?? null;
    }
  }

  try {
    const accessToken = await getValidAccessToken(locationId);
    const fields = await fetchLocationCustomFields(locationId, accessToken);

    // Build and cache the field map for this location
    const fieldMap = new Map<string, string>();
    for (const field of fields) {
      const normalized = normalizeFieldName(field.fieldKey);
      fieldMap.set(normalized, field.id);
    }

    customFieldCache.set(locationId, fieldMap);

    // Return the requested field; if not found, log available fields to help debugging
    const found = fieldMap.get(normalizedPattern) ?? null;
    if (!found) {
      const available = Array.from(fieldMap.keys()).slice(0, 50).join(", ");
      console.warn(
        `[GHL] Custom field not found for pattern "${fieldNamePattern}". Available fields: ${available}`
      );
    }

    return found;
  } catch (error) {
    console.error(`[GHL] Error discovering custom field "${fieldNamePattern}":`, error);
    return null;
  }
}

/**
 * Clear the custom field cache for a location.
 * Useful when custom fields are modified in GHL.
 */
export function clearCustomFieldCache(locationId?: string): void {
  if (locationId) {
    customFieldCache.delete(locationId);
  } else {
    customFieldCache.clear();
  }
}

/**
 * Upsert a custom value at the location level.
 * If a custom value with the given name exists, update it; otherwise create it.
 * 
 * @param locationId - The GHL location ID
 * @param name - The custom value name (e.g., "initial_request_scheduling")
 * @param value - The custom value (e.g., "48 hours")
 * @returns The created/updated custom value object with id, name, and value
 * @throws Error if the API call fails or token is invalid
 */
export async function upsertGhlCustomValue(
  locationId: string,
  name: string,
  value: string
): Promise<{ id: string; name: string; value: string }> {
  const accessToken = await getValidAccessToken(locationId);

  // First, fetch existing custom values to find if this one exists
  const getResponse = await fetch(
    `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}/customValues`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
    }
  );

  if (!getResponse.ok) {
    const errorBody = await getResponse.text();
    console.error(`[GHL] Failed to fetch custom values: ${getResponse.status} ${errorBody}`);
    throw new Error(`Failed to fetch custom values: ${getResponse.status}`);
  }

  const data = (await getResponse.json()) as { customValues?: Record<string, unknown>[] };
  const customValues = data.customValues ?? [];

  // Find an existing custom value by matching token, displayName, aliases, or normalized field names.
  let existingId: string | undefined;
  let existingName: string | undefined;

  const aliasCandidates =
    name in CUSTOM_VALUE_NAME_ALIASES ? CUSTOM_VALUE_NAME_ALIASES[name] : [];
  const searchNames = [name, ...aliasCandidates];

  // Two-pass matching to avoid accidental substring matches (e.g. "owner_first_name")
  // First pass: strict/normalized equality and exact alias matches
  for (const customValue of customValues) {
    const keyCandidates = [
      typeof customValue.fieldKey === "string" ? customValue.fieldKey : undefined,
      typeof customValue.key === "string" ? customValue.key : undefined,
      typeof customValue.name === "string" ? customValue.name : undefined,
      typeof customValue.displayName === "string" ? customValue.displayName : undefined,
    ].filter((candidate): candidate is string => !!candidate);

    for (const candidate of keyCandidates) {
      const candidateNorm = normalizeFieldName(candidate);
      const nameNorm = normalizeFieldName(name);

      // Exact match on raw string or normalized form
      if (candidate === name || candidateNorm === nameNorm) {
        existingId = typeof customValue.id === "string" ? customValue.id : undefined;
        existingName =
          typeof customValue.name === "string"
            ? customValue.name
            : typeof customValue.displayName === "string"
            ? customValue.displayName
            : undefined;
        break;
      }

      // Exact alias match (raw or normalized)
      if (
        Array.isArray(aliasCandidates) &&
        aliasCandidates.some((alias) => alias === candidate || normalizeFieldName(alias) === candidateNorm)
      ) {
        existingId = typeof customValue.id === "string" ? customValue.id : undefined;
        existingName =
          typeof customValue.name === "string"
            ? customValue.name
            : typeof customValue.displayName === "string"
            ? customValue.displayName
            : undefined;
        break;
      }
    }

    if (existingId) break;
  }

  // Second pass: fallback to broader matching for compatibility with older keys
  if (!existingId) {
    for (const customValue of customValues) {
      const keyCandidates = [
        typeof customValue.fieldKey === "string" ? customValue.fieldKey : undefined,
        typeof customValue.key === "string" ? customValue.key : undefined,
        typeof customValue.name === "string" ? customValue.name : undefined,
        typeof customValue.displayName === "string" ? customValue.displayName : undefined,
      ].filter((candidate): candidate is string => !!candidate);

      for (const candidate of keyCandidates) {
        if (
          searchNames.includes(candidate) ||
          searchNames.some((searchName) => matchesCustomKey(candidate, searchName)) ||
          searchNames.some((searchName) => matchesCustomKey(searchName, candidate))
        ) {
          existingId = typeof customValue.id === "string" ? customValue.id : undefined;
          existingName =
            typeof customValue.name === "string"
              ? customValue.name
              : typeof customValue.displayName === "string"
              ? customValue.displayName
              : undefined;
          break;
        }
      }

      if (existingId) break;
    }
  }

  // Determine URL and HTTP method
  const url = existingId
    ? `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}/customValues/${encodeURIComponent(existingId)}`
    : `${GHL_BASE_URL}/locations/${encodeURIComponent(locationId)}/customValues`;

  const method = existingId ? "PUT" : "POST";

  // Upsert the custom value
  // GHL API expects just name and value for custom values.
  // When an existing custom value was found, preserve its actual name to avoid creating new keys.
  const payload: Record<string, unknown> = { name: existingName || name, value };

  const upsertResponse = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
    body: JSON.stringify(payload),
  });

  if (!upsertResponse.ok) {
    const errorBody = await upsertResponse.text();
    console.error(`[GHL] Failed to upsert custom value "${name}":`, {
      status: upsertResponse.status,
      method,
      url,
      payload,
      errorBody,
    });
    throw new Error(`Failed to save custom value "${name}": ${upsertResponse.status} ${errorBody}`);
  }

  const upsertData = (await upsertResponse.json()) as Record<string, unknown>;
  const customValue: Record<string, unknown> =
    typeof upsertData.customValue === "object" && upsertData.customValue !== null
      ? (upsertData.customValue as Record<string, unknown>)
      : upsertData;

  if (!customValue) {
    const available = customValues.map((v) => (typeof v.name === "string" ? v.name : typeof v.key === "string" ? v.key : "<unknown>")).slice(0,50).join(", ");
    console.warn(`[GHL] upsertGhlCustomValue could not parse response for "${name}". Available values: ${available}`);
  }

  return {
    id: typeof customValue.id === "string" ? customValue.id : existingId ?? "",
    name: typeof customValue.name === "string" ? customValue.name : name,
    value: typeof customValue.value === "string" ? customValue.value : value,
  };
}

// ─── Token Exchange ──────────────────────────────────────────────────

/**
 * Exchange an authorization code for access + refresh tokens.
 * Called when a sub-account installs the app and GHL redirects back with a code.
 */
export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string
): Promise<GHLTokenResponse> {
  const response = await fetch(`${GHL_BASE_URL}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: ENV.ghlClientId,
      client_secret: ENV.ghlClientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      user_type: "Company",
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error("[GHL] Token exchange failed:", response.status, errorBody);
    throw new Error(`GHL token exchange failed: ${response.status}`);
  }

  return response.json() as Promise<GHLTokenResponse>;
}

/**
 * Refresh an access token using the refresh token.
 */
export async function refreshAccessToken(
  refreshToken: string
): Promise<GHLTokenResponse> {
  const response = await fetch(`${GHL_BASE_URL}/oauth/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: ENV.ghlClientId,
      client_secret: ENV.ghlClientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error("[GHL] Token refresh failed:", response.status, errorBody);
    throw new GHLTokenRefreshError(response.status, errorBody);
  }

  return response.json() as Promise<GHLTokenResponse>;
}

/** A failed call to GHL's refresh-token endpoint. */
export class GHLTokenRefreshError extends Error {
  constructor(
    public readonly status: number,
    public readonly responseBody: string
  ) {
    super(`GHL token refresh failed: ${status}`);
    this.name = "GHLTokenRefreshError";
  }

  /** GHL rejected the refresh token itself: only a reinstall can produce a new one. */
  get isInvalidRefreshToken(): boolean {
    return this.status === 401 || /invalid_grant|invalid refresh token/i.test(this.responseBody);
  }
}

/**
 * The stored refresh token is dead. For the agency row this blocks every new
 * sub-account install (including SaaS / snapshot auto-installs) until the agency
 * reinstalls the app.
 */
export class GHLReauthRequiredError extends Error {
  constructor(
    public readonly installationId: string,
    public readonly isAgency: boolean
  ) {
    super(
      isAgency
        ? `GHL agency refresh token for company ${installationId} is no longer valid. Reinstall the app at the agency level; until then no new sub-account can be connected.`
        : `GHL refresh token for location ${installationId} is no longer valid. The app must be reinstalled in this sub-account.`
    );
    this.name = "GHLReauthRequiredError";
  }
}

// ─── Installation Management ─────────────────────────────────────────

/**
 * Save or update a GHL installation after OAuth token exchange.
 */
export async function upsertInstallation(
  tokenResponse: GHLTokenResponse,
  locationId: string
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const normalizedLocationId = locationId.trim();
  const expiresAt = Date.now() + (Number(tokenResponse.expires_in) || 60 * 60 * 24) * 1000;
  const isCompanyToken = tokenResponse.userType === "Company" || !tokenResponse.locationId;
  const installationKey = isCompanyToken ? normalizedLocationId : normalizedLocationId;
  const companyId = tokenResponse.companyId ?? (isCompanyToken ? normalizedLocationId : null);

  await db
    .insert(ghlInstallations)
    .values({
      locationId: installationKey,
      companyId,
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token ?? tokenResponse.access_token,
      expiresAt,
      scopes: tokenResponse.scope ?? null,
      userId: tokenResponse.userId ?? null,
    })
    .onConflictDoUpdate({
      target: ghlInstallations.locationId,
      set: {
        accessToken: tokenResponse.access_token,
        refreshToken: tokenResponse.refresh_token ?? tokenResponse.access_token,
        expiresAt,
        scopes: tokenResponse.scope ?? null,
        companyId,
        userId: tokenResponse.userId ?? null,
        updatedAt: new Date(),
      },
    });
}

/**
 * Get an installation by locationId.
 */
// export async function getInstallation(
//   locationId: string
// ): Promise<GHLInstallation | undefined> {
//   const normalizedLocationId = locationId.trim();
//   const db = await getDb();
//   if (!db) return undefined;

//   const result = await db
//     .select()
//     .from(ghlInstallations)
//     .where(eq(ghlInstallations.locationId, normalizedLocationId))
//     .limit(1);

//   if (result.length > 0) {
//     return result[0];
//   }

//   const companyMatch = await db
//     .select()
//     .from(ghlInstallations)
//     .where(eq(ghlInstallations.companyId, normalizedLocationId))
//     .limit(1);

//   return companyMatch.length > 0 ? companyMatch[0] : undefined;
// }
/**
 * Get an installation by locationId.
 */
export async function getInstallation(
  locationId: string
): Promise<GHLInstallation | undefined> {
  const normalizedLocationId = locationId.trim();
  const db = await getDb();
  if (!db) return undefined;

  // Only search by exact locationId match. Do not fallback to companyId.
  // If a location doesn't have a token, it shouldn't use an agency token by accident.
  const result = await db
    .select()
    .from(ghlInstallations)
    .where(eq(ghlInstallations.locationId, normalizedLocationId))
    .limit(1);

  return result.length > 0 ? result[0] : undefined;
}

// export async function getAgencyInstallation(
//   companyId: string
// ): Promise<GHLInstallation | undefined> {
//   const normalizedCompanyId = companyId.trim();
//   const db = await getDb();
//   if (!db) return undefined;

//   const companyMatch = await db
//     .select()
//     .from(ghlInstallations)
//     .where(eq(ghlInstallations.companyId, normalizedCompanyId))
//     .limit(1);

//   if (companyMatch.length > 0) {
//     return companyMatch[0];
//   }

//   const fallbackMatch = await db
//     .select()
//     .from(ghlInstallations)
//     .where(eq(ghlInstallations.locationId, normalizedCompanyId))
//     .limit(1);

//   return fallbackMatch.length > 0 ? fallbackMatch[0] : undefined;
// }
export async function getAgencyInstallation(
  companyId: string
): Promise<GHLInstallation | undefined> {
  const normalizedCompanyId = companyId.trim();
  const db = await getDb();
  if (!db) return undefined;

  // We specifically look for the row where locationId equals the companyId.
  // In your upsertInstallation logic, Company tokens are stored with locationId = companyId.
  const companyMatch = await db
    .select()
    .from(ghlInstallations)
    .where(eq(ghlInstallations.locationId, normalizedCompanyId))
    .limit(1);

  if (companyMatch.length > 0) {
    return companyMatch[0];
  }

  return undefined;
}

/**
 * Get all installations (for admin view).
 */
export async function getAllInstallations(): Promise<GHLInstallation[]> {
  const db = await getDb();
  if (!db) return [];

  return db.select().from(ghlInstallations);
}

/**
 * Remove an installation by locationId.
 */
export async function removeInstallation(locationId: string): Promise<void> {
  const db = await getDb();
  if (!db) return;

  await db.delete(ghlInstallations).where(eq(ghlInstallations.locationId, locationId));
}

/**
 * The agency (Company) token is stored in the row whose locationId equals its companyId.
 */
export function isAgencyInstallation(installation: Pick<GHLInstallation, "locationId" | "companyId">): boolean {
  return Boolean(installation.companyId) && installation.companyId === installation.locationId;
}

/**
 * All agency (Company) installations.
 */
export async function getAgencyInstallations(): Promise<GHLInstallation[]> {
  const db = await getDb();
  if (!db) return [];

  return db
    .select()
    .from(ghlInstallations)
    .where(eq(ghlInstallations.locationId, ghlInstallations.companyId));
}

// ─── Token refresh (serialized) ──────────────────────────────────────
//
// GHL refresh tokens are single-use: refreshing returns a new refresh token and
// invalidates the old one. If two requests refresh with the same token at once,
// one of them is left holding a dead token. For the agency row that breaks every
// SaaS / snapshot auto-install, so refreshes are serialized twice over:
//  - in-process: concurrent callers for the same row share one refresh promise;
//  - across processes: a Postgres advisory lock, then the row is re-read, so a
//    refresh that another instance finished meanwhile is reused, not repeated.

type RefreshOptions = {
  /** Refresh only when the stored token expires within this many ms. */
  refreshIfExpiresWithinMs: number;
  /** The access token GHL just rejected (401). Forces a refresh unless the row already holds a newer token. */
  rejectedAccessToken?: string;
};

const refreshesInFlight = new Map<string, Promise<string>>();

function refreshInstallationWithLock(installationId: string, options: RefreshOptions): Promise<string> {
  const inFlight = refreshesInFlight.get(installationId);
  if (inFlight) return inFlight;

  const refresh = performLockedRefresh(installationId, options).finally(() => {
    refreshesInFlight.delete(installationId);
  });
  refreshesInFlight.set(installationId, refresh);
  return refresh;
}

async function performLockedRefresh(installationId: string, options: RefreshOptions): Promise<string> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ghl-token-refresh:${installationId}`}))`);

    const [installation] = await tx
      .select()
      .from(ghlInstallations)
      .where(eq(ghlInstallations.locationId, installationId))
      .limit(1);
    if (!installation) {
      throw new Error(`No GHL installation found for location: ${installationId}`);
    }

    const now = Date.now();
    const stillValid = now + TOKEN_REFRESH_BUFFER_MS < installation.expiresAt;
    if (options.rejectedAccessToken) {
      // Someone else already replaced the token GHL rejected.
      if (installation.accessToken !== options.rejectedAccessToken && stillValid) {
        return installation.accessToken;
      }
    } else if (now + options.refreshIfExpiresWithinMs < installation.expiresAt) {
      // Refreshed by another request or instance while we waited for the lock.
      return installation.accessToken;
    }

    const agency = isAgencyInstallation(installation);
    console.log(`[GHL] Refreshing ${agency ? "agency" : "location"} token for ${installationId}`);

    let newTokens: GHLTokenResponse;
    try {
      newTokens = await refreshAccessToken(installation.refreshToken);
    } catch (error) {
      if (error instanceof GHLTokenRefreshError && error.isInvalidRefreshToken) {
        const reauth = new GHLReauthRequiredError(installationId, agency);
        console.error(`[GHL] ${agency ? "AGENCY MUST REINSTALL THE APP" : "SUB-ACCOUNT MUST REINSTALL THE APP"}: ${reauth.message}`);
        throw reauth;
      }
      throw error;
    }

    await tx
      .update(ghlInstallations)
      .set({
        accessToken: newTokens.access_token,
        // Never fall back to the access token: that would store an unusable refresh token.
        refreshToken: newTokens.refresh_token || installation.refreshToken,
        expiresAt: Date.now() + (Number(newTokens.expires_in) || 60 * 60 * 24) * 1000,
        scopes: newTokens.scope ?? installation.scopes,
        updatedAt: new Date(),
      })
      .where(eq(ghlInstallations.locationId, installationId));

    return newTokens.access_token;
  });
}

/**
 * Get a valid access token for a location (or the agency row, by companyId), refreshing if needed.
 */
export async function getValidAccessToken(
  locationId: string
): Promise<string> {
  const installation = await getInstallation(locationId);
  if (!installation) {
    throw new Error(`No GHL installation found for location: ${locationId}`);
  }

  if (Date.now() + TOKEN_REFRESH_BUFFER_MS < installation.expiresAt) {
    return installation.accessToken;
  }

  try {
    return await refreshInstallationWithLock(locationId.trim(), {
      refreshIfExpiresWithinMs: TOKEN_REFRESH_BUFFER_MS,
    });
  } catch (error) {
    if (error instanceof GHLReauthRequiredError) throw error;
    console.error(`[GHL] Failed to refresh token for ${locationId}:`, error);
    throw new Error("Failed to refresh GHL access token. The app may need to be reinstalled.");
  }
}

/**
 * Refresh after GHL rejected an access token (401) and persist the rotated refresh token.
 * Pass the rejected token so a refresh that already happened elsewhere is reused.
 */
export async function refreshInstallationAccessToken(
  locationId: string,
  rejectedAccessToken?: string
): Promise<string> {
  return refreshInstallationWithLock(locationId.trim(), {
    refreshIfExpiresWithinMs: Number.POSITIVE_INFINITY,
    rejectedAccessToken,
  });
}

/**
 * Refresh agency tokens that expire within `windowMs`. Run on a schedule so the
 * agency refresh token is used regularly and a dead one is reported right away,
 * not when a customer's SaaS install fails.
 */
export async function keepAgencyTokensAlive(windowMs: number): Promise<void> {
  const agencies = await getAgencyInstallations();
  for (const agency of agencies) {
    if (Date.now() + windowMs < agency.expiresAt) continue;
    try {
      await refreshInstallationWithLock(agency.locationId, { refreshIfExpiresWithinMs: windowMs });
      console.log(`[GHL] Agency token kept alive for company ${agency.locationId}`);
    } catch (error) {
      // GHLReauthRequiredError is already logged loudly inside the refresh.
      if (!(error instanceof GHLReauthRequiredError)) {
        console.error(`[GHL] Agency token keep-alive failed for company ${agency.locationId}:`, error);
      }
    }
  }
}

// ─── GHL API Calls ───────────────────────────────────────────────────

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null && entry !== "")
  ) as T;
}

export interface GHLUpsertContactResponse {
  new?: boolean;
  contact?: {
    id?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export async function upsertContactWithTag(
  locationId: string,
  contact: {
    firstName?: string;
    lastName?: string;
    name?: string;
    email?: string;
    phone?: string;
    tags?: string[];
    source?: string;
  },
  options: { retryOnUnauthorized?: boolean } = {}
): Promise<GHLUpsertContactResponse> {
  const baseBody = cleanObject({
    locationId,
    firstName: contact.firstName,
    lastName: contact.lastName,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    tags: contact.tags ?? ["trigger-royal-review"],
    source: contact.source ?? "zapier",
  });

  const postContact = async (accessToken: string) => {
    const response = await fetch(`${GHL_BASE_URL}/contacts/upsert`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
      body: JSON.stringify(baseBody),
    });

    const body = await response.json().catch(() => ({}));
    return { response, body };
  };

  let accessToken = await getValidAccessToken(locationId);
  let { response, body } = await postContact(accessToken);

  if (!response.ok && response.status === 401 && options.retryOnUnauthorized !== false) {
    accessToken = await refreshInstallationAccessToken(locationId, accessToken);
    const retry = await postContact(accessToken);
    response = retry.response;
    body = retry.body;
  }

  if (!response.ok) {
    const errorMessage =
      typeof body === "object" && body !== null && typeof (body as Record<string, unknown>).message === "string"
        ? String((body as Record<string, unknown>).message)
        : `Failed to upsert contact: ${response.status}`;

    throw new Error(errorMessage);
  }

  return body as GHLUpsertContactResponse;
}

/**
 * Create a single contact in GHL.
 */
export async function createContact(
  locationId: string,
  contact: GHLContactData
): Promise<GHLCreateContactResponse> {
  const accessToken = await getValidAccessToken(locationId);

  const response = await fetch(`${GHL_BASE_URL}/contacts/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
    body: JSON.stringify({
      firstName: contact.firstName,
      lastName: contact.lastName,
      name: `${contact.firstName} ${contact.lastName}`.trim(),
      email: contact.email || undefined,
      phone: contact.phone || undefined,
      locationId,
      dnd: contact.dnd || false,
      source: "Royal Review - Add Contacts",
    }),
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({}));
    throw new Error(
      (errorBody as Record<string, string>).message ||
        `Failed to create contact: ${response.status}`
    );
  }

  return response.json() as Promise<GHLCreateContactResponse>;
}

export async function getContactById(
  locationId: string,
  contactId: string
): Promise<Record<string, unknown>> {
  const accessToken = await getValidAccessToken(locationId);

  const response = await fetch(`${GHL_BASE_URL}/contacts/${encodeURIComponent(contactId)}`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to fetch contact: ${response.status} ${errorBody}`);
  }

  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return (body.contact && typeof body.contact === "object") ? (body.contact as Record<string, unknown>) : body;
}

export async function updateContactById(
  locationId: string,
  contactId: string,
  updates: Record<string, unknown>
): Promise<Record<string, unknown>> {
  console.log("[GHL] updateContactById starting", { locationId, contactId });

  const accessToken = await getValidAccessToken(locationId);
  if (!accessToken) {
    throw new Error("Failed to get valid access token for location: " + locationId);
  }

  console.log("[GHL] Got access token, preparing payload");
  const payload = cleanObject(updates);
  console.log("[GHL] Payload to send:", payload);

  const response = await fetch(`${GHL_BASE_URL}/contacts/${encodeURIComponent(contactId)}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
    body: JSON.stringify(payload),
  });

  console.log("[GHL] PUT response status:", response.status);

  if (response.ok) {
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    console.log("[GHL] Success response:", body);
    return (body.contact && typeof body.contact === "object") ? (body.contact as Record<string, unknown>) : body;
  }

  const errorBody = await response.text();
  const errorMessage = `Failed to update contact: ${response.status} ${errorBody}`;
  console.error("[GHL] Error response:", errorMessage);
  throw new Error(errorMessage);
}

export async function deleteContactById(locationId: string, contactId: string): Promise<void> {
  console.log("[GHL] deleteContactById starting", { locationId, contactId });

  const accessToken = await getValidAccessToken(locationId);
  if (!accessToken) {
    throw new Error("Failed to get valid access token for location: " + locationId);
  }

  console.log("[GHL] Got access token, sending DELETE request");
  const response = await fetch(`${GHL_BASE_URL}/contacts/${encodeURIComponent(contactId)}`, {
    method: "DELETE",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      Version: GHL_API_VERSION,
    },
  });

  console.log("[GHL] DELETE response status:", response.status);

  if (!response.ok) {
    const errorBody = await response.text();
    const errorMessage = `Failed to delete contact: ${response.status} ${errorBody}`;
    console.error("[GHL] Delete error:", errorMessage);
    throw new Error(errorMessage);
  }

  console.log("[GHL] Delete succeeded");
}

export async function syncContactReviewStatus(locationId: string, contactId: string): Promise<{
  contact: Record<string, unknown>;
  reviewPipelineId: string | null;
  isWonInReviewPipeline: boolean;
  status: ReviewContactStatus;
  synced: boolean;
}> {
  const contact = await getContactById(locationId, contactId);
  const reviewPipelineId = await getReviewPipelineId(locationId);

  let isWonInReviewPipeline = false;
  if (reviewPipelineId) {
    try {
      isWonInReviewPipeline = await hasOpportunityInStatus(locationId, contactId, reviewPipelineId, "won");
    } catch (error) {
      console.warn(`[GHL] Failed to check won opportunity for contact ${contactId}:`, error);
    }
  } else {
    console.warn(`[GHL] No Review pipeline found for location ${locationId}`);
  }

  const status = calculateReviewContactStatus({ contact, isWonInReviewPipeline });

  return {
    contact,
    reviewPipelineId,
    isWonInReviewPipeline,
    status,
    synced: false,
  };
}

/**
 * Add a contact to the review reactivation workflow.
 */
export async function addContactToWorkflow(
  locationId: string,
  contactId: string,
  workflowId: string
): Promise<{ success: boolean }> {
  const accessToken = await getValidAccessToken(locationId);
  const eventStartTime = new Date().toISOString();
  const attempts = [
    {
      url: `${GHL_BASE_URL}/contacts/${contactId}/workflow/${workflowId}`,
      body: { eventStartTime },
    },
    {
      url: `${GHL_BASE_URL}/contacts/${contactId}/workflow`,
      body: { workflowId, eventStartTime },
    },
    {
      url: `${GHL_BASE_URL}/contacts/${contactId}/workflows/${workflowId}`,
      body: { eventStartTime },
    },
  ];

  let lastError = "";
  for (const attempt of attempts) {
    const response = await fetch(attempt.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
      body: JSON.stringify(attempt.body),
    });

    if (response.ok) {
      return { success: true };
    }

    const errorBody = await response.json().catch(() => ({}));
    lastError =
      (errorBody as Record<string, string>).message ||
      `Failed to add to workflow: ${response.status} (${attempt.url})`;

    if (response.status !== 404 && response.status !== 405) {
      break;
    }
  }

  throw new Error(lastError || `Failed to add contact ${contactId} to workflow ${workflowId}`);
}

/**
 * Add a tag to a contact. Tries several possible GHL endpoints and falls back
 * to creating the tag first then attaching it to the contact.
 */
export async function addTagToContact(
  locationId: string,
  contactId: string,
  tagName: string
): Promise<{ success: boolean }> {
  const accessToken = await getValidAccessToken(locationId);

  // Attempt a few common endpoints / shapes that GHL might accept.
  const attempts: Array<{ url: string; method?: string; body?: unknown }> = [
    { url: `${GHL_BASE_URL}/contacts/${contactId}/tags`, method: "POST", body: { tags: [tagName] } },
    { url: `${GHL_BASE_URL}/contacts/${contactId}/tag`, method: "POST", body: { tag: tagName } },
    { url: `${GHL_BASE_URL}/contacts/${contactId}`, method: "PATCH", body: { tags: [tagName] } },
  ];

  let lastError = "";
  for (const attempt of attempts) {
    try {
      const response = await fetch(attempt.url, {
        method: attempt.method ?? "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          Version: GHL_API_VERSION,
        },
        body: attempt.body ? JSON.stringify(attempt.body) : undefined,
      });

      if (response.ok) {
        return { success: true };
      }

      const body = await response.text().catch(() => "");
      lastError = `${response.status} ${body} (${attempt.url})`;

      // Try next attempt for 404/405; otherwise stop
      if (response.status !== 404 && response.status !== 405) break;
    } catch (err: any) {
      lastError = String(err?.message ?? err);
    }
  }

  // If direct contact-tagging failed, try creating the tag then attaching by id
  try {
    const createResp = await fetch(`${GHL_BASE_URL}/tags`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
      body: JSON.stringify({ name: tagName, locationId }),
    });

    if (createResp.ok) {
      const created = await createResp.json().catch(() => ({} as any));
      const tagId = (created && (created.id || created.tagId)) || undefined;
      if (tagId) {
        const attachResp = await fetch(`${GHL_BASE_URL}/contacts/${contactId}/tags/${tagId}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${accessToken}`,
            Version: GHL_API_VERSION,
          },
        });

        if (attachResp.ok) return { success: true };
        const body = await attachResp.text().catch(() => "");
        lastError = `${attachResp.status} ${body} (attach by id)`;
      }
    } else {
      const body = await createResp.text().catch(() => "");
      lastError = `${createResp.status} ${body} (create tag)`;
    }
  } catch (err: any) {
    lastError = String(err?.message ?? err);
  }

  throw new Error(lastError || `Failed to add tag ${tagName} to contact ${contactId}`);
}

/**
 * Process a single contact: create + tag with the trigger tag so workflows
 * configured to run on tag assignment will fire.
 */
export async function processContact(
  locationId: string,
  contact: GHLContactData,
  workflowId?: string
): Promise<{ contactId: string; enrolledInWorkflow: boolean }> {
  const result = await createContact(locationId, contact);
  const contactId = result.contact.id;

  // Tag-based workaround: add a trigger tag to the contact so existing GHL
  // workflows that are configured to start on that tag will run.
  const triggerTag = process.env.GHL_TRIGGER_TAG ?? "royal_review_personalizer";
  let enrolledInWorkflow = false;

  if (!contact.dnd) {
    try {
      await addTagToContact(locationId, contactId, triggerTag);
      // We can't reliably know whether a workflow was triggered by tagging,
      // so we return enrolledInWorkflow=false but the tag was added.
    } catch (error) {
      console.warn(`[GHL] Failed to add tag to contact ${contactId}:`, error);
    }
  }

  return { contactId, enrolledInWorkflow };
}


/**
 * Updates specific custom values when the app is installed in a sub-account.
 * 
 * @param locationId - The GHL location ID where the app was installed
 */
export async function updateCustomValuesOnInstall(locationId: string): Promise<void> {
  try {
    console.log(`[GHL Install] Starting custom value updates for location: ${locationId}`);
    
    // 1. Fetch location details to get the business name and owner first name
    const accessToken = await getValidAccessToken(locationId);
    const GHL_BASE_URL = "https://services.leadconnectorhq.com";
    const GHL_API_VERSION = "2021-07-28";
    
    // Fetch location data
    const locationResponse = await fetch(`${GHL_BASE_URL}/locations/${encodeURIComponent(locationId )}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
    });
    
    // Fetch business data (optional, but good if location name isn't enough)
    const businessResponse = await fetch(`${GHL_BASE_URL}/businesses/?locationId=${encodeURIComponent(locationId)}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        Version: GHL_API_VERSION,
      },
    });

    let locationName = "";
    let ownerFirstName = "";
    
    if (locationResponse.ok) {
      const data = await locationResponse.json() as any;
      const loc = data.location || data;
      locationName = loc.name || "";
      
      // Try to get owner first name from various possible fields
      if (loc.prospectInfo && loc.prospectInfo.firstName) {
        ownerFirstName = loc.prospectInfo.firstName;
      } else if (loc.firstName) {
        ownerFirstName = loc.firstName;
      }
    }
    
    if (businessResponse.ok) {
      const data = await businessResponse.json() as any;
      if (data.businesses && data.businesses.length > 0) {
        // If business name is available, prefer it over location name
        locationName = data.businesses[0].name || locationName;
      }
    }

    console.log(`[GHL Install] Fetched details for location ${locationId}: Owner="${ownerFirstName}", Business="${locationName}"`);

    // 2. Define the custom values to update based on requirements
    const customValuesToUpdate = [
      {
        name: "04. Business Owner First Name For Texts & Emails",
        value: ownerFirstName
      },
      {
        name: "05_business_name_for_texts__emails_senderid",
        value: locationName
      },
      {
        name: "06. Domain After The @ For Emails In This Sub-Account",
        value: "send.homeflowassistant.com"
      },
      {
        name: "07. How Many Review Requests Should Be Sent Every 14 Days? (Add a 0, 1, 5, or 20)",
        value: "1"
      },
      {
        name: "08. How Many Times Should We Follow-Up For A Review? (0, 1, 2, or 3)",
        value: "3"
      },
      {
        name: "10. Ask For A Referral If Customer Has Already Left A Review (Yes or No)",
        value: "No"
      },
      {
        name: "initial_request_scheduling",
        value: "24 Hours"
      }
    ];

    // 3. Update all custom values concurrently
    const updatePromises = customValuesToUpdate.map(cv => 
      upsertGhlCustomValue(locationId, cv.name, cv.value)
        .then(() => console.log(`[GHL Install] Successfully updated custom value: "${cv.name}"`))
        .catch(err => console.error(`[GHL Install] Failed to update custom value "${cv.name}":`, err))
    );

    await Promise.all(updatePromises);
    console.log(`[GHL Install] Finished updating all custom values for location: ${locationId}`);
    
  } catch (error) {
    console.error(`[GHL Install] Error updating custom values for location ${locationId}:`, error);
    // We don't rethrow here so that a failure in updating custom values doesn't crash the whole install process
  }
}