import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { ApiClient, ApiError, setAuthToken, getAuthToken } from "../apiClient";
import type { CustomizeConfig, BuildInfo } from "../apiClient";

// ─── Helpers ───

function mockFetchJson(data: unknown, status = 200): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Not Found",
      json: () => Promise.resolve(data),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    }),
  );
}

function mockFetchBuffer(data: ArrayBuffer, status = 200): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Not Found",
      json: () => Promise.resolve(null),
      arrayBuffer: () => Promise.resolve(data),
    }),
  );
}

function mockFetchError(status: number, statusText: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      statusText,
      json: () => Promise.reject(new Error("should not read body")),
      arrayBuffer: () => Promise.reject(new Error("should not read body")),
    }),
  );
}

// ─── Tests ───

describe("ApiClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setAuthToken(null);
  });

  // ─── Constructor & URL construction ───

  describe("base URL handling", () => {
    it("defaults to empty prefix", async () => {
      mockFetchJson([]);
      const client = new ApiClient();
      await client.getRecordings();
      expect(fetch).toHaveBeenCalledWith(
        "/api/v1/operations",
        expect.anything(),
      );
    });

    it("strips trailing slashes from base URL", async () => {
      mockFetchJson([]);
      const client = new ApiClient("/custom///");
      await client.getRecordings();
      expect(fetch).toHaveBeenCalledWith(
        "/custom/api/v1/operations",
        expect.anything(),
      );
    });

    it("works with slash prefix", async () => {
      mockFetchJson([]);
      const client = new ApiClient("/");
      await client.getRecordings();
      expect(fetch).toHaveBeenCalledWith(
        "/api/v1/operations",
        expect.anything(),
      );
    });
  });

  // ─── getRecordings ───

  describe("getRecordings", () => {
    it("fetches operations and maps snake_case to camelCase", async () => {
      mockFetchJson([
        {
          id: 42,
          world_name: "Altis",
          mission_name: "Op Thunder",
          mission_duration: 3600.5,
          filename: "2024_01_01__op_thunder.json",
          date: "2024-01-01",
          tag: "coop",
        },
      ]);

      const client = new ApiClient("/aar/");
      const recs = await client.getRecordings();

      expect(recs).toHaveLength(1);
      expect(recs[0]).toEqual({
        id: "42",
        worldName: "Altis",
        missionName: "Op Thunder",
        missionDuration: 3600.5,
        date: "2024-01-01",
        tag: "coop",
        filename: "2024_01_01__op_thunder.json",
      });
    });

    it("passes filter parameters as query string", async () => {
      mockFetchJson([]);
      const client = new ApiClient("/aar/");
      await client.getRecordings({
        tag: "tvt",
        name: "thunder",
        newer: "2024-01-01",
        older: "2024-12-31",
      });

      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(url).toContain("tag=tvt");
      expect(url).toContain("name=thunder");
      expect(url).toContain("newer=2024-01-01");
      expect(url).toContain("older=2024-12-31");
    });

    it("omits empty filter values from query string", async () => {
      mockFetchJson([]);
      const client = new ApiClient("/aar/");
      await client.getRecordings({ tag: "", name: "test" });

      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(url).not.toContain("tag=");
      expect(url).toContain("name=test");
    });

    it("returns empty array when no recordings", async () => {
      mockFetchJson([]);
      const client = new ApiClient();
      const recs = await client.getRecordings();
      expect(recs).toEqual([]);
    });
  });

  // ─── getRecordingData ───

  describe("getRecordingData", () => {
    it("fetches binary data for a mission file", async () => {
      const buf = new Uint8Array([1, 2, 3, 4]).buffer;
      mockFetchBuffer(buf);

      const client = new ApiClient("/aar/");
      const result = await client.getRecordingData("my_mission");

      expect(fetch).toHaveBeenCalledWith("/aar/data/my_mission.json.gz", expect.anything());
      expect(new Uint8Array(result)).toEqual(new Uint8Array([1, 2, 3, 4]));
    });

    it("encodes special characters in filename", async () => {
      mockFetchBuffer(new ArrayBuffer(0));
      const client = new ApiClient("/aar/");
      await client.getRecordingData("mission with spaces");

      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(url).toContain("mission%20with%20spaces.json.gz");
    });
  });

  describe("getRecordingPlainData", () => {
    it("fetches a recording's uncompressed JSON by its own name", async () => {
      mockFetchBuffer(new Uint8Array([5, 6]).buffer);

      const client = new ApiClient("/aar/");
      const result = await client.getRecordingPlainData("mission with spaces");

      expect(fetch).toHaveBeenCalledWith("/aar/data/mission%20with%20spaces.json", expect.anything());
      expect(new Uint8Array(result)).toEqual(new Uint8Array([5, 6]));
    });
  });

  // ─── getCustomize ───

  describe("getCustomize", () => {
    it("returns customize config", async () => {
      const data: CustomizeConfig = {
        websiteURL: "https://example.com",
        websiteLogo: "/logo.png",
        websiteLogoSize: "64px",
        disableKillCount: true,
      };
      mockFetchJson(data);

      const client = new ApiClient("/aar/");
      const result = await client.getCustomize();

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/customize",
        expect.anything(),
      );
      expect(result).toEqual(data);
    });

    it("returns config with enabled false when disabled", async () => {
      mockFetchJson({ enabled: false });

      const client = new ApiClient("/aar/");
      const result = await client.getCustomize();

      expect(result).toEqual({ enabled: false });
    });
  });

  // ─── getVersion ───

  describe("getVersion", () => {
    it("returns build info", async () => {
      const data: BuildInfo = {
        BuildVersion: "v2.1.0",
        BuildCommit: "abc123",
        BuildDate: "2024-01-01",
      };
      mockFetchJson(data);

      const client = new ApiClient("/aar/");
      const result = await client.getVersion();

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/version",
        expect.anything(),
      );
      expect(result.BuildVersion).toBe("v2.1.0");
      expect(result.BuildCommit).toBe("abc123");
      expect(result.BuildDate).toBe("2024-01-01");
    });
  });

  // ─── getRecording ───

  describe("getRecording", () => {
    it("fetches a single recording by ID", async () => {
      mockFetchJson({
        id: 42,
        world_name: "Altis",
        mission_name: "Op Thunder",
        mission_duration: 3600.5,
        filename: "2024_01_01__op_thunder.json",
        date: "2024-01-01",
        tag: "coop",
      });

      const client = new ApiClient("/aar/");
      const rec = await client.getRecording("42");

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/operations/42",
        expect.anything(),
      );
      expect(rec.id).toBe("42");
      expect(rec.worldName).toBe("Altis");
      expect(rec.missionName).toBe("Op Thunder");
    });
  });

  // ─── getCustomize error ───

  describe("getCustomize error handling", () => {
    it("throws ApiError on non-OK response", async () => {
      mockFetchError(500, "Internal Server Error");

      const client = new ApiClient("/aar/");
      await expect(client.getCustomize()).rejects.toThrow(ApiError);
    });
  });

  // ─── getWorldConfig ───

  describe("getWorldConfig", () => {
    it("fetches world config from map.json", async () => {
      mockFetchJson({
        worldName: "altis",
        worldSize: 30720,
        maxZoom: 18,
        minZoom: 10,
      });

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("altis");

      expect(fetch).toHaveBeenCalledWith(
        "/aar/images/maps/altis/map.json",
        expect.anything(),
      );
      expect(result.worldName).toBe("altis");
      expect(result.worldSize).toBe(30720);
    });

    it("falls back to PMTiles CDN when local fetch fails", async () => {
      const fetchMock = vi.fn()
        // 1st call: local map.json → fail
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        })
        // 2nd call: pmtiles CDN → success
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () => Promise.resolve({ worldSize: 30720, maxZoom: 18, minZoom: 10 }),
        });
      vi.stubGlobal("fetch", fetchMock);

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("Altis");

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe("https://pmtiles.ocap2.com/altis/map.json");
      expect(result.worldName).toBe("Altis");
      expect(result.worldSize).toBe(30720);
      expect(result.maplibre).toBe(true);
      expect(result.tileBaseUrl).toBe("https://pmtiles.ocap2.com/altis");
    });

    it("falls back to raster CDN when local and PMTiles fail", async () => {
      const fetchMock = vi.fn()
        // 1st call: local map.json → fail
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        })
        // 2nd call: pmtiles CDN → fail
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        })
        // 3rd call: raster CDN → success
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () => Promise.resolve({ worldSize: 16384, maxZoom: 6, minZoom: 0 }),
        });
      vi.stubGlobal("fetch", fetchMock);

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("Stratis");

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[2][0]).toBe("https://maps.ocap2.com/stratis/map.json");
      expect(result.worldName).toBe("Stratis");
      expect(result.worldSize).toBe(16384);
      expect(result.maplibre).toBeUndefined();
      expect(result.tileBaseUrl).toBe("https://maps.ocap2.com/stratis");
    });

    it("returns placeholder when all sources fail", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi.fn()
        // 1st call: local → fail
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        })
        // 2nd call: pmtiles CDN → fail
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        })
        // 3rd call: raster CDN → fail
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        });
      vi.stubGlobal("fetch", fetchMock);

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("UnknownWorld");

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.worldSize).toBe(30720);
      expect(result.imageSize).toBe(30720);
      expect(result.tileBaseUrl).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("UnknownWorld"),
      );
      warnSpy.mockRestore();
    });

    it("falls back to PMTiles CDN when local fetch throws network error", async () => {
      const fetchMock = vi.fn()
        // 1st call: local → network error (throws)
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        // 2nd call: pmtiles CDN → success
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () => Promise.resolve({ worldSize: 30720 }),
        });
      vi.stubGlobal("fetch", fetchMock);

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("Altis");

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.maplibre).toBe(true);
    });

    it("returns placeholder when all sources throw network errors", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi.fn()
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockRejectedValueOnce(new TypeError("Failed to fetch"));
      vi.stubGlobal("fetch", fetchMock);

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("Broken");

      expect(result.worldSize).toBe(30720);
      expect(result.imageSize).toBe(30720);
      warnSpy.mockRestore();
    });

    it("skips PMTiles CDN when res.ok is false and tries raster CDN", async () => {
      const fetchMock = vi.fn()
        // 1st: local → ApiError (non-ok)
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: "Not Found",
          json: () => Promise.reject(new Error("no body")),
        })
        // 2nd: pmtiles CDN → 200 but res.ok = false (e.g. redirect gone wrong)
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          statusText: "Forbidden",
          json: () => Promise.reject(new Error("no body")),
        })
        // 3rd: raster CDN → success
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () => Promise.resolve({ worldSize: 16384 }),
        });
      vi.stubGlobal("fetch", fetchMock);

      const client = new ApiClient("/aar/");
      const result = await client.getWorldConfig("Tanoa");

      expect(result.worldName).toBe("Tanoa");
      expect(result.tileBaseUrl).toBe("https://maps.ocap2.com/tanoa");
    });
  });

  // ─── getManifest / getChunk ───

  describe("getManifest", () => {
    it("fetches manifest as ArrayBuffer via static data path", async () => {
      const buf = new Uint8Array([10, 20, 30]).buffer;
      mockFetchBuffer(buf);

      const client = new ApiClient("/aar/");
      const result = await client.getManifest("op-123");

      expect(fetch).toHaveBeenCalledWith(
        "/aar/data/op-123/manifest.pb",
        expect.anything(),
      );
      expect(new Uint8Array(result)).toEqual(new Uint8Array([10, 20, 30]));
    });
  });

  describe("getChunk", () => {
    it("fetches chunk as ArrayBuffer via static data path with zero-padded index", async () => {
      const buf = new Uint8Array([0xaa, 0xbb]).buffer;
      mockFetchBuffer(buf);

      const client = new ApiClient("/aar/");
      const result = await client.getChunk("op-123", 5);

      expect(fetch).toHaveBeenCalledWith(
        "/aar/data/op-123/chunks/0005.pb",
        expect.anything(),
      );
      expect(new Uint8Array(result)).toEqual(new Uint8Array([0xaa, 0xbb]));
    });
  });

  // ─── Paged recordings, summary and players ───

  describe("getRecordingsPage", () => {
    const raw = { id: 7, world_name: "altis", mission_name: "Op Paged", mission_duration: 60, filename: "paged", date: "2026-01-01" };

    function mockPage(data: unknown, headers?: Record<string, string>) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          statusText: "OK",
          json: () => Promise.resolve(data),
          headers: headers ? new Headers(headers) : undefined,
        }),
      );
    }

    it("sends every filter and reads the total header", async () => {
      mockPage([raw], { "X-Total-Count": "42" });
      const client = new ApiClient("/aar/");
      const page = await client.getRecordingsPage({
        q: "op", tag: "TvT", tagExact: "COOP", worlds: ["altis", "stratis"], player: "Nosey", playerUid: "76561190000000001",
        sort: "name", dir: "desc", limit: 50, offset: 100,
      });

      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(url).toBe("/aar/api/v1/operations?q=op&tag=TvT&tagExact=COOP&world=altis&world=stratis&player=Nosey&playerUid=76561190000000001&sort=name&dir=desc&limit=50&offset=100");
      expect(page.total).toBe(42);
      expect(page.next).toBeNull();
      expect(page.recordings).toEqual([expect.objectContaining({ id: "7", missionName: "Op Paged", worldName: "altis" })]);
    });

    it("continues after a cursor and reads the next one", async () => {
      mockPage([raw], { "X-Total-Count": "42", "X-Next-Cursor": "cursor-2" });
      const page = await new ApiClient().getRecordingsPage({ limit: 1, after: "cursor-1" });
      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(url).toBe("/api/v1/operations?limit=1&after=cursor-1");
      expect(page.next).toBe("cursor-2");
    });

    it("sends only the page when no filter is set", async () => {
      mockPage([], { "X-Total-Count": "0" });
      await new ApiClient().getRecordingsPage({ limit: 10, offset: 0 });
      const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(url).toBe("/api/v1/operations?limit=10&offset=0");
    });

    it("counts the recordings it got when the server sends no total", async () => {
      mockPage([raw, raw], {});
      expect((await new ApiClient().getRecordingsPage({ limit: 10, offset: 5 })).total).toBe(7);
      mockPage([raw]);
      const page = await new ApiClient().getRecordingsPage({ limit: 10 });
      expect(page.total).toBe(1);
      expect(page.next).toBeNull();
    });

    it("redirects to login on 401", async () => {
      window.history.replaceState(null, "", "/players");
      mockFetchError(401, "Unauthorized");
      await expect(new ApiClient().getRecordingsPage({ limit: 10, offset: 0 })).rejects.toBeInstanceOf(ApiError);
      expect(sessionStorage.getItem("ocap_return_to")).toBe("/players");
      sessionStorage.removeItem("ocap_return_to");
      window.history.replaceState(null, "", "/");
    });

    it("rethrows other errors without redirecting", async () => {
      sessionStorage.removeItem("ocap_return_to");
      mockFetchError(500, "Server Error");
      await expect(new ApiClient().getRecordingsSummary()).rejects.toMatchObject({ status: 500 });
      expect(sessionStorage.getItem("ocap_return_to")).toBeNull();
    });
  });

  describe("getRecordingsSummary", () => {
    it("fetches the summary", async () => {
      const summary = { total: 3, worlds: ["altis"], tags: ["TvT"], maxPlayers: 40, totalKills: 12 };
      mockFetchJson(summary);
      expect(await new ApiClient("/aar").getRecordingsSummary()).toEqual(summary);
      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/operations/summary", expect.anything());
    });

    it("fills in what the server left out", async () => {
      mockFetchJson({});
      expect(await new ApiClient().getRecordingsSummary()).toEqual({ total: 0, worlds: [], tags: [], maxPlayers: 0, totalKills: 0 });
    });
  });

  describe("searchPlayers", () => {
    it("searches by name with a limit", async () => {
      const players = [{ name: "Nosey", missions: 3, kills: 5, deaths: 1, lastPlayed: "2026-01-01" }];
      mockFetchJson(players);
      expect(await new ApiClient().searchPlayers("no sey", 8)).toEqual(players);
      expect(fetch).toHaveBeenCalledWith("/api/v1/players?q=no+sey&limit=8", expect.anything());
    });
  });

  describe("getPlayerProfile", () => {
    const rawProfile = {
      name: "Nosey", missions: 1, kills: 1, vehicleKills: 0, teamKills: 0, deaths: 0,
      firstPlayed: "2026-01-01", lastPlayed: "2026-01-01", sides: { WEST: 1 },
      recordings: [{ operationId: 9, missionName: "Op", worldName: "altis", date: "2026-01-01", tag: "", filename: "op", missionDuration: 60, name: "Nosey", side: "WEST", role: "", group: "", kills: 1, vehicleKills: 0, teamKills: 0, deaths: 0 }],
    };

    it("fetches a player recorded without a Steam UID by name and turns recording ids into strings", async () => {
      mockFetchJson(rawProfile);
      const profile = await new ApiClient().getPlayerProfile({ name: "Nosey #1" });
      expect(fetch).toHaveBeenCalledWith("/api/v1/players/profile?name=Nosey+%231", expect.anything());
      expect(profile.recordings[0].operationId).toBe("9");
      expect(profile.sides).toEqual({ WEST: 1 });
      expect(profile.aliases, "a server that sends no aliases means none").toEqual([]);
    });

    it("fetches a player by Steam UID, which wins over the name", async () => {
      mockFetchJson({ ...rawProfile, uid: "76561190000000001", aliases: ["Ghost"] });
      const profile = await new ApiClient().getPlayerProfile({ uid: "76561190000000001", name: "Nosey" });
      expect(fetch).toHaveBeenCalledWith("/api/v1/players/profile?uid=76561190000000001", expect.anything());
      expect(profile.uid).toBe("76561190000000001");
      expect(profile.aliases).toEqual(["Ghost"]);
    });

    it("sends an empty name when given neither", async () => {
      mockFetchJson(rawProfile);
      await new ApiClient().getPlayerProfile({});
      expect(fetch).toHaveBeenCalledWith("/api/v1/players/profile?name=", expect.anything());
    });
  });

  // ─── getSteamLoginUrl ───

  describe("getSteamLoginUrl", () => {
    it("returns the Steam auth endpoint URL", () => {
      const client = new ApiClient("/aar/");
      expect(client.getSteamLoginUrl()).toBe("/aar/api/v1/auth/steam");
    });

    it("works with empty base URL", () => {
      const client = new ApiClient();
      expect(client.getSteamLoginUrl()).toBe("/api/v1/auth/steam");
    });

    it("saves returnTo path in sessionStorage when provided", () => {
      const client = new ApiClient();
      client.getSteamLoginUrl("/recording/42/my-mission");
      expect(sessionStorage.getItem("ocap_return_to")).toBe("/recording/42/my-mission");
    });

    it("does not save returnTo when not provided", () => {
      const client = new ApiClient();
      sessionStorage.removeItem("ocap_return_to");
      client.getSteamLoginUrl();
      expect(sessionStorage.getItem("ocap_return_to")).toBeNull();
    });

    it("keeps a protected prefixed destination when sign-in starts at the prefixed root", () => {
      sessionStorage.setItem("ocap_return_to", "/archive/op/1/weapons");
      new ApiClient("/archive/").getSteamLoginUrl("/archive/");
      expect(sessionStorage.getItem("ocap_return_to")).toBe("/archive/op/1/weapons");
    });

    it("keeps the queued destination when the prefixed root has no trailing slash", () => {
      sessionStorage.setItem("ocap_return_to", "/archive/op/1/weapons");
      new ApiClient("/archive/").getSteamLoginUrl("/archive");
      expect(sessionStorage.getItem("ocap_return_to")).toBe("/archive/op/1/weapons");
    });
  });

  // ─── popReturnTo ───

  describe("popReturnTo", () => {
    it("returns and removes saved path", () => {
      const client = new ApiClient();
      sessionStorage.setItem("ocap_return_to", "/recording/7/test");
      expect(client.popReturnTo()).toBe("/recording/7/test");
      expect(sessionStorage.getItem("ocap_return_to")).toBeNull();
    });

    it("returns null when nothing saved", () => {
      const client = new ApiClient();
      sessionStorage.removeItem("ocap_return_to");
      expect(client.popReturnTo()).toBeNull();
    });
  });

  // ─── consumeAuthToken ───

  describe("consumeAuthToken", () => {
    it("returns false when no auth_token param exists", () => {
      const client = new ApiClient();
      const params = new URLSearchParams("");
      expect(client.consumeAuthToken(params)).toBe(false);
      expect(getAuthToken()).toBeNull();
    });

    it("reads auth_token from params and stores in session", () => {
      const client = new ApiClient();
      const params = new URLSearchParams("auth_token=test-jwt-token");
      expect(client.consumeAuthToken(params)).toBe(true);
      expect(getAuthToken()).toBe("test-jwt-token");
    });
  });

  // ─── getMe ───

  describe("getMe", () => {
    it("returns auth state when authenticated", async () => {
      setAuthToken("my-jwt");
      mockFetchJson({ authenticated: true });

      const client = new ApiClient("/aar/");
      const result = await client.getMe();

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/me", {
        headers: { Authorization: "Bearer my-jwt" },
        cache: "no-cache",
      });
      expect(result).toEqual({ authenticated: true });
    });

    it("sends no auth header when no token stored", async () => {
      mockFetchJson({ authenticated: false });

      const client = new ApiClient("/aar/");
      const result = await client.getMe();

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/me", {
        headers: {},
        cache: "no-cache",
      });
      expect(result).toEqual({ authenticated: false });
    });

    it("returns {authenticated: false} on non-OK response", async () => {
      mockFetchError(401, "Unauthorized");

      const client = new ApiClient("/aar/");
      const result = await client.getMe();

      expect(result).toEqual({ authenticated: false });
    });
  });

  // ─── logout ───

  describe("logout", () => {
    it("posts to logout endpoint and clears token", async () => {
      setAuthToken("my-jwt");
      mockFetchJson(null);

      const client = new ApiClient("/aar/");
      await client.logout();

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/logout", {
        method: "POST",
        headers: { Authorization: "Bearer my-jwt" },
      });
      expect(getAuthToken()).toBeNull();
    });

    it("clears the token before the request settles", async () => {
      setAuthToken("my-jwt");
      vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));

      void new ApiClient("/aar/").logout();

      expect(getAuthToken()).toBeNull();
      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/logout", {
        method: "POST",
        headers: { Authorization: "Bearer my-jwt" },
      });
    });
  });

  // ─── editRecording ───

  describe("editRecording", () => {
    it("patches operation and returns mapped result", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson({
        id: 42,
        world_name: "Altis",
        mission_name: "Updated",
        mission_duration: 3600.5,
        filename: "2024_01_01__updated.json",
        date: "2024-01-01",
        tag: "coop",
      });

      const client = new ApiClient("/aar/");
      const result = await client.editRecording("42", {
        missionName: "Updated",
      });

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/operations/42", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: "Bearer admin-jwt" },
        body: JSON.stringify({ missionName: "Updated" }),
      });
      expect(result).toEqual({
        id: "42",
        worldName: "Altis",
        missionName: "Updated",
        missionDuration: 3600.5,
        filename: "2024_01_01__updated.json",
        date: "2024-01-01",
        tag: "coop",
      });
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(403, "Forbidden");

      const client = new ApiClient("/aar/");
      await expect(
        client.editRecording("42", { missionName: "X" }),
      ).rejects.toThrow(ApiError);
    });
  });

  // ─── deleteRecording ───

  describe("deleteRecording", () => {
    it("sends DELETE request with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null);

      const client = new ApiClient("/aar/");
      await client.deleteRecording("42");

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/operations/42", {
        method: "DELETE",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(404, "Not Found");

      const client = new ApiClient("/aar/");
      await expect(client.deleteRecording("42")).rejects.toThrow(ApiError);
    });
  });

  // ─── retryConversion ───

  describe("retryConversion", () => {
    it("posts retry request with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null);

      const client = new ApiClient("/aar/");
      await client.retryConversion("42");

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/operations/42/retry", {
        method: "POST",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(500, "Internal Server Error");

      const client = new ApiClient("/aar/");
      await expect(client.retryConversion("42")).rejects.toThrow(ApiError);
    });
  });

  // ─── uploadRecording ───

  describe("uploadRecording", () => {
    it("posts FormData with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null);

      const client = new ApiClient("/aar/");
      const formData = new FormData();
      formData.append("file", new Blob(["data"]), "mission.json");
      await client.uploadRecording(formData);

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/operations/add", {
        method: "POST",
        headers: { Authorization: "Bearer admin-jwt" },
        body: formData,
      });
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(413, "Payload Too Large");

      const client = new ApiClient("/aar/");
      const formData = new FormData();
      await expect(client.uploadRecording(formData)).rejects.toThrow(ApiError);
    });
  });

  // ─── Marker blacklist ───

  describe("getMarkerBlacklist", () => {
    it("fetches blacklisted player IDs", async () => {
      mockFetchJson([5, 10, 42]);

      const client = new ApiClient("/aar/");
      const result = await client.getMarkerBlacklist("99");

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/operations/99/marker-blacklist",
        expect.objectContaining({ cache: "no-store" }),
      );
      expect(result).toEqual([5, 10, 42]);
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(500, "Internal Server Error");

      const client = new ApiClient("/aar/");
      await expect(client.getMarkerBlacklist("99")).rejects.toThrow(ApiError);
    });
  });

  describe("addMarkerBlacklist", () => {
    it("sends PUT with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null, 204);

      const client = new ApiClient("/aar/");
      await client.addMarkerBlacklist("99", 42);

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/operations/99/marker-blacklist/42",
        expect.objectContaining({
          method: "PUT",
          headers: { Authorization: "Bearer admin-jwt" },
        }),
      );
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(401, "Unauthorized");

      const client = new ApiClient("/aar/");
      await expect(client.addMarkerBlacklist("99", 42)).rejects.toThrow(ApiError);
    });
  });

  describe("removeMarkerBlacklist", () => {
    it("sends DELETE with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null, 204);

      const client = new ApiClient("/aar/");
      await client.removeMarkerBlacklist("99", 42);

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/operations/99/marker-blacklist/42",
        expect.objectContaining({
          method: "DELETE",
          headers: { Authorization: "Bearer admin-jwt" },
        }),
      );
    });

    it("throws ApiError on failure", async () => {
      mockFetchError(401, "Unauthorized");

      const client = new ApiClient("/aar/");
      await expect(client.removeMarkerBlacklist("99", 42)).rejects.toThrow(ApiError);
    });
  });

  // ─── Error handling ───

  describe("error handling", () => {
    it("throws ApiError on non-OK response", async () => {
      mockFetchError(404, "Not Found");

      const client = new ApiClient("/aar/");
      await expect(client.getRecordings()).rejects.toThrow(ApiError);
    });

    it("ApiError contains status code and statusText", async () => {
      mockFetchError(500, "Internal Server Error");

      const client = new ApiClient("/aar/");
      try {
        await client.getVersion();
        expect.fail("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        const err = e as ApiError;
        expect(err.status).toBe(500);
        expect(err.statusText).toBe("Internal Server Error");
        expect(err.message).toContain("500");
      }
    });

    it("throws ApiError for binary endpoints too", async () => {
      mockFetchError(403, "Forbidden");

      const client = new ApiClient("/aar/");
      await expect(client.getRecordingData("x")).rejects.toThrow(ApiError);
    });

    it("propagates network errors as-is", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      );

      const client = new ApiClient("/aar/");
      await expect(client.getRecordings()).rejects.toThrow(TypeError);
    });
  });

  // ─── MapTool methods ───

  describe("getMapToolTools", () => {
    it("fetches tools from maptool API", async () => {
      const tools = [{ name: "pmtiles", found: true, path: "/usr/bin/pmtiles", required: true }];
      mockFetchJson(tools);
      setAuthToken("tok");

      const client = new ApiClient();
      const result = await client.getMapToolTools();
      expect(result).toEqual(tools);

      const [url, opts] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe("/api/v1/maptool/tools");
      expect(opts.headers.Authorization).toBe("Bearer tok");
    });

    it("throws on error", async () => {
      mockFetchError(403, "Forbidden");
      setAuthToken("tok");
      const client = new ApiClient();
      await expect(client.getMapToolTools()).rejects.toThrow(ApiError);
    });
  });

  describe("getMapToolMaps", () => {
    it("fetches maps list", async () => {
      const maps = [{ name: "Altis", status: "complete", worldSize: 30720 }];
      mockFetchJson(maps);
      setAuthToken("tok");

      const client = new ApiClient();
      const result = await client.getMapToolMaps();
      expect(result).toEqual(maps);

      const [url] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe("/api/v1/maptool/maps");
    });
  });

  describe("deleteMapToolMap", () => {
    it("sends DELETE with auth header", async () => {
      mockFetchJson(null);
      setAuthToken("tok");

      const client = new ApiClient();
      await client.deleteMapToolMap("Altis");

      const [url, opts] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe("/api/v1/maptool/maps/Altis");
      expect(opts.method).toBe("DELETE");
      expect(opts.headers.Authorization).toBe("Bearer tok");
    });

    it("throws on error", async () => {
      mockFetchError(404, "Not Found");
      setAuthToken("tok");
      const client = new ApiClient();
      await expect(client.deleteMapToolMap("NoMap")).rejects.toThrow(ApiError);
    });

    it("encodes map name in URL", async () => {
      mockFetchJson(null);
      setAuthToken("tok");

      const client = new ApiClient();
      await client.deleteMapToolMap("map with spaces");

      const [url] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe("/api/v1/maptool/maps/map%20with%20spaces");
    });
  });

  describe("restyleMapToolAll", () => {
    it("sends POST to restyle endpoint", async () => {
      const job = { id: "j1", worldName: "all", status: "pending" };
      mockFetchJson(job);
      setAuthToken("tok");

      const client = new ApiClient();
      const result = await client.restyleMapToolAll();
      expect(result).toEqual(job);

      const [url, opts] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe("/api/v1/maptool/maps/restyle");
      expect(opts.method).toBe("POST");
    });
  });

  describe("getMapToolJobs", () => {
    it("fetches jobs list", async () => {
      const jobs = [{ id: "j1", worldName: "Altis", status: "done" }];
      mockFetchJson(jobs);
      setAuthToken("tok");

      const client = new ApiClient();
      const result = await client.getMapToolJobs();
      expect(result).toEqual(jobs);
    });
  });

  describe("cancelMapToolJob", () => {
    it("sends POST to cancel endpoint", async () => {
      mockFetchJson(null);
      setAuthToken("tok");

      const client = new ApiClient();
      await client.cancelMapToolJob("job-123");

      const [url, opts] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(url).toBe("/api/v1/maptool/jobs/job-123/cancel");
      expect(opts.method).toBe("POST");
    });

    it("throws on error", async () => {
      mockFetchError(404, "Not Found");
      setAuthToken("tok");
      const client = new ApiClient();
      await expect(client.cancelMapToolJob("bad")).rejects.toThrow(ApiError);
    });
  });

  describe("getMapToolEventsUrl", () => {
    it("returns empty string when not authenticated", () => {
      setAuthToken(null as unknown as string);
      const client = new ApiClient();
      expect(client.getMapToolEventsUrl()).toBe("");
    });

    it("returns URL with token when authenticated", () => {
      setAuthToken("my-token");
      const client = new ApiClient();
      expect(client.getMapToolEventsUrl()).toBe(
        "/api/v1/maptool/events?token=my-token",
      );
    });

    it("encodes token in URL", () => {
      setAuthToken("tok/en=special");
      const client = new ApiClient();
      expect(client.getMapToolEventsUrl()).toContain(
        "token=tok%2Fen%3Dspecial",
      );
    });

    it("respects base URL prefix", () => {
      setAuthToken("tok");
      const client = new ApiClient("/aar");
      expect(client.getMapToolEventsUrl()).toBe(
        "/aar/api/v1/maptool/events?token=tok",
      );
    });
  });

  describe("importMapToolZip", () => {
    let lastXhr: {
      open: ReturnType<typeof vi.fn>;
      setRequestHeader: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
      upload: { onprogress: ((e: unknown) => void) | null };
      onload: (() => void) | null;
      onerror: (() => void) | null;
      status: number;
      statusText: string;
      responseText: string;
    };

    class MockXHR {
      open = vi.fn();
      setRequestHeader = vi.fn();
      send = vi.fn();
      upload = { onprogress: null as ((e: unknown) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      status = 200;
      statusText = "OK";
      responseText = "";
      constructor() {
        lastXhr = this;
      }
    }

    beforeEach(() => {
      vi.stubGlobal("XMLHttpRequest", MockXHR);
    });

    it("sends file via XHR with FormData", async () => {
      setAuthToken("tok");

      const client = new ApiClient();
      const file = new File(["data"], "test.zip", { type: "application/zip" });

      const promise = client.importMapToolZip(file);

      lastXhr.status = 200;
      lastXhr.responseText = JSON.stringify({ id: "j1", worldName: "Altis", status: "pending" });
      lastXhr.onload!();

      const result = await promise;
      expect(result.id).toBe("j1");
      expect(lastXhr.open).toHaveBeenCalledWith("POST", "/api/v1/maptool/maps/import");
      expect(lastXhr.setRequestHeader).toHaveBeenCalledWith("Authorization", "Bearer tok");
    });

    it("rejects on HTTP error", async () => {
      setAuthToken("tok");

      const client = new ApiClient();
      const file = new File(["data"], "test.zip");

      const promise = client.importMapToolZip(file);

      lastXhr.status = 413;
      lastXhr.statusText = "Payload Too Large";
      lastXhr.onload!();

      await expect(promise).rejects.toThrow(ApiError);
    });

    it.each([
      [{ detail: "corrupt archive", error: "other" }, "corrupt archive"],
      [{ error: "missing assets" }, "missing assets"],
      [{}, "400 Bad Request"],
    ])("reports JSON upload failures for %j", async (body, message) => {
      const promise = new ApiClient().importMapToolZip(new File(["data"], "test.zip"));
      expect(lastXhr.setRequestHeader).not.toHaveBeenCalled();
      lastXhr.status = 400;
      lastXhr.statusText = "Bad Request";
      lastXhr.responseText = JSON.stringify(body);
      lastXhr.onload!();
      await expect(promise).rejects.toThrow(message);
    });

    it("rejects on network error", async () => {
      setAuthToken("tok");

      const client = new ApiClient();
      const file = new File(["data"], "test.zip");

      const promise = client.importMapToolZip(file);
      lastXhr.onerror!();

      await expect(promise).rejects.toThrow(ApiError);
    });

    it("calls onProgress callback", async () => {
      setAuthToken("tok");

      const onProgress = vi.fn();
      const client = new ApiClient();
      const file = new File(["data"], "test.zip");

      const promise = client.importMapToolZip(file, onProgress);

      lastXhr.upload.onprogress!({ lengthComputable: false, loaded: 500, total: 0 });
      expect(onProgress).not.toHaveBeenCalled();

      // Simulate progress
      lastXhr.upload.onprogress!({ lengthComputable: true, loaded: 500, total: 1000 });
      expect(onProgress).toHaveBeenCalledWith(500, 1000);

      // Complete
      lastXhr.status = 200;
      lastXhr.responseText = JSON.stringify({ id: "j1", worldName: "Altis", status: "pending" });
      lastXhr.onload!();
      await promise;
    });
  });

  // ─── getAuthConfig ───

  describe("getAuthConfig", () => {
    it("returns auth mode from server", async () => {
      mockFetchJson({ mode: "password" });

      const client = new ApiClient("/aar/");
      const result = await client.getAuthConfig();

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/config", {
        cache: "no-cache",
        headers: {},
      });
      expect(result).toEqual({ mode: "password" });
    });

    it("defaults to public mode on error", async () => {
      mockFetchError(500, "Internal Server Error");

      const client = new ApiClient("/aar/");
      const result = await client.getAuthConfig();

      expect(result).toEqual({ mode: "public" });
    });
  });

  // ─── passwordLogin ───

  describe("passwordLogin", () => {
    it("stores token on success", async () => {
      mockFetchJson({ token: "pw-jwt-token" });

      const client = new ApiClient("/aar/");
      const token = await client.passwordLogin("secret123");

      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "secret123" }),
      });
      expect(token).toBe("pw-jwt-token");
      expect(getAuthToken()).toBe("pw-jwt-token");
    });

    it("throws 'Invalid password' on 401", async () => {
      mockFetchError(401, "Unauthorized");

      const client = new ApiClient("/aar/");
      await expect(client.passwordLogin("wrong")).rejects.toThrow("Invalid password");
    });

    it("throws 'Login failed' on other errors", async () => {
      mockFetchError(500, "Internal Server Error");

      const client = new ApiClient("/aar/");
      await expect(client.passwordLogin("test")).rejects.toThrow("Login failed");
    });
  });

  // ─── Auth headers on viewer-gated endpoints ───

  describe("auth headers on viewer-gated endpoints", () => {
    it("includes auth header in fetchJson calls when token is set", async () => {
      setAuthToken("viewer-jwt");
      mockFetchJson([]);

      const client = new ApiClient("/aar/");
      await client.getRecordings();

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/operations",
        expect.objectContaining({
          headers: { Authorization: "Bearer viewer-jwt" },
        }),
      );
    });

    it("includes auth header in fetchBuffer calls when token is set", async () => {
      setAuthToken("viewer-jwt");
      mockFetchBuffer(new ArrayBuffer(0));

      const client = new ApiClient("/aar/");
      await client.getRecordingData("test");

      expect(fetch).toHaveBeenCalledWith(
        "/aar/data/test.json.gz",
        expect.objectContaining({
          headers: { Authorization: "Bearer viewer-jwt" },
        }),
      );
    });

    it("sends empty headers when no token is stored", async () => {
      mockFetchJson([]);

      const client = new ApiClient("/aar/");
      await client.getRecordings();

      expect(fetch).toHaveBeenCalledWith(
        "/aar/api/v1/operations",
        expect.objectContaining({
          headers: {},
        }),
      );
    });

    it("saves return path and redirects on 401 from fetchJson", async () => {
      mockFetchError(401, "Unauthorized");

      const hrefSetter = vi.fn();
      Object.defineProperty(window, "location", {
        value: {
          ...window.location,
          pathname: "/recording/42/test",
          search: "",
          get href() { return "http://localhost/recording/42/test"; },
          set href(v: string) { hrefSetter(v); },
        },
        writable: true,
        configurable: true,
      });

      const client = new ApiClient("/aar/");
      await expect(client.getRecordings()).rejects.toMatchObject({ status: 401 });

      expect(sessionStorage.getItem("ocap_return_to")).toBe("/recording/42/test");
      expect(hrefSetter).toHaveBeenCalledWith("/");
    });

    it("saves return path and redirects on 401 from fetchBuffer", async () => {
      mockFetchError(401, "Unauthorized");

      const hrefSetter = vi.fn();
      Object.defineProperty(window, "location", {
        value: {
          ...window.location,
          pathname: "/recording/7/mission",
          search: "?t=100",
          hash: "#mission-weapons-title",
          get href() { return "http://localhost/recording/7/mission?t=100#mission-weapons-title"; },
          set href(v: string) { hrefSetter(v); },
        },
        writable: true,
        configurable: true,
      });

      const client = new ApiClient("/aar/");
      await expect(client.getRecordingData("test")).rejects.toMatchObject({ status: 401 });

      expect(sessionStorage.getItem("ocap_return_to")).toBe("/recording/7/mission?t=100#mission-weapons-title");
      expect(hrefSetter).toHaveBeenCalledWith("/");
    });

    it("does NOT redirect on 401 when already at the root path", async () => {
      sessionStorage.removeItem("ocap_return_to");
      mockFetchError(401, "Unauthorized");

      const hrefSetter = vi.fn();
      Object.defineProperty(window, "location", {
        value: {
          ...window.location,
          pathname: "/",
          search: "",
          get href() { return "http://localhost/"; },
          set href(v: string) { hrefSetter(v); },
        },
        writable: true,
        configurable: true,
      });

      const client = new ApiClient();
      await expect(client.getRecordings()).rejects.toMatchObject({ status: 401 });

      expect(hrefSetter).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("ocap_return_to")).toBeNull();
    });

    function setLocation(pathname: string, search: string, hrefSetter: (v: string) => void): void {
      Object.defineProperty(window, "location", {
        value: {
          ...window.location,
          pathname,
          search,
          hash: "",
          get href() { return `http://localhost${pathname}${search}`; },
          set href(v: string) { hrefSetter(v); },
        },
        writable: true,
        configurable: true,
      });
    }

    function deferredUnauthorized(): () => void {
      let respond!: () => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise((resolve) => {
          respond = () => resolve({
            ok: false,
            status: 401,
            statusText: "Unauthorized",
            text: () => Promise.resolve(""),
            arrayBuffer: () => Promise.reject(new Error("should not read body")),
          });
        })),
      );
      return () => respond();
    }

    it.each([
      ["fetchJson", (client: ApiClient) => client.getRecordings()],
      ["fetchBuffer", (client: ApiClient) => client.getRecordingData("test")],
    ])("ignores a delayed 401 from before a password sign-in (%s)", async (_, load) => {
      sessionStorage.removeItem("ocap_return_to");
      const hrefSetter = vi.fn();
      setLocation("/ocap/", "", hrefSetter);
      const respond = deferredUnauthorized();

      // The sign-in page starts an unauthenticated request...
      const pending = load(new ApiClient("/ocap/"));
      // ...then password sign-in succeeds and restores the bookmark.
      setAuthToken("fresh-jwt");
      setLocation("/ocap/statistics", "?mission=7", hrefSetter);
      respond();

      await expect(pending).rejects.toMatchObject({ status: 401 });
      expect(hrefSetter).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("ocap_return_to")).toBeNull();
      expect(getAuthToken()).toBe("fresh-jwt");
    });

    it("redirects a delayed 401 when the session it was sent with expired", async () => {
      sessionStorage.removeItem("ocap_return_to");
      setAuthToken("expired-jwt");
      const hrefSetter = vi.fn();
      setLocation("/ocap/statistics", "?mission=7", hrefSetter);
      const respond = deferredUnauthorized();

      const pending = new ApiClient("/ocap/").getRecordings();
      respond();

      await expect(pending).rejects.toMatchObject({ status: 401 });
      expect(sessionStorage.getItem("ocap_return_to")).toBe("/ocap/statistics?mission=7");
      expect(hrefSetter).toHaveBeenCalledWith("/");
    });
  });

  // ─── Error body parsing (apiErrorFromResponse) ───

  describe("error body parsing", () => {
    function mockFetchErrorWithBody(status: number, statusText: string, bodyText: string): void {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status,
          statusText,
          text: () => Promise.resolve(bodyText),
          json: () => Promise.reject(new Error("use text")),
        }),
      );
    }

    it("surfaces JSON `detail` field on ApiError", async () => {
      mockFetchErrorWithBody(400, "Bad Request", JSON.stringify({ detail: "steamId is required" }));
      const client = new ApiClient();
      try {
        await client.addToAllowlist("76561198099999999");
        throw new Error("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        const apiErr = err as ApiError;
        expect(apiErr.status).toBe(400);
        expect(apiErr.detail).toBe("steamId is required");
        expect(apiErr.message).toContain("steamId is required");
      }
    });

    it("surfaces JSON `error` field on ApiError", async () => {
      mockFetchErrorWithBody(500, "Internal Server Error", JSON.stringify({ error: "database is locked" }));
      const client = new ApiClient();
      try {
        await client.removeFromAllowlist("76561198000000000");
        throw new Error("should have thrown");
      } catch (err) {
        expect((err as ApiError).detail).toBe("database is locked");
      }
    });

    it("surfaces JSON `message` field on ApiError", async () => {
      mockFetchErrorWithBody(403, "Forbidden", JSON.stringify({ message: "admin role required" }));
      const client = new ApiClient();
      try {
        await client.deleteRecording("42");
        throw new Error("should have thrown");
      } catch (err) {
        expect((err as ApiError).detail).toBe("admin role required");
      }
    });

    it("falls back to raw text when JSON has no recognised field", async () => {
      mockFetchErrorWithBody(400, "Bad Request", JSON.stringify({ otherField: "x" }));
      const client = new ApiClient();
      try {
        await client.addToAllowlist("76561198099999999");
        throw new Error("should have thrown");
      } catch (err) {
        expect((err as ApiError).detail).toBe('{"otherField":"x"}');
      }
    });

    it("uses raw text body when not JSON", async () => {
      mockFetchErrorWithBody(502, "Bad Gateway", "upstream timed out");
      const client = new ApiClient();
      try {
        await client.addToAllowlist("76561198099999999");
        throw new Error("should have thrown");
      } catch (err) {
        expect((err as ApiError).detail).toBe("upstream timed out");
        expect((err as ApiError).message).toContain("upstream timed out");
      }
    });

    it("omits detail when response has no body", async () => {
      mockFetchErrorWithBody(500, "Internal Server Error", "");
      const client = new ApiClient();
      try {
        await client.addToAllowlist("76561198099999999");
        throw new Error("should have thrown");
      } catch (err) {
        expect((err as ApiError).detail).toBeUndefined();
        expect((err as ApiError).message).toBe(
          "PUT /api/v1/auth/allowlist/76561198099999999 failed: 500 Internal Server Error",
        );
      }
    });

    it("survives a body-read failure without crashing", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          statusText: "Internal Server Error",
          text: () => Promise.reject(new Error("body read failed")),
          json: () => Promise.reject(new Error("body read failed")),
        }),
      );
      const client = new ApiClient();
      await expect(client.addToAllowlist("76561198099999999")).rejects.toMatchObject({
        status: 500,
        detail: undefined,
      });
    });
  });

  // ─── Admin / allowlist endpoints ───

  describe("admin auth config", () => {
    it("fetches admin config with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson({
        mode: "steamAllowlist",
        adminSteamIds: ["76561198000000001"],
        steamApiKeyConfigured: true,
        sessionTtl: "24h",
      });
      const client = new ApiClient("/aar/");
      const cfg = await client.getAdminAuthConfig();
      expect(cfg.mode).toBe("steamAllowlist");
      expect(cfg.adminSteamIds).toEqual(["76561198000000001"]);
      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/admin-config", {
        method: "GET",
        cache: "no-cache",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("propagates 401 as ApiError without redirect", async () => {
      setAuthToken("expired-jwt");
      mockFetchError(401, "Unauthorized");
      const client = new ApiClient();
      await expect(client.getAdminAuthConfig()).rejects.toMatchObject({ status: 401 });
    });
  });

  describe("API key and audit endpoints", () => {
    it("getApiKeys GETs the admin key list", async () => {
      setAuthToken("admin-jwt");
      const list = { keys: [], configKeys: { admin: 1, viewer: 0 }, tools: [] };
      mockFetchJson(list);
      const client = new ApiClient("/aar/");
      expect(await client.getApiKeys()).toEqual(list);
      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/admin/api-keys", {
        method: "GET",
        cache: "no-cache",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("createApiKey POSTs the key as JSON", async () => {
      setAuthToken("admin-jwt");
      const created = { key: { id: 1, name: "bot" }, secret: "ocap_synthetic" };
      mockFetchJson(created, 201);
      const client = new ApiClient();
      const body = { name: "bot", role: "viewer", tools: ["search_recordings"], expiresAt: "" };
      expect(await client.createApiKey(body)).toEqual(created);
      expect(fetch).toHaveBeenCalledWith("/api/v1/admin/api-keys", {
        method: "POST",
        headers: { Authorization: "Bearer admin-jwt", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    });

    it("revokeApiKey DELETEs the key by id", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null, 204);
      const client = new ApiClient();
      await client.revokeApiKey(7);
      expect(fetch).toHaveBeenCalledWith("/api/v1/admin/api-keys/7", {
        method: "DELETE",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("getAuditLog sends only the filters that are set", async () => {
      mockFetchJson({ entries: [], total: 0 });
      const client = new ApiClient();
      await client.getAuditLog();
      expect(fetch).toHaveBeenLastCalledWith("/api/v1/admin/audit", expect.objectContaining({ method: "GET" }));
      await client.getAuditLog({ subject: "key:bot", action: "edit", failed: true, limit: 50, beforeId: 100 });
      expect(fetch).toHaveBeenLastCalledWith(
        "/api/v1/admin/audit?subject=key%3Abot&action=edit&failed=true&limit=50&beforeId=100",
        expect.objectContaining({ method: "GET" }),
      );
    });
  });

  describe("allowlist endpoints", () => {
    it("getAllowlist unwraps the steamIds field", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson({ steamIds: ["76561198000000001", "76561198000000002"] });
      const client = new ApiClient();
      const ids = await client.getAllowlist();
      expect(ids).toEqual(["76561198000000001", "76561198000000002"]);
    });

    it("addToAllowlist PUTs the Steam ID with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null);
      const client = new ApiClient("/aar/");
      await client.addToAllowlist("76561198099999999");
      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/allowlist/76561198099999999", {
        method: "PUT",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("removeFromAllowlist DELETEs the Steam ID with auth header", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null);
      const client = new ApiClient("/aar/");
      await client.removeFromAllowlist("76561198099999999");
      expect(fetch).toHaveBeenCalledWith("/aar/api/v1/auth/allowlist/76561198099999999", {
        method: "DELETE",
        headers: { Authorization: "Bearer admin-jwt" },
      });
    });

    it("addToAllowlist URL-encodes the Steam ID", async () => {
      setAuthToken("admin-jwt");
      mockFetchJson(null);
      const client = new ApiClient();
      await client.addToAllowlist("weird/id with spaces");
      expect(fetch).toHaveBeenCalledWith(
        "/api/v1/auth/allowlist/weird%2Fid%20with%20spaces",
        expect.objectContaining({ method: "PUT" }),
      );
    });

    it("surfaces server detail when addToAllowlist returns 400", async () => {
      setAuthToken("admin-jwt");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 400,
          statusText: "Bad Request",
          text: () => Promise.resolve(JSON.stringify({ detail: "invalid steamId" })),
          json: () => Promise.reject(new Error("use text")),
        }),
      );
      const client = new ApiClient();
      await expect(client.addToAllowlist("not-a-steam-id")).rejects.toMatchObject({
        status: 400,
        detail: "invalid steamId",
      });
    });
  });
});

describe("additional API responses", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes leaderboard filters and paging under the configured prefix", async () => {
    mockFetchJson({ players: [], total: 0 });
    const client = new ApiClient("/aar/");
    expect(await client.getPlayerLeaderboard({
      query: "Player One", tags: ["Sci-fi", "World War II"], sort: "accuracy", dir: "desc", limit: 50, after: "next",
    })).toEqual({ players: [], total: 0 });
    expect(fetch).toHaveBeenCalledWith(
      "/aar/api/v1/players/leaderboard?q=Player+One&tag=Sci-fi&tag=World+War+II&sort=accuracy&dir=desc&limit=50&after=next",
      expect.anything(),
    );
    await client.getPlayerLeaderboard({});
    expect(fetch).toHaveBeenCalledWith("/aar/api/v1/players/leaderboard?", expect.anything());
  });

  it("loads player index totals and supplies defaults for missing counts", async () => {
    mockFetchJson({ players: 12, recordings: 4, participations: 39, kills: 18 });
    expect(await new ApiClient("/aar/").getPlayersSummary()).toEqual({ players: 12, recordings: 4, participations: 39, kills: 18, deaths: 0 });
    expect(fetch).toHaveBeenCalledWith("/aar/api/v1/players/summary", expect.anything());
  });

  it("requests archive statistics under the configured prefix", async () => {
    mockFetchJson({ recordings: 2, combatRecordings: 1, shotRecordings: 0 });
    expect(await new ApiClient("/aar/").getArchiveStatistics()).toMatchObject({
      recordings: 2,
      combatRecordings: 1,
      shotRecordings: 0,
    });
    expect(fetch).toHaveBeenCalledWith("/aar/api/v1/statistics", expect.anything());
  });

  it("normalizes mission statistics IDs for replay and player links", async () => {
    mockFetchJson({ operationId: 7, players: [{ operationId: 7, name: "Synthetic", combat: { shots: 0, hits: 1 } }], weapons: [], assets: [] });
    const report = await new ApiClient("/aar/").getMissionStatistics("7");
    expect(report.operationId).toBe("7");
    expect(report.players[0]).toMatchObject({ operationId: "7", combat: { shots: 0 } });
    expect(fetch).toHaveBeenCalledWith("/aar/api/v1/operations/7/statistics", expect.anything());
  });

  it("normalizes player recording IDs and optional authored mission IDs", async () => {
    mockFetchJson({
      name: "Nosey", aliases: [], missions: 1, kills: 1, vehicleKills: 0, teamKills: 0, deaths: 0,
      firstPlayed: "2024-01-01", lastPlayed: "2024-01-01", sides: {},
      recordings: [{ operationId: 7, missionName: "Op Thunder", worldName: "altis", date: "2024-01-01", tag: "", filename: "op_thunder", missionDuration: 600, name: "Nosey", side: "WEST", role: "Rifleman", group: "Alpha", kills: 1, vehicleKills: 0, teamKills: 0, deaths: 0, medical: { samples: 8, incapacitations: 1 } }],
      authoredRecordings: [{ operationId: 8, missionName: "Op Zeus", worldName: "stratis", date: "2024-01-01", tag: "", filename: "op_zeus", missionDuration: 900, playerCount: 12 }],
    });
    const profile = await new ApiClient().getPlayerProfile({ name: "Nosey" });
    expect(profile.recordings[0].operationId).toBe("7");
    expect(profile.recordings[0].medical).toEqual({ samples: 8, incapacitations: 1 });
    expect(profile.authoredRecordings?.[0].operationId).toBe("8");
  });

  it("loads recording snapshot sidecars as binary data", async () => {
    const data = new Uint8Array([1, 2, 3]).buffer;
    const fetchMock = vi.fn().mockResolvedValue(new Response(data));
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("/aar/");
    expect(await client.getPlayerSnapshots("rec one", 17)).toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith("/aar/data/rec%20one/snapshots/17.pb", expect.anything());
  });

  it("fetches map tool dependency health", async () => {
    const health = [{ name: "gdal", status: "ok" }];
    mockFetchJson(health);
    expect(await new ApiClient().getMapToolHealth()).toEqual(health);
  });

  it("passes through password-login transport failures", async () => {
    const failure = new TypeError("offline");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));
    await expect(new ApiClient().passwordLogin("example")).rejects.toBe(failure);
  });
});
