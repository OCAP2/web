import { rejectKeySession } from "./newKeySecret";
import type {
  ArchiveStatistics,
  MissionStatistics,
  PlayerMission,
  PlayerAuthoredRecording,
  PlayerLeaderboardPage,
  PlayerLeaderboardQuery,
  PlayerProfile,
  PlayerRef,
  PlayerSummary,
  PlayersSummary,
  Recording,
  RecordingPage,
  RecordingsSummary,
  WorldConfig,
  WorldInfo,
} from "./types";
import type { MunitionsCatalog } from "./munitions";
import type { ToolSet, HealthCheck, MapInfo, JobInfo } from "../pages/map-manager/types";

// ─── Response types for endpoints not covered in types.ts ───

export interface AuthConfig {
  mode: string;
}

export interface AdminAuthConfig {
  mode: string;
  adminSteamIds: string[];
  steamApiKeyConfigured: boolean;
  sessionTtl: string;
}

export interface ApiKeyRecord {
  id: number;
  name: string;
  role: string;
  prefix: string;
  tools: string[];
  createdAt: string;
  createdBy: string;
  expiresAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  status: "active" | "expired" | "revoked" | string;
}

export interface ApiKeyTool {
  name: string;
  title: string;
  access: string;
}

export interface ApiKeyList {
  keys: ApiKeyRecord[];
  configKeys: { admin: number; viewer: number };
  tools: ApiKeyTool[];
}

export interface NewApiKey {
  name: string;
  role: string;
  tools: string[];
  /** RFC 3339 time; empty never expires. */
  expiresAt: string;
}

export interface CreatedApiKey {
  key: ApiKeyRecord;
  secret: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  subject: string;
  role: string;
  action: string;
  arguments: Record<string, unknown> | null;
  status: number;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  clientIp?: string;
}

export interface AuditQuery {
  subject?: string;
  action?: string;
  failed?: boolean;
  limit?: number;
  /** Reads the entries older than this one. */
  beforeId?: number;
}

export interface AuditPage {
  entries: AuditEntry[];
  total: number;
  /** The `beforeId` of the next older page; absent on the last one. */
  nextBeforeId?: number;
}

export interface CustomizeConfig {
  enabled?: boolean;
  websiteURL?: string;
  websiteLogo?: string;
  websiteLogoSize?: string;
  disableKillCount?: boolean;
  hideMapFilters?: boolean;
  headerTitle?: string;
  headerSubtitle?: string;
  pageTitle?: string;
  cssOverrides?: Record<string, string>;
}

export interface BuildInfo {
  BuildVersion: string;
  BuildCommit: string;
  BuildDate: string;
}

export interface AuthState {
  authenticated: boolean;
  role?: string;
  steamId?: string;
  steamName?: string;
  steamAvatar?: string;
}

// ─── Error types ───

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly statusText: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Build an ApiError from a non-ok Response, extracting the server's
 * error detail (JSON `detail`/`error`/`message` field or raw text body)
 * so callers can show something more useful than the status code.
 */
async function apiErrorFromResponse(
  response: Response,
  prefix: string,
): Promise<ApiError> {
  let detail: string | undefined;
  try {
    const text = await response.text();
    if (text) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const candidate = parsed.detail ?? parsed.error ?? parsed.message;
        if (typeof candidate === "string" && candidate.length > 0) {
          detail = candidate;
        } else {
          detail = text;
        }
      } catch {
        detail = text;
      }
    }
  } catch {
    // ignore body read failures (test mocks, network races, etc.)
  }
  const message = detail
    ? `${prefix}: ${response.status} ${response.statusText} — ${detail}`
    : `${prefix}: ${response.status} ${response.statusText}`;
  return new ApiError(message, response.status, response.statusText, detail);
}

/**
 * Redirect viewer-flow requests to the root login page when their session
 * expires. No-op when the user is already there — otherwise a 401 from
 * the root page itself would trigger an infinite reload loop (e.g. in
 * password mode where the operator hasn't logged in yet).
 */
function redirectToLogin(): void {
  const base =
    ((globalThis as Record<string, unknown>).__BASE_PATH__ as string) ?? "";
  const target = base + "/";
  const here = window.location.pathname;
  if (here === target || here === target.replace(/\/$/, "") || here === "/") {
    return;
  }
  sessionStorage.setItem("ocap_return_to", here + window.location.search + window.location.hash);
  window.location.href = target;
}

/**
 * Redirect to sign in on a 401 to a request sent under the current auth state.
 * A request sent before a later sign-in, such as one started on the sign-in
 * page, answers for a state that no longer applies.
 */
function redirectIfSessionExpired(err: unknown, generation: number): void {
  if (err instanceof ApiError && err.status === 401 && generation === authGeneration) {
    redirectToLogin();
  }
}

// ─── Raw server response shape (snake_case from Go JSON tags) ───

interface RawRecording {
  id: number;
  world_name: string;
  mission_name: string;
  mission_author?: string;
  mission_duration: number;
  filename: string;
  date: string;
  tag?: string;
  storageFormat?: string;
  conversionStatus?: string;
  schemaVersion?: number;
  chunkCount?: number;
  player_count?: number;
  kill_count?: number;
  player_kill_count?: number;
  side_composition?: Record<string, { players: number; units: number; dead: number; kills: number }>;
  focusStart?: number;
  focusEnd?: number;
  serverVersion?: string;
  serverCommit?: string;
}

function mapRecording(raw: RawRecording): Recording {
  return {
    id: String(raw.id),
    worldName: raw.world_name,
    missionName: raw.mission_name,
    missionAuthor: raw.mission_author,
    missionDuration: raw.mission_duration,
    date: raw.date,
    tag: raw.tag,
    filename: raw.filename,
    storageFormat: raw.storageFormat,
    conversionStatus: raw.conversionStatus,
    schemaVersion: raw.schemaVersion,
    chunkCount: raw.chunkCount,
    playerCount: raw.player_count,
    killCount: raw.kill_count,
    playerKillCount: raw.player_kill_count,
    sideComposition: raw.side_composition,
    focusStart: raw.focusStart ?? undefined,
    focusEnd: raw.focusEnd ?? undefined,
    serverVersion: raw.serverVersion || undefined,
    serverCommit: raw.serverCommit || undefined,
  };
}

type RawPlayerMission = Omit<PlayerMission, "operationId"> & { operationId: number };
type RawPlayerAuthoredRecording = Omit<PlayerAuthoredRecording, "operationId"> & { operationId: number };

interface RawPlayerProfile extends Omit<PlayerProfile, "recordings" | "aliases" | "authoredRecordings"> {
  aliases?: string[];
  recordings: RawPlayerMission[];
  authoredRecordings?: RawPlayerAuthoredRecording[];
}

interface RawMissionStatistics extends Omit<MissionStatistics, "operationId" | "players"> {
  operationId: number;
  players: RawPlayerMission[];
}

// ─── Query filter parameters for recordings endpoint ───

export interface RecordingFilters {
  tag?: string;
  name?: string;
  newer?: string;
  older?: string;
}

export type RecordingSort = "date" | "name" | "duration";

/** One page of the recording list, filtered and sorted on the server. */
export interface RecordingQuery {
  /** Mission name, world name or world display name contains. */
  q?: string;
  /** Tag contains. */
  tag?: string;
  /** Tag equals, in the same case: what a tag chip selects. */
  tagExact?: string;
  /** Recorded on one of these worlds. */
  worlds?: string[];
  /** Recordings a player of this in-game name took part in. */
  player?: string;
  /** Recordings the player with this Steam UID took part in. */
  playerUid?: string;
  sort?: RecordingSort;
  dir?: "asc" | "desc";
  limit: number;
  /** Matches to skip. */
  offset?: number;
  /**
   * The `next` of the page before: continues right behind its last
   * recording, however the list changed since.
   */
  after?: string;
}

// ─── API Client ───

// ─── JWT token store ───

const TOKEN_KEY = "ocap_token";

let authToken: string | null = sessionStorage.getItem(TOKEN_KEY);

// Advances whenever the token changes. A failed request compares it with its
// value when the request was sent, so a 401 answering an earlier sign-in state
// is not mistaken for an expired session.
let authGeneration = 0;

export function setAuthToken(token: string | null): void {
  authToken = token;
  authGeneration++;
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_KEY);
  }
}

export function getAuthToken(): string | null {
  return authToken;
}

function authHeaders(): Record<string, string> {
  return authToken ? { Authorization: `Bearer ${authToken}` } : {};
}

// ─── API Client ───

export class ApiClient {
  private readonly baseUrl: string;

  /**
   * @param baseUrl - Base URL prefix for all API calls (default: "").
   *   Matches the Go server's prefixURL setting. A trailing slash is normalised internally.
   */
  constructor(baseUrl?: string) {
    // Default to the server-injected base path (set in index.html by the Go backend).
    // Falls back to empty string when not behind a prefix or in tests.
    const raw = baseUrl ?? ((globalThis as Record<string, unknown>).__BASE_PATH__ as string) ?? "";
    // Ensure no trailing slash so we can append /api/... cleanly
    this.baseUrl = raw.replace(/\/+$/, "");
  }

  // ─── Public helpers ───

  /**
   * Fetch the list of recordings, optionally filtered.
   * GET {baseUrl}/api/v1/operations
   */
  async getRecordings(filters?: RecordingFilters): Promise<Recording[]> {
    const params = new URLSearchParams();
    if (filters?.tag) params.set("tag", filters.tag);
    if (filters?.name) params.set("name", filters.name);
    if (filters?.newer) params.set("newer", filters.newer);
    if (filters?.older) params.set("older", filters.older);

    const qs = params.toString();
    const url = `${this.baseUrl}/api/v1/operations${qs ? `?${qs}` : ""}`;
    const data = await this.fetchJson<RawRecording[]>(url);
    return data.map(mapRecording);
  }

  /**
   * Fetch one page of the recording list.
   * GET {baseUrl}/api/v1/operations?limit=&after=&...
   */
  async getRecordingsPage(query: RecordingQuery): Promise<RecordingPage> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.tag) params.set("tag", query.tag);
    if (query.tagExact) params.set("tagExact", query.tagExact);
    for (const world of query.worlds ?? []) params.append("world", world);
    if (query.player) params.set("player", query.player);
    if (query.playerUid) params.set("playerUid", query.playerUid);
    if (query.sort) params.set("sort", query.sort);
    if (query.dir) params.set("dir", query.dir);
    params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    if (query.after) params.set("after", query.after);

    const response = await this.fetchViewer(`${this.baseUrl}/api/v1/operations?${params}`);
    const recordings = ((await response.json()) as RawRecording[]).map(mapRecording);
    // A server without paging answers with every recording, no total and no
    // next page.
    const total = Number(response.headers?.get("X-Total-Count") ?? NaN);
    return {
      recordings,
      total: Number.isFinite(total) ? total : (query.offset ?? 0) + recordings.length,
      next: response.headers?.get("X-Next-Cursor") || null,
    };
  }

  /**
   * Fetch the totals and filter options of every stored recording.
   * GET {baseUrl}/api/v1/operations/summary
   */
  async getRecordingsSummary(): Promise<RecordingsSummary> {
    const raw = await this.fetchJson<Partial<RecordingsSummary>>(`${this.baseUrl}/api/v1/operations/summary`);
    return {
      total: raw.total ?? 0,
      worlds: raw.worlds ?? [],
      tags: raw.tags ?? [],
      maxPlayers: raw.maxPlayers ?? 0,
      totalKills: raw.totalKills ?? 0,
    };
  }

  /**
   * Find players by in-game name or exact Steam UID, most active first.
   * GET {baseUrl}/api/v1/players?q=&limit=
   */
  async searchPlayers(query: string, limit: number): Promise<PlayerSummary[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    return this.fetchJson<PlayerSummary[]>(`${this.baseUrl}/api/v1/players?${params}`);
  }

  async getPlayerLeaderboard(query: PlayerLeaderboardQuery): Promise<PlayerLeaderboardPage> {
    const params = new URLSearchParams();
    if (query.query) params.set("q", query.query);
    for (const tag of query.tags ?? []) params.append("tag", tag);
    if (query.sort) params.set("sort", query.sort);
    if (query.dir) params.set("dir", query.dir);
    if (query.limit != null) params.set("limit", String(query.limit));
    if (query.after) params.set("after", query.after);
    return this.fetchJson<PlayerLeaderboardPage>(`${this.baseUrl}/api/v1/players/leaderboard?${params}`);
  }

  /** Fetch totals from the player index across all stored recordings. */
  async getPlayersSummary(): Promise<PlayersSummary> {
    const raw = await this.fetchJson<Partial<PlayersSummary>>(`${this.baseUrl}/api/v1/players/summary`);
    return {
      players: raw.players ?? 0,
      recordings: raw.recordings ?? 0,
      participations: raw.participations ?? 0,
      kills: raw.kills ?? 0,
      deaths: raw.deaths ?? 0,
    };
  }

  async getArchiveStatistics(): Promise<ArchiveStatistics> {
    return this.fetchJson<ArchiveStatistics>(`${this.baseUrl}/api/v1/statistics`);
  }

  async getMissionStatistics(id: string): Promise<MissionStatistics> {
    const url = `${this.baseUrl}/api/v1/operations/${encodeURIComponent(id)}/statistics`;
    const raw = await this.fetchJson<RawMissionStatistics>(url);
    return {
      ...raw,
      operationId: String(raw.operationId),
      players: raw.players.map((player) => ({ ...player, operationId: String(player.operationId) })),
    };
  }

  /**
   * Fetch a player's record across every indexed recording, by Steam UID when
   * the player has one, otherwise by in-game name.
   * GET {baseUrl}/api/v1/players/profile?uid= or ?name=
   */
  async getPlayerProfile(player: PlayerRef): Promise<PlayerProfile> {
    const params = new URLSearchParams(player.uid ? { uid: player.uid } : { name: player.name ?? "" });
    const raw = await this.fetchJson<RawPlayerProfile>(`${this.baseUrl}/api/v1/players/profile?${params}`);
    return {
      ...raw,
      aliases: raw.aliases ?? [],
      recordings: raw.recordings.map((r) => ({ ...r, operationId: String(r.operationId) })),
      authoredRecordings: (raw.authoredRecordings ?? []).map((r) => ({ ...r, operationId: String(r.operationId) })),
    };
  }

  /**
   * Fetch a single recording by ID or filename.
   * GET {baseUrl}/api/v1/operations/{id}
   */
  async getRecording(id: string): Promise<Recording> {
    const url = `${this.baseUrl}/api/v1/operations/${encodeURIComponent(id)}`;
    const data = await this.fetchJson<RawRecording>(url);
    return mapRecording(data);
  }

  /**
   * Fetch raw recording data (gzipped JSON served as a static file).
   * GET {baseUrl}/data/{filename}.json.gz
   */
  async getRecordingData(filename: string): Promise<ArrayBuffer> {
    const url = `${this.baseUrl}/data/${encodeURIComponent(filename)}.json.gz`;
    return this.fetchBuffer(url);
  }

  /**
   * Fetch a recording's v1 JSON stored uncompressed (static file). The server
   * checks and serves it apart from the `.json.gz`.
   * GET {baseUrl}/data/{filename}.json
   */
  async getRecordingPlainData(filename: string): Promise<ArrayBuffer> {
    const url = `${this.baseUrl}/data/${encodeURIComponent(filename)}.json`;
    return this.fetchBuffer(url);
  }

  /**
   * Fetch UI customization config.
   * GET {baseUrl}/api/v1/customize
   */
  async getCustomize(): Promise<CustomizeConfig> {
    return this.requestJson<CustomizeConfig>(
      `${this.baseUrl}/api/v1/customize`,
      { cache: "no-cache" },
    );
  }

  /**
   * Fetch server build/version info.
   * GET {baseUrl}/api/version
   */
  async getVersion(): Promise<BuildInfo> {
    return this.fetchJson<BuildInfo>(`${this.baseUrl}/api/version`);
  }

  /**
   * Fetch installed world metadata (name + display name).
   * GET {baseUrl}/api/v1/worlds
   */
  async getWorlds(): Promise<WorldInfo[]> {
    return this.fetchJson<WorldInfo[]>(`${this.baseUrl}/api/v1/worlds`);
  }

  /**
   * Fetch the optional deduplicated munitions catalog for blast radius
   * resolution. Returns null when the server does not expose the route or
   * the request fails, so playback falls back to built-in defaults.
   * GET {baseUrl}/api/v1/munitions
   */
  async getMunitionsCatalog(): Promise<MunitionsCatalog | null> {
    try {
      return await this.fetchJson<MunitionsCatalog>(`${this.baseUrl}/api/v1/munitions`);
    } catch {
      return null;
    }
  }

  /**
   * Probe for per-world map configuration with fallback chain:
   * 1. Local server: /images/maps/{worldName}/map.json
   * 2. PMTiles CDN: https://pmtiles.ocap2.com/{worldName}/map.json
   * 3. Legacy raster CDN: https://maps.ocap2.com/{worldName}/map.json
   * 4. Blank placeholder if nothing found
   */
  async getWorldConfig(worldName: string): Promise<WorldConfig> {
    const defaults: WorldConfig = {
      worldName,
      worldSize: 16384,
      imageSize: 16384,
      multiplier: 1,
      maxZoom: 6,
      minZoom: 0,
    };

    const normalizedName = worldName.toLowerCase();

    // 1. Try local map data
    try {
      const localUrl = `${this.baseUrl}/images/maps/${encodeURIComponent(normalizedName)}/map.json`;
      const local = await this.fetchJson<Partial<WorldConfig>>(localUrl);
      return {
        ...defaults,
        ...local,
        tileBaseUrl: `${this.baseUrl}/images/maps/${encodeURIComponent(normalizedName)}`,
        worldName,
      };
    } catch {
      // Local not available, try CDN
    }

    // 2. Try PMTiles CDN (MapLibre-capable)
    try {
      const pmtilesUrl = `https://pmtiles.ocap2.com/${encodeURIComponent(normalizedName)}/map.json`;
      const res = await fetch(pmtilesUrl, { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as Partial<WorldConfig>;
        return {
          ...defaults,
          ...data,
          maplibre: true,
          tileBaseUrl: `https://pmtiles.ocap2.com/${encodeURIComponent(normalizedName)}`,
          worldName,
        };
      }
    } catch {
      // PMTiles CDN not available
    }

    // 3. Try legacy raster CDN
    try {
      const rasterUrl = `https://maps.ocap2.com/${encodeURIComponent(normalizedName)}/map.json`;
      const res = await fetch(rasterUrl, { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as Partial<WorldConfig>;
        return {
          ...defaults,
          ...data,
          tileBaseUrl: `https://maps.ocap2.com/${encodeURIComponent(normalizedName)}`,
          worldName,
        };
      }
    } catch {
      // Raster CDN not available
    }

    // 4. Fallback — blank placeholder
    console.warn(`Map for world "${worldName}" not found locally or on CDN, using placeholder`);
    return { ...defaults, worldSize: 30720, imageSize: 30720 };
  }

  /**
   * Fetch a protobuf manifest as raw bytes (static file).
   * GET {baseUrl}/data/{filename}/manifest.pb
   */
  async getManifest(filename: string): Promise<ArrayBuffer> {
    const url = `${this.baseUrl}/data/${encodeURIComponent(filename)}/manifest.pb`;
    return this.fetchBuffer(url);
  }

  /**
   * Fetch a protobuf chunk as raw bytes (static file).
   * GET {baseUrl}/data/{filename}/chunks/{NNNN}.pb
   */
  async getChunk(
    filename: string,
    chunkIndex: number,
  ): Promise<ArrayBuffer> {
    const idx = String(chunkIndex).padStart(4, "0");
    const url = `${this.baseUrl}/data/${encodeURIComponent(filename)}/chunks/${idx}.pb`;
    return this.fetchBuffer(url);
  }

  /**
   * Fetch one player's snapshot sidecar as raw bytes (static file).
   * GET {baseUrl}/data/{filename}/snapshots/{unitId}.pb
   */
  async getPlayerSnapshots(
    filename: string,
    unitId: number,
  ): Promise<ArrayBuffer> {
    const url = `${this.baseUrl}/data/${encodeURIComponent(filename)}/snapshots/${unitId}.pb`;
    return this.fetchBuffer(url);
  }

  // ─── Auth methods ───

  getSteamLoginUrl(returnTo?: string): string {
    const rootPath = `${this.baseUrl || ""}/`;
    const returnPath = returnTo?.split(/[?#]/, 1)[0];
    const isRootReturn = returnPath === rootPath || returnPath === rootPath.replace(/\/$/, "") || returnPath === "/";
    if (returnTo && (!isRootReturn || !sessionStorage.getItem("ocap_return_to"))) {
      sessionStorage.setItem("ocap_return_to", returnTo);
    }
    return `${this.baseUrl}/api/v1/auth/steam`;
  }

  /**
   * Pops the saved return-to path (if any) from sessionStorage.
   * Returns null if nothing was saved.
   */
  popReturnTo(): string | null {
    const path = sessionStorage.getItem("ocap_return_to");
    if (path) {
      sessionStorage.removeItem("ocap_return_to");
    }
    return path;
  }

  consumeAuthToken(params: URLSearchParams): boolean {
    const token = params.get("auth_token");
    if (!token) return false;
    setAuthToken(token);
    return true;
  }

  async getAuthConfig(): Promise<AuthConfig> {
    try {
      return await this.requestJson<AuthConfig>(
        `${this.baseUrl}/api/v1/auth/config`,
        { cache: "no-cache" },
      );
    } catch {
      return { mode: "public" };
    }
  }

  async passwordLogin(password: string): Promise<string> {
    try {
      const data = await this.requestJson<{ token: string }>(
        `${this.baseUrl}/api/v1/auth/password`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password }),
        },
      );
      setAuthToken(data.token);
      return data.token;
    } catch (err) {
      if (err instanceof ApiError) {
        const message = err.status === 401 ? "Invalid password" : "Login failed";
        throw new ApiError(message, err.status, err.statusText, err.detail);
      }
      throw err;
    }
  }

  async getMe(): Promise<AuthState> {
    try {
      return await this.requestJson<AuthState>(
        `${this.baseUrl}/api/v1/auth/me`,
        { cache: "no-cache" },
      );
    } catch {
      return { authenticated: false };
    }
  }

  /**
   * Discards the stored token at once, then tells the server. The server does
   * not revoke tokens, so a stalled or failed request must not keep the
   * session in this browser.
   */
  async logout(): Promise<void> {
    const headers = authHeaders();
    setAuthToken(null);
    try {
      await this.request(`${this.baseUrl}/api/v1/auth/logout`, {
        method: "POST",
        headers,
      });
    } catch {
      // logout is fire-and-forget
    }
  }

  // ─── Admin recording methods ───

  async editRecording(
    id: string,
    data: { missionName?: string; tag?: string; date?: string; focusStart?: number | null; focusEnd?: number | null },
  ): Promise<Recording> {
    const raw = await this.requestJson<RawRecording>(
      `${this.baseUrl}/api/v1/operations/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
    );
    return mapRecording(raw);
  }

  async deleteRecording(id: string): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/operations/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  async retryConversion(id: string): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/operations/${encodeURIComponent(id)}/retry`,
      { method: "POST" },
    );
  }

  async uploadRecording(formData: FormData): Promise<void> {
    await this.request(`${this.baseUrl}/api/v1/operations/add`, {
      method: "POST",
      body: formData,
    });
  }

  // ─── Marker blacklist methods ───

  async getMarkerBlacklist(operationId: string): Promise<number[]> {
    return this.fetchJson<number[]>(
      `${this.baseUrl}/api/v1/operations/${encodeURIComponent(operationId)}/marker-blacklist`,
    );
  }

  async addMarkerBlacklist(
    operationId: string,
    playerEntityId: number,
  ): Promise<void> {
    return this.fetchBlacklistUpdate(operationId, playerEntityId, "PUT");
  }

  async removeMarkerBlacklist(
    operationId: string,
    playerEntityId: number,
  ): Promise<void> {
    return this.fetchBlacklistUpdate(operationId, playerEntityId, "DELETE");
  }

  private async fetchBlacklistUpdate(
    operationId: string,
    playerEntityId: number,
    method: "PUT" | "DELETE",
  ): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/operations/${encodeURIComponent(operationId)}/marker-blacklist/${playerEntityId}`,
      { method },
    );
  }

  // ─── Allowlist methods (admin) ───

  async getAdminAuthConfig(): Promise<AdminAuthConfig> {
    return this.fetchJsonAuth<AdminAuthConfig>(
      `${this.baseUrl}/api/v1/auth/admin-config`,
    );
  }

  async getAllowlist(): Promise<string[]> {
    const data = await this.fetchJsonAuth<{ steamIds: string[] }>(
      `${this.baseUrl}/api/v1/auth/allowlist`,
    );
    return data.steamIds;
  }

  async addToAllowlist(steamId: string): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/auth/allowlist/${encodeURIComponent(steamId)}`,
      { method: "PUT" },
    );
  }

  async removeFromAllowlist(steamId: string): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/auth/allowlist/${encodeURIComponent(steamId)}`,
      { method: "DELETE" },
    );
  }

  // ─── API keys and audit log (admin) ───

  async getApiKeys(): Promise<ApiKeyList> {
    return this.fetchJsonAuth<ApiKeyList>(`${this.baseUrl}/api/v1/admin/api-keys`);
  }

  async createApiKey(key: NewApiKey): Promise<CreatedApiKey> {
    return this.requestJson<CreatedApiKey>(`${this.baseUrl}/api/v1/admin/api-keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(key),
    });
  }

  async revokeApiKey(id: number): Promise<void> {
    await this.request(`${this.baseUrl}/api/v1/admin/api-keys/${id}`, { method: "DELETE" });
  }

  async getAuditLog(query: AuditQuery = {}): Promise<AuditPage> {
    const params = new URLSearchParams();
    if (query.subject) params.set("subject", query.subject);
    if (query.action) params.set("action", query.action);
    if (query.failed) params.set("failed", "true");
    if (query.limit) params.set("limit", String(query.limit));
    if (query.beforeId) params.set("beforeId", String(query.beforeId));
    const qs = params.toString();
    return this.fetchJsonAuth<AuditPage>(
      `${this.baseUrl}/api/v1/admin/audit${qs ? `?${qs}` : ""}`,
    );
  }

  // ─── MapTool methods ───

  async getMapToolHealth(): Promise<HealthCheck[]> {
    return this.fetchJsonAuth<HealthCheck[]>(`${this.baseUrl}/api/v1/maptool/health`);
  }

  async getMapToolTools(): Promise<ToolSet> {
    return this.fetchJsonAuth<ToolSet>(`${this.baseUrl}/api/v1/maptool/tools`);
  }

  async getMapToolMaps(): Promise<MapInfo[]> {
    return this.fetchJsonAuth<MapInfo[]>(`${this.baseUrl}/api/v1/maptool/maps`);
  }

  async deleteMapToolMap(name: string): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/maptool/maps/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
  }

  async importMapToolZip(
    file: File,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<JobInfo> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.baseUrl}/api/v1/maptool/maps/import`);

      const token = getAuthToken();
      if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

      if (onProgress) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded, e.total);
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(JSON.parse(xhr.responseText) as JobInfo);
        } else {
          if (xhr.status === 401) rejectKeySession(token);
          let msg = `${xhr.status} ${xhr.statusText}`;
          try {
            const body = JSON.parse(xhr.responseText) as { detail?: string; error?: string };
            if (body.detail) msg = body.detail;
            else if (body.error) msg = body.error;
          } catch { /* not JSON */ }
          reject(new ApiError(msg, xhr.status, xhr.statusText));
        }
      };

      xhr.onerror = () =>
        reject(new ApiError("Upload network error", 0, "Network Error"));

      const formData = new FormData();
      formData.append("file", file);
      xhr.send(formData);
    });
  }

  async restyleMapToolAll(): Promise<JobInfo> {
    return this.fetchJsonAuth<JobInfo>(
      `${this.baseUrl}/api/v1/maptool/maps/restyle`,
      "POST",
    );
  }

  async getMapToolJobs(): Promise<JobInfo[]> {
    return this.fetchJsonAuth<JobInfo[]>(`${this.baseUrl}/api/v1/maptool/jobs`);
  }

  async cancelMapToolJob(id: string): Promise<void> {
    await this.request(
      `${this.baseUrl}/api/v1/maptool/jobs/${encodeURIComponent(id)}/cancel`,
      { method: "POST" },
    );
  }

  getMapToolEventsUrl(): string {
    const token = getAuthToken();
    if (!token) return "";
    return `${this.baseUrl}/api/v1/maptool/events?token=${encodeURIComponent(token)}`;
  }

  // ─── Internal fetch helpers ───

  /**
   * Single fetch chokepoint: merges auth headers, throws ApiError with
   * the server's error detail on non-ok responses. Every other helper
   * routes through this so error handling and auth stay consistent.
   */
  private async request(url: string, init?: RequestInit): Promise<Response> {
    const initHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = { ...authHeaders(), ...initHeaders };
    const session = getAuthToken();
    const response = await fetch(url, { ...init, headers });
    // Clear pending issuance before reading the error body, even if the
    // admin switched panels while the request was in flight.
    if (response.status === 401) rejectKeySession(session);
    if (!response.ok) {
      const method = init?.method ?? "GET";
      throw await apiErrorFromResponse(response, `${method} ${url} failed`);
    }
    return response;
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await this.request(url, init);
    return response.json() as Promise<T>;
  }

  /**
   * Authenticated GET that redirects to the login flow on 401 (viewer
   * session expired). Used by the public viewer pages where we want a
   * graceful login bounce rather than a thrown error.
   */
  private async fetchJson<T>(url: string): Promise<T> {
    const response = await this.fetchViewer(url);
    return response.json() as Promise<T>;
  }

  /** The viewer-flow GET behind fetchJson, for callers that read headers. */
  private async fetchViewer(url: string): Promise<Response> {
    const generation = authGeneration;
    try {
      return await this.request(url, { cache: "no-store" });
    } catch (err) {
      redirectIfSessionExpired(err, generation);
      throw err;
    }
  }

  /** Same shape as fetchJson but for binary payloads (gzipped JSON, protobuf). */
  private async fetchBuffer(url: string): Promise<ArrayBuffer> {
    const generation = authGeneration;
    try {
      const response = await this.request(url);
      return await response.arrayBuffer();
    } catch (err) {
      redirectIfSessionExpired(err, generation);
      throw err;
    }
  }

  /**
   * Authenticated request returning JSON. Does NOT redirect on 401 —
   * admin-flow callers handle auth state themselves.
   */
  private async fetchJsonAuth<T>(
    url: string,
    method: string = "GET",
  ): Promise<T> {
    return this.requestJson<T>(url, { method, cache: "no-cache" });
  }
}
