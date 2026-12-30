import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@solidjs/testing-library";
import { OrbatTab } from "../OrbatTab";
import { createTestEngine, TestProviders, unitDef, vehicleDef } from "../../__tests__/testHelpers";
import type { ChunkData } from "../../../../data/types";
import type { ChunkManager } from "../../../../data/chunkManager";

afterEach(() => {
  cleanup();
});

describe("OrbatTab", () => {
  it("renders a faction tab for a side with units", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording({
      version: 1,
      worldName: "test_world",
      missionName: "test_mission",
      endFrame: 50,
      chunkSize: 300,
      chunkCount: 1,
      captureDelayMs: 1000,
      entities: [
        unitDef({ id: 1, side: "WEST", name: "Alpha 1-1", groupName: "Alpha", role: "leader" }),
        unitDef({ id: 2, side: "WEST", name: "Alpha 1-2", groupName: "Alpha", role: "Rifleman" }),
      ],
      events: [],
      markers: [],
      times: [],
    });

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    // The faction tab has a label (also shown in the section header).
    expect(screen.getAllByText("BLUFOR").length).toBeGreaterThan(0);
    // The ORBAT group and its members render.
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Alpha 1-1")).toBeTruthy();
    expect(screen.getByText("Alpha 1-2")).toBeTruthy();
  });

  it("shows the leader badge for a group leader", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording({
      version: 1,
      worldName: "test_world",
      missionName: "test_mission",
      endFrame: 50,
      chunkSize: 300,
      chunkCount: 1,
      captureDelayMs: 1000,
      entities: [
        unitDef({ id: 1, side: "WEST", name: "Alpha 1-1", groupName: "Alpha", role: "leader" }),
      ],
      events: [],
      markers: [],
      times: [],
    });

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    expect(screen.getByText("LEAD")).toBeTruthy();
  });

  it("shows an empty placeholder when the active side has no players", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording({
      version: 1,
      worldName: "test_world",
      missionName: "test_mission",
      endFrame: 50,
      chunkSize: 300,
      chunkCount: 1,
      captureDelayMs: 1000,
      entities: [
        unitDef({ id: 1, side: "EAST", name: "AI", groupName: "EastGrp", role: "", isPlayer: false }),
      ],
      events: [],
      markers: [],
      times: [],
    });

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    expect(screen.getByText("OPFOR")).toBeTruthy();
    // Empty ORBAT for a faction without players.
    expect(screen.getByText("No player units on this side")).toBeTruthy();
  });

  it("search filters the member list", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording({
      version: 1,
      worldName: "test_world",
      missionName: "test_mission",
      endFrame: 50,
      chunkSize: 300,
      chunkCount: 1,
      captureDelayMs: 1000,
      entities: [
        unitDef({ id: 1, side: "WEST", name: "Alpha 1-1", groupName: "Alpha", role: "leader" }),
        unitDef({ id: 2, side: "WEST", name: "Bravo 2-1", groupName: "Bravo", role: "Rifleman" }),
      ],
      events: [],
      markers: [],
      times: [],
    });

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search ORBAT...") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "Alpha" } });
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("Bravo 2-1")).toBeNull();
  });
});

function orbatManifest(entities: ReturnType<typeof unitDef>[], endFrame = 50) {
  return {
    version: 1 as const,
    worldName: "test_world",
    missionName: "test_mission",
    endFrame,
    chunkSize: 300,
    chunkCount: 1,
    captureDelayMs: 1000,
    entities,
    events: [],
    markers: [],
    times: [],
  };
}

describe("OrbatTab search and vehicles", () => {
  it("narrows groups to a member-name hit and keeps only that member", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({ id: 1, side: "WEST", name: "Alpha 1-1", groupName: "Alpha", role: "leader" }),
      unitDef({ id: 2, side: "WEST", name: "Alpha 1-2", groupName: "Alpha", role: "Rifleman" }),
      unitDef({ id: 3, side: "WEST", name: "Charlie 3-1", groupName: "Charlie", role: "Medic" }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search ORBAT...") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "alpha 1-2" } });

    // The member hit keeps its group with only that member, alive recounted.
    expect(screen.getByText("Alpha 1-2")).toBeTruthy();
    expect(screen.queryByText("Alpha 1-1")).toBeNull();
    expect(screen.queryByText("Charlie 3-1")).toBeNull();
    // The group header still reads Alpha, with the recounted strength 1/2.
    expect(screen.getByText("Alpha")).toBeTruthy();
  });

  it("matches a member by role and reports no matches for junk", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({ id: 1, side: "WEST", name: "Alpha 1-1", groupName: "Alpha", role: "leader" }),
      unitDef({ id: 2, side: "WEST", name: "Alpha 1-2", groupName: "Alpha", role: "Medic" }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search ORBAT...") as HTMLInputElement;

    // A role hit keeps only the member carrying it.
    fireEvent.input(input, { target: { value: "medic" } });
    expect(screen.getByText("Alpha 1-2")).toBeTruthy();
    expect(screen.queryByText("Alpha 1-1")).toBeNull();

    fireEvent.input(input, { target: { value: "zzz" } });
    expect(screen.getByText("No groups match this search")).toBeTruthy();
  });

  it("opens on the faction with players, then honours an explicit pick", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({ id: 1, side: "EAST", name: "Opfor Lead", groupName: "Bears", role: "leader" }),
      unitDef({ id: 2, side: "WEST", name: "West AI", role: "", isPlayer: false }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    // The faction with players is preselected, not the first side alphabetically.
    expect(screen.getByText("Opfor Lead")).toBeTruthy();
    expect(screen.queryByText("West AI")).toBeNull();

    // Picking the player-less faction is a deliberate choice and sticks.
    fireEvent.click(screen.getByText("BLUFOR"));
    expect(screen.getByText("No player units on this side")).toBeTruthy();

    // ...and returning to OPFOR works.
    fireEvent.click(screen.getByText("OPFOR"));
    expect(screen.getByText("Opfor Lead")).toBeTruthy();
  });

  it("follows a member when their row is clicked", async () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({ id: 1, side: "WEST", name: "Alpha 1-1", groupName: "Alpha", role: "leader" }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    const follow = vi.spyOn(engine, "followEntity");
    fireEvent.click(screen.getByText("Alpha 1-1"));
    expect(follow).toHaveBeenCalledWith(1);
    follow.mockRestore();
  });

  it("lists vehicles players crewed, searchable by name and by crew", async () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({ id: 1, side: "WEST", name: "Driver Dave", groupName: "Alpha", role: "driver" }),
      unitDef({ id: 2, side: "WEST", name: "Gunner Gus", groupName: "Alpha", role: "gunner" }),
      vehicleDef({
        id: 50,
        name: "Hunter",
        side: "WEST",
        startFrame: 0,
        endFrame: 50,
        positions: [
          { position: [300, 400], direction: 90, alive: 1 as const, crewIds: [1, 2] },
        ],
      }),
      vehicleDef({
        id: 51,
        name: "Badger",
        side: "WEST",
        startFrame: 0,
        endFrame: 50,
        positions: [
          { position: [320, 420], direction: 0, alive: 1 as const, crewIds: [1] },
        ],
      }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    // Occupancy resolves asynchronously.
    await vi.waitFor(() => expect(screen.getByText("Hunter")).toBeTruthy());

    const input = screen.getByPlaceholderText("Search ORBAT...") as HTMLInputElement;

    // By vehicle name.
    fireEvent.input(input, { target: { value: "badger" } });
    expect(screen.getByText("Badger")).toBeTruthy();
    expect(screen.queryByText("Hunter")).toBeNull();

    // By a crew member's name.
    fireEvent.input(input, { target: { value: "gus" } });
    expect(screen.getByText("Hunter")).toBeTruthy();
    expect(screen.queryByText("Badger")).toBeNull();
  });

  it("shows the empty note when no player vehicle exists", async () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({ id: 1, side: "WEST", name: "Lone Wolf", groupName: "Alpha", role: "" }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    await vi.waitFor(() =>
      expect(screen.getByText("No vehicle was crewed by players on this side")).toBeTruthy(),
    );
  });

  it("covers regrouped/mounted/ungrouped badges, unknown crew #id, vehicle clicks, strip cells, and occupancy catch", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({
        id: 1,
        side: "WEST",
        name: "Driver",
        groupName: "Alpha",
        role: "driver",
        positions: [
          { position: [0, 0], direction: 0, alive: 1, groupName: "Bravo", isInVehicle: true },
          { position: [0, 0], direction: 0, alive: 1, groupName: "Bravo", isInVehicle: true },
        ],
      }),
      unitDef({
        id: 2,
        side: "WEST",
        name: "UngroupedGuy",
        groupName: "",
        role: "",
        positions: [{ position: [0, 0], direction: 0, alive: 1 }, { position: [0, 0], direction: 0, alive: 1 }],
      }),
      vehicleDef({
        id: 50,
        name: "Hunter",
        side: "WEST",
        startFrame: 0,
        endFrame: 2,
        positions: [
          { position: [10, 10], direction: 0, alive: 1, crewIds: [1, 999] },
          { position: [10, 10], direction: 0, alive: 1, crewIds: [] },
        ],
      }),
    ]));

    const visitSpy = vi.spyOn(engine, "visitAllFrames").mockRejectedValueOnce(new Error("occ fail"));
    const { unmount } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));
    await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
    unmount();

    // Unmount before occupancy promise settles -> covers active === false guards in then/finally
    let resolveDeferred!: () => void;
    visitSpy.mockImplementationOnce(() => new Promise<void>((res) => { resolveDeferred = res; }));
    const { unmount: unmountEarly } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));
    unmountEarly();
    resolveDeferred();
    await Promise.resolve();
    await Promise.resolve();
    visitSpy.mockRestore();
    errSpy.mockRestore();

    const { container, unmount: unmountMain } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));
    await vi.waitFor(() => expect(screen.getByText("Hunter")).toBeTruthy());

    // Regrouped, Mounted, Ungrouped badges & unknown crew #999 rendered
    expect(screen.getByTitle("Reassigned to another group during the mission")).toBeTruthy();
    expect(screen.getByText(/Mounted/i)).toBeTruthy();
    expect(screen.getByText("Ungrouped")).toBeTruthy();
    expect(container.textContent).toContain("#999");

    // Search with crew id 999 not in entityManager -> hits getEntity(999)?.name ?? ""
    const input = screen.getByPlaceholderText("Search ORBAT...") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "nomatch-999" } });
    fireEvent.input(input, { target: { value: "" } });

    // Click vehicle header -> followEntity(50)
    const followSpy = vi.spyOn(engine, "followEntity");
    fireEvent.click(screen.getByText("Hunter").closest("button")!);
    expect(followSpy).toHaveBeenCalledWith(50);

    // Click strip cell -> seekTo(1), where Hunter is Empty & state at frame 2 missing
    const seekSpy = vi.spyOn(engine, "seekTo");
    const cells = container.querySelectorAll("[class*='stripCell']");
    fireEvent.click(cells[1]);
    expect(seekSpy).toHaveBeenCalled();
    engine.seekTo(2);
    unmountMain();

    // Frame with no active groups for a side that has a late-spawning player -> "orbat_no_groups"
    const { engine: eng2, renderer: ren2 } = createTestEngine();
    eng2.loadRecording(orbatManifest([
      unitDef({ id: 10, side: "WEST", name: "Late", groupName: "Alpha", startFrame: 10, endFrame: 20, positions: Array.from({ length: 21 }, () => ({ position: [0, 0], direction: 0, alive: 1 as const })) }),
    ], 20));
    eng2.seekTo(0);
    render(() => (
      <TestProviders engine={eng2} renderer={ren2}>
        <OrbatTab />
      </TestProviders>
    ));
    expect(screen.getByText("No units on this side at this moment")).toBeTruthy();
  });

  it("renders crew position icons and localized seat labels in ORBAT groups and vehicles", async () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(orbatManifest([
      unitDef({
        id: 1,
        side: "WEST",
        name: "Alice",
        groupName: "Alpha",
        role: "Rifleman",
        positions: [{ position: [0, 0], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "cargo" }],
      }),
      unitDef({
        id: 2,
        side: "WEST",
        name: "Bob",
        groupName: "Alpha",
        role: "Tank Loader",
        positions: [{ position: [0, 0], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "Turret" }],
      }),
      unitDef({
        id: 3,
        side: "WEST",
        name: "Carol",
        groupName: "Alpha",
        role: "Crewman",
        positions: [{ position: [0, 0], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "driver" }],
      }),
      vehicleDef({
        id: 50,
        name: "Bradley",
        side: "WEST",
        startFrame: 0,
        endFrame: 10,
        positions: [{ position: [10, 10], direction: 0, alive: 1, crewIds: [1, 2, 3, 999] }],
      }),
    ], 10));

    const { container } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    await vi.waitFor(() => expect(screen.getByText("Bradley")).toBeTruthy());

    // Group rows replace generic "Mounted" with the resolved seat label and icon
    expect(screen.getAllByText("Driver").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Loader").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Passenger").length).toBeGreaterThanOrEqual(2);
    // Vehicle crew list preserves unknown #999 alongside roled members and renders SVG icons
    expect(container.textContent).toContain("#999");
    expect(container.querySelectorAll("svg").length).toBeGreaterThanOrEqual(6);
  });

  it("resolves Turret seats identically across ORBAT groups and vehicles in chunked v2 playback", async () => {
    const { engine, renderer } = createTestEngine();
    const chunk: ChunkData = {
      entities: new Map([
        // Manifest role has "Tank Loader", chunk state role is generic "Man"
        [1, [{ position: [0, 0], direction: 0, alive: 1, isInVehicle: true, role: "Man", vehicleRole: "Turret" }]],
        // Manifest role is generic "Crewman", chunk state role has "Tank Loader"
        [2, [{ position: [0, 0], direction: 0, alive: 1, isInVehicle: true, role: "Tank Loader", vehicleRole: "Turret" }]],
        // Both generic -> gunner
        [3, [{ position: [0, 0], direction: 0, alive: 1, isInVehicle: true, role: "Man", vehicleRole: "Turret" }]],
        [50, [{ position: [10, 10], direction: 0, alive: 1, crewIds: [1, 2, 3] }]],
      ]),
    };
    const chunkManager = {
      loadManifest: vi.fn(),
      loadChunk: vi.fn().mockResolvedValue(chunk),
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      getChunkForFrame: vi.fn().mockReturnValue(chunk),
      cachedChunks: () => [[0, chunk]],
      clear: vi.fn(),
      getManifest: vi.fn().mockReturnValue(null),
      setCallbacks: vi.fn(),
      loadPlayerSnapshots: vi.fn().mockResolvedValue([]),
    } as unknown as ChunkManager;

    engine.loadRecording(
      {
        version: 2,
        worldName: "test_world",
        missionName: "test_mission",
        endFrame: 10,
        chunkSize: 300,
        chunkCount: 1,
        captureDelayMs: 1000,
        entities: [
          unitDef({ id: 1, side: "WEST", name: "ManifestLoader", groupName: "Armor", role: "Tank Loader", positions: undefined }),
          unitDef({ id: 2, side: "WEST", name: "ChunkLoader", groupName: "Armor", role: "Crewman", positions: undefined }),
          unitDef({ id: 3, side: "WEST", name: "TurretGunner", groupName: "Armor", role: "Rifleman", positions: undefined }),
          vehicleDef({ id: 50, name: "Abrams", side: "WEST", startFrame: 0, endFrame: 10, positions: undefined }),
        ],
        events: [],
        markers: [],
        times: [],
      },
      chunkManager,
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <OrbatTab />
      </TestProviders>
    ));

    await vi.waitFor(() => expect(screen.getByText("Abrams")).toBeTruthy());

    // Both ManifestLoader and ChunkLoader must display "Loader" in BOTH the group row AND vehicle crew list (4 total)
    expect(screen.getAllByText("Loader")).toHaveLength(4);
    // TurretGunner displays "Gunner" in BOTH the group row AND vehicle crew list (2 total)
    expect(screen.getAllByText("Gunner")).toHaveLength(2);
  });
});
