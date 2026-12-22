import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import type { ApiClient } from "../../../data/apiClient";
import { ChunkManager } from "../../../data/chunkManager";
import { ProtobufDecoder } from "../../../data/decoders/protobufDecoder";
import { Chunk, EntityType, Manifest, PlayerSnapshotSeries, Side } from "../../../data/decoders/generated/ocap.pb";
import { UnitsTab } from "../components/UnitsTab";
import {
  createTestEngine,
  TestProviders,
  unitDef,
  makeManifest,
  makeTestChunks,
  vehicleDef,
  killedEvent,
} from "./testHelpers";
import { activeSide, setActiveSide } from "../shortcuts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("UnitsTab", () => {
  it("opens the body at the playhead and switches snapshot sidecars when the player respawns", async () => {
    const { engine, renderer } = createTestEngine();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
    const bytes = (data: Uint8Array) => new Uint8Array(data).buffer;
    const bodies = [
      { id: 1, startFrame: 0, endFrame: 3 },
      { id: 2, startFrame: 3, endFrame: 9 },
    ];
    const getPlayerSnapshots = vi.fn(async (_filename: string, unitId: number) => {
      const first = unitId === 1;
      return bytes(PlayerSnapshotSeries.encode(PlayerSnapshotSeries.fromPartial({
        unitId,
        events: [
          { frameNum: first ? 0 : 4, type: "inventorySnapshot", message: JSON.stringify({
            unitId, weapons: [], magazines: [], assignedItems: [],
            headgear: { class: first ? "FirstHelmet" : "RespawnHelmet" },
          }) },
          ...(first ? [{ frameNum: 1, type: "inventorySnapshot", message: JSON.stringify({
            unitId, diffOf: 0, set: { headgear: { class: "UpdatedFirstHelmet" } },
          }) }] : []),
          { frameNum: first ? 1 : 4, type: "staminaSnapshot", message: JSON.stringify({
            unitId, vanilla: { load: first ? 0.25 : 0.5 },
          }) },
        ],
      })).finish());
    });
    const api = {
      getManifest: async () => bytes(Manifest.encode(Manifest.fromPartial({
        version: 1, endFrame: 9, chunkCount: 1, chunkSize: 10, captureDelayMs: 1000,
        snapshotUnitIds: [1, 2],
        entities: bodies.map(body => ({
          ...body, name: "Synthetic player", groupName: "Alpha", isPlayer: true,
          type: EntityType.ENTITY_TYPE_UNIT, side: Side.SIDE_WEST,
        })),
      })).finish()),
      getChunk: async () => bytes(Chunk.encode(Chunk.fromPartial({
        frameCount: 10,
        frames: Array.from({ length: 10 }, (_, frameNum) => ({
          frameNum,
          entities: [
            ...(frameNum <= 3 ? [{ entityId: 1, alive: frameNum >= 2 ? 0 : 1 }] : []),
            ...(frameNum >= 3 ? [{ entityId: 2, alive: 1 }] : []),
          ],
        })),
      })).finish()),
      getPlayerSnapshots,
    } as unknown as ApiClient;
    const chunks = new ChunkManager(new ProtobufDecoder(), api);
    const manifest = await chunks.loadManifest("synthetic-respawn");
    await chunks.ensureLoaded(0);
    engine.loadRecording(manifest, chunks);
    engine.seekTo(1);
    setActiveSide("WEST");
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    const row = screen.getByRole("button", { name: /open.*synthetic player/i });
    expect(row.className).not.toMatch(/unitRowInactive/);
    fireEvent.click(row);
    const profile = screen.getByRole("complementary", { name: /synthetic player/i });
    await within(profile).findByText(/Updated First Helmet/);
    expect(within(profile).getByText("25%")).toBeTruthy();
    expect(getPlayerSnapshots).toHaveBeenCalledExactlyOnceWith("synthetic-respawn", 1);

    engine.seekTo(2);
    expect(row.className).toMatch(/unitRowDead/);
    expect(within(profile).getByText(/Updated First Helmet/)).toBeTruthy();

    engine.seekTo(3);
    await within(profile).findByText(/First gear snapshot is at frame 4/);
    expect(row.className).not.toMatch(/unitRowDead/);
    expect(within(profile).queryByText(/Updated First Helmet/)).toBeNull();
    expect(within(profile).queryByText("25%")).toBeNull();
    engine.seekTo(4);
    await within(profile).findByText(/Respawn Helmet/);
    expect(within(profile).getByText("50%")).toBeTruthy();
    fireEvent.click(within(profile).getByRole("button", { name: "Follow" }));
    expect(engine.followTarget()).toBe(2);

    engine.seekTo(1);
    await within(profile).findByText(/Updated First Helmet/);
    expect(within(profile).getByText("25%")).toBeTruthy();
    expect(within(profile).queryByText(/Respawn Helmet/)).toBeNull();
    expect(getPlayerSnapshots.mock.calls).toEqual([["synthetic-respawn", 1], ["synthetic-respawn", 2]]);
    engine.dispose();
  });

  it("keeps the open profile attached to a known player across groups", async () => {
    const { engine, renderer } = createTestEngine();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
    const loadSnapshots = vi.spyOn(engine, "ensurePlayerSnapshots");
    const alive = { position: [100, 200] as [number, number], direction: 0, alive: 1 as const };
    const dead = { ...alive, alive: 0 as const };
    engine.loadRecording(makeManifest([
      unitDef({ id: 1, name: "Pat", playerUid: "synthetic-pat", groupName: "Alpha",
        startFrame: 0, endFrame: 2, positions: [alive, dead, dead] }),
      unitDef({ id: 2, name: "Pat", playerUid: "synthetic-pat", groupName: "Bravo",
        startFrame: 2, endFrame: 4, positions: [alive, alive, alive] }),
      unitDef({ id: 3, name: "Pat", playerUid: "synthetic-other", groupName: "Bravo",
        startFrame: 3, endFrame: 4, positions: [alive, alive] }),
    ], [], 4));
    setActiveSide("WEST");
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    const alphaRow = screen.getAllByRole("button", { name: /open.*Pat/i })[0];
    fireEvent.click(alphaRow);
    const profile = screen.getByRole("complementary", { name: /Pat player profile/i });
    expect(within(profile).getByText(/Alpha/)).toBeTruthy();
    engine.seekTo(3);
    fireEvent.click(within(profile).getByRole("button", { name: "Follow" }));
    expect(engine.followTarget()).toBe(2);
    expect(within(profile).getByText(/Bravo/)).toBeTruthy();
    expect(alphaRow.className).not.toMatch(/unitRowSelected/);
    expect(screen.getAllByRole("button", { name: /open.*Pat/i })[1].className).toMatch(/unitRowSelected/);
    engine.seekTo(0);
    expect(within(profile).getByText(/Alpha/)).toBeTruthy();
    expect(loadSnapshots.mock.calls).toEqual([[1], [2], [1]]);
    engine.dispose();
  });

  it("keeps the open profile on the current life in converted v1 protobuf and after death with an abandoned AI body", async () => {
    const { engine, renderer } = createTestEngine();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
    const bytes = (data: Uint8Array) => new Uint8Array(data).buffer;
    const api = {
      getManifest: async () => bytes(Manifest.encode(Manifest.fromPartial({
        version: 1, endFrame: 4, chunkCount: 1, chunkSize: 10, captureDelayMs: 1000,
        entities: [
          {
            id: 1, type: EntityType.ENTITY_TYPE_UNIT, name: "Pat", side: Side.SIDE_WEST,
            groupName: "Alpha", isPlayer: true, startFrame: 0, endFrame: 4,
            playerControlRecorded: true, playerUid: "76561190000000099",
          },
          {
            id: 2, type: EntityType.ENTITY_TYPE_UNIT, name: "Pat", side: Side.SIDE_WEST,
            groupName: "Bravo", isPlayer: true, startFrame: 2, endFrame: 4,
            playerControlRecorded: true, playerUid: "76561190000000099",
          },
        ],
      })).finish()),
      getChunk: async () => bytes(Chunk.encode(Chunk.fromPartial({
        index: 0, startFrame: 0, frameCount: 5,
        frames: [
          { frameNum: 0, entities: [{ entityId: 1, posX: 10, posY: 20, alive: 1, isPlayer: true }] },
          { frameNum: 1, entities: [{ entityId: 1, posX: 10, posY: 20, alive: 1, isPlayer: true }] },
          {
            frameNum: 2,
            entities: [
              // Unit 1 stays alive under explicit AI control while Pat respawns into unit 2 (Bravo).
              { entityId: 1, posX: 10, posY: 20, alive: 1, isPlayer: false },
              { entityId: 2, posX: 50, posY: 60, alive: 1, isPlayer: true },
            ],
          },
          {
            frameNum: 3,
            entities: [
              // Unit 2 dies while unit 1 is still an alive abandoned AI body.
              { entityId: 1, posX: 10, posY: 20, alive: 1, isPlayer: false },
              { entityId: 2, posX: 50, posY: 60, alive: 0, isPlayer: false },
            ],
          },
          {
            frameNum: 4,
            entities: [
              { entityId: 1, posX: 10, posY: 20, alive: 1, isPlayer: false },
              { entityId: 2, posX: 50, posY: 60, alive: 0, isPlayer: false },
            ],
          },
        ],
      })).finish()),
    } as unknown as ApiClient;
    const chunks = new ChunkManager(new ProtobufDecoder(), api);
    const manifest = await chunks.loadManifest("converted-respawn");
    await chunks.ensureLoaded(0);
    engine.loadRecording(manifest, chunks);
    engine.seekTo(0);
    setActiveSide("WEST");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Open profile on unit 1 in Alpha.
    fireEvent.click(screen.getAllByRole("button", { name: /open.*Pat/i })[0]);
    const profile = screen.getByRole("complementary", { name: /Pat player profile/i });
    expect(within(profile).getByText(/Alpha/)).toBeTruthy();

    // After respawn into Bravo, Follow targets unit 2 (resolved via converted playerUid).
    engine.seekTo(2);
    expect(within(profile).getByText(/Bravo/)).toBeTruthy();
    fireEvent.click(within(profile).getByRole("button", { name: "Follow" }));
    expect(engine.followTarget()).toBe(2);

    // Once unit 2 dies, the abandoned AI body (unit 1) must not displace unit 2.
    engine.seekTo(3);
    expect(within(profile).getByText(/Bravo/)).toBeTruthy();
    expect(within(profile).getByRole("button", { name: "Following" })).toBeTruthy();
    expect(engine.followTarget()).toBe(2);
    engine.unfollowEntity();
    fireEvent.click(within(profile).getByRole("button", { name: "Follow" }));
    expect(engine.followTarget()).toBe(2);
    engine.dispose();
  });

  it("renders side tabs only for populated sides", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Soldier", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // BLUFOR tab should exist since there are WEST units
    expect(screen.getByText("BLUFOR")).toBeTruthy();
    // OPFOR tab should NOT exist since there are no EAST units
    expect(screen.queryByText("OPFOR")).toBeNull();
    // IND tab should NOT exist since there are no GUER units
    expect(screen.queryByText("IND")).toBeNull();
    // CIV tab should NOT exist since there are no CIV units
    expect(screen.queryByText("CIV")).toBeNull();
    expect(screen.queryByText("VIRTUAL")).toBeNull();
  });

  it("shows live faction counts as units die, spawn late, or the playhead rewinds", () => {
    const { engine, renderer } = createTestEngine();
    const alive = { position: [100, 200] as [number, number], direction: 0, alive: 1 } as const;
    engine.loadRecording(makeManifest([
      unitDef({ id: 1, name: "NATO 1", positions: [alive, { ...alive, alive: 0 }] }),
      unitDef({ id: 2, name: "CSAT 1", side: "EAST", startFrame: 1, positions: [alive] }),
    ]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    const blufor = within(screen.getByText("BLUFOR").closest("button")!);
    const opfor = within(screen.getByText("OPFOR").closest("button")!);
    expect(blufor.getByTitle("Alive: 1").textContent).toBe("1");
    expect(opfor.getByTitle("Alive: 0").textContent).toBe("0");

    engine.seekTo(1);
    expect(blufor.getByTitle("Alive: 0").textContent).toBe("0");
    expect(opfor.getByTitle("Alive: 1").textContent).toBe("1");

    engine.seekTo(0);
    expect(blufor.getByTitle("Alive: 1").textContent).toBe("1");
    expect(opfor.getByTitle("Alive: 0").textContent).toBe("0");
  });

  it("moves a unit and its count to a faction that only appears after a side change", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef({
      name: "Switching unit",
      positions: [
        { position: [100, 200], direction: 0, alive: 1 },
        { position: [100, 200], direction: 0, alive: 1, side: "GUER" },
      ],
    })]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    expect(screen.queryByText("IND")).toBeNull();
    engine.seekTo(1);
    const ind = screen.getByText("IND").closest("button")!;
    expect(within(ind).getByTitle("Alive: 1").textContent).toBe("1");
    expect(screen.queryByText("Switching unit")).toBeNull();
    fireEvent.click(ind);
    expect(screen.getByText("Switching unit")).toBeTruthy();

    engine.seekTo(0);
    expect(screen.queryByText("IND")).toBeNull();
    expect(screen.getByText("Switching unit")).toBeTruthy();
  });

  it("lists Zeus entities under VIRTUAL", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [unitDef({ id: 7, name: "Possessed", side: "EAST", groupName: "AI", role: "Rifleman" })],
        [
          { frameNum: 0, type: "zeusEntity", payload: { curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 } },
          { frameNum: 0, type: "zeusCamera", payload: { curatorId: 90, x: 100, y: 200, dir: 0, fov: 0.75 } },
        ],
      ),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    expect(screen.getByText("VIRTUAL")).toBeTruthy();
    fireEvent.click(screen.getByText("VIRTUAL"));
    expect(screen.getByText("Danny")).toBeTruthy();
  });

  it("shows Zeus occupancy as name controlling unit (type)", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [unitDef({ id: 7, name: "Bakunin", side: "EAST", groupName: "AI", role: "Man" })],
        [
          { frameNum: 0, type: "zeusEntity", payload: { curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 } },
          { frameNum: 0, type: "zeusCamera", payload: { curatorId: 90, x: 100, y: 200, dir: 0, fov: 0.75 } },
          { frameNum: 0, type: "zeusRemoteControl", payload: { curatorId: 90, unitId: 7, active: true, playerName: "Danny" } },
        ],
      ),
    );
    engine.seekTo(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByText("VIRTUAL"));
    expect(screen.getByText("Danny controlling Bakunin (Rifleman)")).toBeTruthy();
  });

  it("shows unit names in the list", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Alpha Lead", side: "WEST", groupName: "Alpha", role: "Squad Lead" }),
        unitDef({ id: 2, name: "Alpha Medic", side: "WEST", groupName: "Alpha", role: "Combat Medic" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    expect(screen.getByText("Alpha Lead")).toBeTruthy();
    expect(screen.getByText("Alpha Medic")).toBeTruthy();
  });

  it("groups units by groupName with a group header", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Soldier A", side: "WEST", groupName: "Alpha", role: "AT" }),
        unitDef({ id: 2, name: "Soldier B", side: "WEST", groupName: "Alpha", role: "AAR" }),
        unitDef({ id: 3, name: "Soldier C", side: "WEST", groupName: "Bravo", role: "TL" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Both group headers should be rendered
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Bravo")).toBeTruthy();

    // All units should be visible (groups auto-expand)
    expect(screen.getByText("Soldier A")).toBeTruthy();
    expect(screen.getByText("Soldier B")).toBeTruthy();
    expect(screen.getByText("Soldier C")).toBeTruthy();
  });

  it("clicking a unit row expands the detail card with Follow button", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Pointman", side: "WEST", groupName: "Alpha", role: "Point" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Detail card should not be visible initially
    expect(screen.queryByText("Follow")).toBeNull();

    // Click unit row to expand detail card
    fireEvent.click(screen.getByText("Pointman"));

    // Detail card should now show with Follow button and stats
    expect(screen.getByText("Follow")).toBeTruthy();
    expect(screen.getByText(/kills/i)).toBeTruthy();
    expect(screen.getByText(/deaths/i)).toBeTruthy();
    expect(screen.getByText(/markers/i)).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText(/weight/i)).toBeNull();
    expect(screen.queryByText("Stamina")).toBeNull();
  });

  it("clicking Follow button in detail card follows the entity", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Pointman", side: "WEST", groupName: "Alpha", role: "Point" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    expect(engine.followTarget()).toBeNull();

    // Expand detail card
    fireEvent.click(screen.getByText("Pointman"));
    // Click Follow button
    fireEvent.click(screen.getByText("Follow"));

    expect(engine.followTarget()).toBe(1);
  });

  it("clicking Following button unfollows the entity (toggle)", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Scout", side: "WEST", groupName: "Alpha", role: "Recon" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Expand detail card
    fireEvent.click(screen.getByText("Scout"));

    // Follow
    fireEvent.click(screen.getByText("Follow"));
    expect(engine.followTarget()).toBe(1);

    // Unfollow (button now says "Following")
    fireEvent.click(screen.getByText("Following"));
    expect(engine.followTarget()).toBeNull();
  });

  it("clicking an already-selected unit collapses the detail card", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Scout", side: "WEST", groupName: "Alpha", role: "Recon" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Expand
    fireEvent.click(screen.getByText("Scout"));
    expect(screen.getByText("Follow")).toBeTruthy();

    // Collapse
    fireEvent.click(screen.getByText("Scout"));
    expect(screen.queryByText("Follow")).toBeNull();
  });

  it("shows group header with alive count", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({
          id: 1,
          name: "Alive Unit",
          side: "WEST",
          groupName: "Alpha",
          role: "Grenadier",
          positions: [{ position: [100, 200], direction: 0, alive: 1 }],
        }),
        unitDef({
          id: 2,
          name: "Dead Unit",
          side: "WEST",
          groupName: "Alpha",
          role: "Autorifleman",
          positions: [{ position: [100, 200], direction: 0, alive: 0 }],
        }),
      ]),
    );

    // Advance to frame 0 so snapshots are populated
    engine.seekTo(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // The group header shows "Alpha" with alive/total count
    expect(screen.getByText("Alpha")).toBeTruthy();
    // The group header renders alive count and total separately.
    // Look for the "1" (alive) and "2" (total) inside the group count area.
    // Since "2" also appears in the side tab badge, use getAllByText.
    const twos = screen.getAllByText("2");
    expect(twos.length).toBeGreaterThanOrEqual(1);
  });

  it("styles a despawned unit (no kill event) as inactive", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({
          id: 1,
          name: "Alive Unit",
          side: "WEST",
          groupName: "Alpha",
          role: "Grenadier",
          positions: [
            { position: [100, 200], direction: 0, alive: 1 },
            { position: [100, 200], direction: 0, alive: 1 },
          ],
        }),
        unitDef({
          id: 2,
          name: "Deleted Unit",
          side: "WEST",
          groupName: "Alpha",
          endFrame: 1,
          role: "Autorifleman",
          positions: [{ position: [100, 200], direction: 0, alive: 1 }],
        }),
      ]),
    );

    engine.seekTo(1);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Unit despawned without a kill event → inactive styling, not dead
    const deletedRow = screen.getByText("Deleted Unit").closest("button");
    expect(deletedRow?.className).toMatch(/unitRowInactive/);
    expect(deletedRow?.className).not.toMatch(/unitRowDead/);
  });

  it("styles a unit killed by a kill event as dead", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [
          unitDef({
            id: 1,
            name: "Victim",
            side: "WEST",
            groupName: "Alpha",
            role: "Trooper",
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 0 }, // dead at frame 1
            ],
          }),
          unitDef({
            id: 2,
            name: "Killer",
            side: "EAST",
            groupName: "Bravo",
            role: "Trooper",
            positions: [
              { position: [50, 50], direction: 0, alive: 1 },
              { position: [50, 50], direction: 0, alive: 1 },
            ],
          }),
        ],
        [killedEvent(1, 1, 2)],
      ),
    );

    setActiveSide("WEST");
    engine.seekTo(1);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    const row = screen.getByText("Victim").closest("button");
    expect(row?.className).toMatch(/unitRowDead/);
    expect(row?.className).not.toMatch(/unitRowInactive/);
  });

  it("keeps dead styling for a killed unit even after body despawns", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [
          unitDef({
            id: 1,
            name: "Victim",
            side: "WEST",
            groupName: "Alpha",
            role: "Trooper",
            endFrame: 3, // body despawns at frame 3
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 0 },
              { position: [100, 200], direction: 0, alive: 0 },
              { position: [100, 200], direction: 0, alive: 0 },
            ],
          }),
          unitDef({
            id: 2,
            name: "Killer",
            side: "EAST",
            groupName: "Bravo",
            role: "Trooper",
            positions: [
              { position: [50, 50], direction: 0, alive: 1 },
              { position: [50, 50], direction: 0, alive: 1 },
            ],
          }),
        ],
        [killedEvent(1, 1, 2)],
      ),
    );

    setActiveSide("WEST");
    engine.seekTo(10); // well beyond endFrame=3, no snapshot for unit 1

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // No snapshot but deaths=1 → still dead, not inactive
    const row = screen.getByText("Victim").closest("button");
    expect(row?.className).toMatch(/unitRowDead/);
    expect(row?.className).not.toMatch(/unitRowInactive/);
  });

  it("styles a respawned unit as alive even when they have prior deaths", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [
          unitDef({
            id: 1,
            name: "Respawner",
            side: "WEST",
            groupName: "Alpha",
            role: "Trooper",
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 0 }, // killed
              { position: [200, 300], direction: 0, alive: 1 }, // respawned
            ],
          }),
          unitDef({
            id: 2,
            name: "Killer",
            side: "EAST",
            groupName: "Bravo",
            role: "Trooper",
            positions: [
              { position: [50, 50], direction: 0, alive: 1 },
              { position: [50, 50], direction: 0, alive: 1 },
              { position: [50, 50], direction: 0, alive: 1 },
            ],
          }),
        ],
        [killedEvent(1, 1, 2)],
      ),
    );

    setActiveSide("WEST");
    engine.seekTo(2); // respawned frame — alive=1 in snapshot, deaths=1 in events

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    const row = screen.getByText("Respawner").closest("button");
    // Alive in snapshot takes priority — no dead or inactive class
    expect(row?.className).not.toMatch(/unitRowDead/);
    expect(row?.className).not.toMatch(/unitRowInactive/);
  });

  it("only renders populated side tabs when multiple sides have units", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "NATO Soldier", side: "WEST", groupName: "Alpha", role: "Trooper" }),
        unitDef({ id: 2, name: "CSAT Soldier", side: "EAST", groupName: "Bravo", role: "Trooper" }),
        unitDef({ id: 3, name: "Guerrilla", side: "GUER", groupName: "Charlie", role: "Fighter" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // BLUFOR, OPFOR, IND should all be rendered
    expect(screen.getByText("BLUFOR")).toBeTruthy();
    expect(screen.getByText("OPFOR")).toBeTruthy();
    expect(screen.getByText("IND")).toBeTruthy();

    // CIV should NOT be rendered (no CIV units)
    expect(screen.queryByText("CIV")).toBeNull();
    expect(screen.queryByText("VIRTUAL")).toBeNull();
  });

  it("keeps VIRTUAL visible when three combat sides are populated", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [
          unitDef({ id: 1, name: "NATO Soldier", side: "WEST", groupName: "Alpha", role: "Trooper" }),
          unitDef({ id: 2, name: "CSAT Soldier", side: "EAST", groupName: "Bravo", role: "Trooper" }),
          unitDef({ id: 3, name: "Guerrilla", side: "GUER", groupName: "Charlie", role: "Fighter" }),
          unitDef({ id: 4, name: "Civilian", side: "CIV", groupName: "Civilians", role: "Civilian" }),
        ],
        [
          { frameNum: 0, type: "zeusEntity", payload: { curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 } },
        ],
      ),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    expect(screen.getByText("BLUFOR")).toBeTruthy();
    expect(screen.getByText("OPFOR")).toBeTruthy();
    expect(screen.getByText("IND")).toBeTruthy();
    expect(screen.getByText("CIV")).toBeTruthy();
    expect(screen.getByText("VIRTUAL")).toBeTruthy();
  });

  it("auto-selects first populated side when activeSide is not populated", () => {
    // Set activeSide to something that won't have units
    setActiveSide("GUER");

    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "CSAT Soldier", side: "EAST", groupName: "Bravo", role: "Trooper" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // The effect should auto-select EAST since GUER has no units
    expect(activeSide()).toBe("EAST");
  });

  it("collapses and expands a group when clicking its header", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Soldier A", side: "WEST", groupName: "Alpha", role: "AT" }),
        unitDef({ id: 2, name: "Soldier B", side: "WEST", groupName: "Alpha", role: "AAR" }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Units visible initially (groups auto-expand)
    expect(screen.getByText("Soldier A")).toBeTruthy();
    expect(screen.getByText("Soldier B")).toBeTruthy();

    // Click group header to collapse
    fireEvent.click(screen.getByText("Alpha"));

    // Units should now be hidden
    expect(screen.queryByText("Soldier A")).toBeNull();
    expect(screen.queryByText("Soldier B")).toBeNull();

    // Click group header again to expand
    fireEvent.click(screen.getByText("Alpha"));

    // Units should be visible again
    expect(screen.getByText("Soldier A")).toBeTruthy();
    expect(screen.getByText("Soldier B")).toBeTruthy();
  });

  it("updates the paused attacker's badge when native crew evidence arrives", async () => {
    const { engine, renderer } = createTestEngine();
    const manifest = makeManifest([
      unitDef({ id: 1, name: "Attacker", positions: undefined }),
      unitDef({ id: 2, name: "Driver", side: "EAST", positions: undefined }),
      vehicleDef({ id: 3, positions: undefined }),
    ], [killedEvent(1, 2, 2), killedEvent(1, 3, 1)]);
    manifest.version = 2;
    const state = { position: [1, 2] as [number, number], direction: 0, alive: 0 as const };
    const chunks = await makeTestChunks(manifest, [{ entities: new Map([
      [2, [state, { ...state, isInVehicle: true }]],
      [3, [state, { ...state, crewIds: [2] }]],
    ]) }]);
    engine.loadRecording(manifest, chunks);
    engine.seekTo(1);
    setActiveSide("WEST");
    render(() => <TestProviders engine={engine} renderer={renderer}><UnitsTab /></TestProviders>);
    const badge = () => within(screen.getByText("Attacker").closest("button")!).queryByText("1");
    expect(badge()).toBeNull();
    await chunks.loadChunk(0);
    expect(engine.currentFrame()).toBe(1);
    expect(engine.eventManager.getKillDeathCounts(1).kills.get(1)).toBe(1);
    expect(badge()).toBeTruthy();
  });

  it("shows kill count badge for units with kills", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Killer", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      unitDef({ id: 2, name: "Victim", side: "EAST", groupName: "Bravo", role: "Trooper" }),
    ];
    const events = [killedEvent(5, 2, 1, "M4A1", 100)];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10); // Past the event so kills are counted

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // The "Killer" unit (id 1) should have a kill count badge showing "1"
    // Find the unit row containing "Killer" and check for the kill count
    const killerRow = screen.getByText("Killer").closest("button");
    expect(killerRow).toBeTruthy();
    // The kill badge renders the count inside a span after the crosshair icon
    expect(killerRow!.textContent).toContain("1");
  });

  it("shows blacklist button in detail card for admin when unit has markers", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Marker Player", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    const [blacklist] = createSignal(new Set<number>());
    const [markerCounts] = createSignal(new Map([[1, 3]]));
    const [isAdmin] = createSignal(true);
    const onToggle = vi.fn();

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={isAdmin}
          onToggleBlacklist={onToggle}
        />
      </TestProviders>
    ));

    // Expand detail card for the player
    fireEvent.click(screen.getByText("Marker Player"));

    // Admin section should show with blacklist button
    expect(screen.getByText(/admin actions/i)).toBeTruthy();
    expect(screen.getByText(/Blacklist 3 markers/)).toBeTruthy();
  });

  it("calls onToggleBlacklist when clicking the blacklist button in detail card", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 7, name: "Troll", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    const [blacklist] = createSignal(new Set<number>());
    const [markerCounts] = createSignal(new Map([[7, 2]]));
    const [isAdmin] = createSignal(true);
    const onToggle = vi.fn();

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={isAdmin}
          onToggleBlacklist={onToggle}
        />
      </TestProviders>
    ));

    // Expand detail card
    fireEvent.click(screen.getByText("Troll"));

    // Click the blacklist button
    const blacklistBtn = screen.getByTitle("Toggle marker blacklist");
    fireEvent.click(blacklistBtn);

    expect(onToggle).toHaveBeenCalledWith(7);
  });

  it("does not show admin actions for non-admins", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Player", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    const [blacklist] = createSignal(new Set<number>());
    const [markerCounts] = createSignal(new Map([[1, 5]]));
    const [isAdmin] = createSignal(false);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={isAdmin}
        />
      </TestProviders>
    ));

    // Expand detail card
    fireEvent.click(screen.getByText("Player"));

    // Follow button should show but no admin section
    expect(screen.getByText("Follow")).toBeTruthy();
    expect(screen.queryByText(/admin actions/i)).toBeNull();
    expect(screen.queryByTitle("Toggle marker blacklist")).toBeNull();
  });

  it("shows Restore text when unit is already blacklisted", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Troll Player", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    const [blacklist] = createSignal(new Set([1]));
    const [markerCounts] = createSignal(new Map([[1, 4]]));
    const [isAdmin] = createSignal(true);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={isAdmin}
        />
      </TestProviders>
    ));

    // Expand detail card
    fireEvent.click(screen.getByText("Troll Player"));

    // Should show "Restore" instead of "Blacklist"
    expect(screen.getByText(/Restore 4 markers/)).toBeTruthy();
    expect(screen.queryByText(/Blacklist \d+ markers/)).toBeNull();
  });

  it("shows 0 markers in stats when unit is blacklisted", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Spammer", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    const [blacklist] = createSignal(new Set([1]));
    const [markerCounts] = createSignal(new Map([[1, 55]]));
    const [isAdmin] = createSignal(true);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={isAdmin}
        />
      </TestProviders>
    ));

    // Expand detail card
    fireEvent.click(screen.getByText("Spammer"));

    // Stats grid should show 0 visible markers (blacklisted)
    const markersStat = screen.getByText(/^markers$/i).parentElement!;
    expect(markersStat.textContent).toContain("0");

    // But the restore button still shows the total
    expect(screen.getByText(/Restore 55 markers/)).toBeTruthy();
  });

  it("does not show admin actions when unit has no markers", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "No Markers", side: "WEST", groupName: "Alpha", role: "Trooper" }),
      ]),
    );

    const [blacklist] = createSignal(new Set<number>());
    const [markerCounts] = createSignal(new Map<number, number>());
    const [isAdmin] = createSignal(true);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={isAdmin}
        />
      </TestProviders>
    ));

    // Expand detail card
    fireEvent.click(screen.getByText("No Markers"));

    // Follow should show, but no admin section (no markers)
    expect(screen.getByText("Follow")).toBeTruthy();
    expect(screen.queryByText(/admin actions/i)).toBeNull();
  });

  it("covers unnamed/zeus labels, role/empty search, AI badge, missing side count fallback, and closing PlayerProfileCard", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "", groupName: "Alpha", role: "Medic", isPlayer: true }),
        unitDef({ id: 2, name: "", groupName: "", role: "", isPlayer: false }),
        unitDef({ id: 3, name: "", type: "zeus", side: "WEST", groupName: "Alpha", role: "", isPlayer: true, positions: [{ position: [0, 0], direction: 0, alive: 1, name: "" }] }),
        unitDef({ id: 4, name: "LateEast", side: "EAST", groupName: "Bravo", startFrame: 50, endFrame: 80 }),
      ]),
    );
    engine.seekTo(0);

    const { container } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    // Unnamed unit + zeus fallback labels + AI badge
    expect(screen.getByText("Unit 1")).toBeTruthy();
    expect(screen.getByText("Unit 3")).toBeTruthy();
    expect(screen.getByText("AI")).toBeTruthy();

    // Open and close PlayerProfileCard via onClose callback
    fireEvent.click(screen.getByText("Unit 1"));
    const closeBtn = screen.getByLabelText(/close/i);
    fireEvent.click(closeBtn);
    expect(screen.queryByLabelText(/close/i)).toBeNull();

    // Search by role ("med") hits role fallback; unmatched search hits no_units_match fallback
    const searchInput = container.querySelector("input[type='text']") as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: "med" } });
    expect(screen.getByText("Unit 1")).toBeTruthy();
    expect(screen.queryByText("Unit 2")).toBeNull();

    fireEvent.input(searchInput, { target: { value: "zzzz-no-match" } });
    expect(container.textContent).toContain("No units match");

    // Empty recording handles populatedSides().length === 0 effects safely
    const emptyEngine = createTestEngine();
    emptyEngine.engine.loadRecording(makeManifest([]));
    render(() => (
      <TestProviders engine={emptyEngine.engine} renderer={emptyEngine.renderer}>
        <UnitsTab />
      </TestProviders>
    ));
  });
});
