import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { EventsTab, eventInvolvedSides } from "../components/EventsTab";
import { GameEvent } from "../../../playback/events/gameEvent";
import type { EventDef } from "../../../data/types";
import {
  createTestEngine,
  TestProviders,
  unitDef,
  vehicleDef,
  makeManifest,
  killedEvent,
  hitEvent,
  connectEvent,
  endMissionEvent,
} from "./testHelpers";

/** Create a generalEvent definition. */
function generalEvent(frameNum: number, message: string): EventDef {
  return { type: "generalEvent", frameNum, message } as EventDef;
}

/** Create a captured event definition. */
function capturedEvent(
  frameNum: number,
  unitName: string,
  objectType: string,
  side?: string,
  position?: [number, number],
): EventDef {
  return { type: "captured", frameNum, unitName, objectType, side, position } as EventDef;
}

/** Create a contested event definition. */
function contestedEvent(
  frameNum: number,
  unitName: string,
  objectType: string,
): EventDef {
  return { type: "contested", frameNum, unitName, objectType } as EventDef;
}

/** Create a terminalHack event definition. */
function terminalHackEvent(
  frameNum: number,
  type: "terminalHackStarted" | "terminalHackCanceled",
  unitName: string,
): EventDef {
  return { type, frameNum, unitName } as EventDef;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("EventsTab", () => {
  it.each([true, false])("keeps transmission faction filters stable after a side switch and departure (recorded side: %s)", (recordSide) => {
    const { engine, renderer } = createTestEngine();
    const events: EventDef[] = [{
      type: "radioTransmission", frameNum: 0,
      payload: { unitId: 1, radio: "TFAR_anprc152", type: "SW", action: "Start", channel: 1,
        additional: false, frequency: 100, code: "blue" },
    }];
    engine.loadRecording(makeManifest([unitDef({
      side: recordSide ? "EAST" : "WEST",
      endFrame: 1,
      positions: [
        { position: [100, 200], direction: 0, alive: 1, ...(recordSide ? { side: "WEST" as const } : {}) },
        { position: [100, 200], direction: 0, alive: 1, side: "EAST" },
      ],
    })], events, 10));
    const transmission = engine.eventManager.getAll()[0];
    render(() => (
      <TestProviders engine={engine} renderer={renderer}><EventsTab /></TestProviders>
    ));
    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Transmissions"));
    expect(screen.getByTestId("event-row-0")).toBeTruthy();
    fireEvent.click(screen.getByText("BLUFOR"));

    for (const frame of [0, 1, 2]) {
      engine.seekTo(frame);
      if (frame === 1) expect(engine.entitySnapshots().get(1)?.side).toBe("EAST");
      expect(eventInvolvedSides(transmission, engine)).toEqual(["WEST"]);
      expect(screen.queryByTestId("event-row-0")).toBeNull();
    }
    expect(engine.entitySnapshots().has(1)).toBe(false);
    fireEvent.click(screen.getByText("BLUFOR"));
    expect(screen.getByTestId("event-row-0")).toBeTruthy();
    engine.dispose();
  });

  it("shows 'no events' placeholder when no events exist", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("No events to display")).toBeTruthy();
  });

  it("shows killed event with victim and killer names", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Player1", side: "WEST" }),
      unitDef({ id: 2, name: "Player2", side: "EAST" }),
    ];
    const events = [killedEvent(0, 1, 2, "AK-47", 150)];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("Player1")).toBeTruthy();
    expect(screen.getByText("Player2")).toBeTruthy();
    expect(screen.getByText("AK-47")).toBeTruthy();
    expect(screen.getByText("150m")).toBeTruthy();
  });

  it("shows victim and killer with correct side colors", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BluforGuy", side: "WEST" }),
      unitDef({ id: 2, name: "OpforGuy", side: "EAST" }),
    ];
    const events = [killedEvent(0, 1, 2)];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const victim = screen.getByText("BluforGuy");
    expect(victim.getAttribute("style")).toContain("var(--side-blufor)");

    const killer = screen.getByText("OpforGuy");
    expect(killer.getAttribute("style")).toContain("var(--side-opfor)");
  });

  it("shows '(suicide)' when victimId equals causedById", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "SuicideGuy", side: "WEST" })];
    const events = [killedEvent(0, 1, 1, "Grenade", 0)];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("SuicideGuy")).toBeTruthy();
    expect(screen.getByText("(suicide)")).toBeTruthy();
  });

  it("does not award a pilot their own aircraft or label a later death aboard suicide", () => {
    const { engine, renderer } = createTestEngine();
    const state = { position: [1, 2] as [number, number], direction: 0, alive: 0 as const };
    engine.loadRecording(makeManifest([
      unitDef({ positions: [state, { ...state, isInVehicle: true }] }),
      vehicleDef({ positions: [{ ...state, crewIds: [1] }] }),
    ], [killedEvent(0, 50, 1, "Rocket", 0), killedEvent(1, 1, 1, "Rocket", 0)]));
    engine.seekTo(1);
    render(() => <TestProviders engine={engine} renderer={renderer}><EventsTab /></TestProviders>);
    expect(screen.getByText("(Vehicle lost)")).toBeTruthy();
    expect(screen.getByText("(Died in vehicle)")).toBeTruthy();
    expect(screen.queryByText("Rocket")).toBeNull();
    expect(engine.eventManager.getKillDeathCounts(1).vehicleKills.size).toBe(0);
    expect(engine.eventManager.getKillDeathCounts(1).deaths.get(1)).toBe(1);
  });

  it("hides hit events by default", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Victim", side: "WEST" }),
      unitDef({ id: 2, name: "Shooter", side: "EAST" }),
    ];
    const events = [hitEvent(0, 1, 2, "M4A1", 50)];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Hit events hidden by default, so we see the no-events placeholder
    expect(screen.getByText("No events to display")).toBeTruthy();
  });

  it("shows hit events after toggling the Hits filter button", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Victim", side: "WEST" }),
      unitDef({ id: 2, name: "Shooter", side: "EAST" }),
    ];
    const events = [hitEvent(0, 1, 2, "M4A1", 50)];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Open the event filters panel and toggle hits on
    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Hits"));

    // Now the hit event should be visible
    expect(screen.getByText("Victim")).toBeTruthy();
    expect(screen.getByText("Shooter")).toBeTruthy();
    expect(screen.queryByText("No events to display")).toBeNull();
  });

  it("hides connect/disconnect events by default", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Player1" })];
    const events = [connectEvent(0, "connected", "Player1")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Connection events hidden by default
    expect(screen.getByText("No events to display")).toBeTruthy();
  });

  it("shows connect events after toggling the Connections filter button", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Player1" })];
    const events = [connectEvent(0, "connected", "JoinedPlayer")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Open the event filters panel and toggle connections on
    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Connections"));

    // Now the connect event should be visible
    expect(screen.getByText(/JoinedPlayer/)).toBeTruthy();
    expect(screen.getByText(/connected/)).toBeTruthy();
    expect(screen.queryByText("No events to display")).toBeNull();
  });

  it("text search filters events by name", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Alpha", side: "WEST" }),
      unitDef({ id: 2, name: "Bravo", side: "EAST" }),
      unitDef({ id: 3, name: "Charlie", side: "WEST" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "AK-47", 100),
      killedEvent(0, 3, 2, "M4A1", 200),
    ];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Both events visible initially
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Charlie")).toBeTruthy();

    // Type "Alpha" in search
    const input = screen.getByPlaceholderText("Search events...");
    fireEvent.input(input, { target: { value: "Alpha" } });

    // Only the event involving Alpha should remain
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("Charlie")).toBeNull();
  });

  it("clicking an event calls seekTo", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Victim", side: "WEST" }),
      unitDef({ id: 2, name: "Killer", side: "EAST" }),
    ];
    const events = [killedEvent(5, 1, 2, "M4A1", 100)];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10); // Seek past the event so it becomes active

    const seekSpy = vi.spyOn(engine, "seekTo");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Click the event row
    const eventRow = screen.getByTestId("event-row-5");
    fireEvent.click(eventRow);

    expect(seekSpy).toHaveBeenCalledWith(5);
  });

  it("displays events in reverse order (newest first)", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "First", side: "WEST" }),
      unitDef({ id: 2, name: "Second", side: "EAST" }),
      unitDef({ id: 3, name: "Third", side: "WEST" }),
    ];
    const events = [
      killedEvent(5, 1, 2, "AK-47", 100),
      killedEvent(10, 3, 2, "M4A1", 200),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(15); // Both events active

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Event rows have data-testid="event-row-{frameNum}"
    const row10 = screen.getByTestId("event-row-10");
    const row5 = screen.getByTestId("event-row-5");

    // Third (frame 10) should come before First (frame 5) because of reverse order
    expect(row10.textContent).toContain("Third");
    expect(row5.textContent).toContain("First");
    // Verify DOM order: frame 10 comes first
    expect(row10.compareDocumentPosition(row5) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("events become visible only after seeking to their frame", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "LateVictim", side: "WEST" }),
      unitDef({ id: 2, name: "LateKiller", side: "EAST" }),
    ];
    const events = [killedEvent(50, 1, 2, "M4A1", 100)];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // At frame 0, the event at frame 50 is not yet active
    expect(screen.getByText("No events to display")).toBeTruthy();

    // Seek to frame 50
    engine.seekTo(50);

    // Now the event should be visible
    expect(screen.getByText("LateVictim")).toBeTruthy();
    expect(screen.queryByText("No events to display")).toBeNull();
  });

  it("renders EndMissionEvent with side and message", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [endMissionEvent(0, "WEST", "BLUFOR wins")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("WEST")).toBeTruthy();
    expect(screen.getByText("BLUFOR wins")).toBeTruthy();
  });

  it("renders EndMissionEvent with GUER and CIV sides using correct colors", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [
      endMissionEvent(0, "GUER", "IND wins"),
      endMissionEvent(1, "CIV", "Civilians saved"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(5);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const guerSide = screen.getByText("GUER");
    expect(guerSide.getAttribute("style")).toContain("var(--side-ind)");

    const civSide = screen.getByText("CIV");
    expect(civSide.getAttribute("style")).toContain("var(--side-civ)");
  });

  it("renders GeneralMissionEvent with message text", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [generalEvent(0, "Objective Alpha completed")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("Objective Alpha completed")).toBeTruthy();
  });

  it("renders CapturedEvent with unit name and object type", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [capturedEvent(0, "Bravo", "sector")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/Sector/)).toBeTruthy();
    expect(screen.getByText(/Bravo/)).toBeTruthy();
    expect(screen.getByText(/captured/)).toBeTruthy();
  });

  it("renders CapturedEvent with side color", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [capturedEvent(0, "Alpha", "sector", "WEST")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/Sector/)).toBeTruthy();
    expect(screen.getByText(/Alpha/)).toBeTruthy();
    expect(screen.getByText(/captured/)).toBeTruthy();
    expect(screen.getByText("(WEST)")).toBeTruthy();
  });

  it("renders contested sector event without side", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [contestedEvent(0, "Bravo", "sector")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/Sector/)).toBeTruthy();
    expect(screen.getByText(/Bravo/)).toBeTruthy();
    expect(screen.getByText(/contested/)).toBeTruthy();
    expect(screen.queryByText(/WEST|EAST|GUER|CIV/)).toBeNull();
  });

  it("clicking a CapturedEvent with position pans the map", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [capturedEvent(0, "CapGuy", "flag", undefined, [5000, 6000])];
    engine.loadRecording(makeManifest(entities, events));

    const panSpy = vi.spyOn(engine, "panToPosition");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const eventRow = screen.getByTestId("event-row-0");
    fireEvent.click(eventRow);

    expect(panSpy).toHaveBeenCalledWith([5000, 6000]);
  });

  it("renders TerminalHackEvent with started message", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [terminalHackEvent(0, "terminalHackStarted", "HackerGuy")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/HackerGuy/)).toBeTruthy();
    expect(screen.getByText(/started hacking/)).toBeTruthy();
  });

  it("renders TerminalHackEvent with canceled message", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [terminalHackEvent(0, "terminalHackCanceled", "CancelGuy")];
    engine.loadRecording(makeManifest(entities, events));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/CancelGuy/)).toBeTruthy();
    expect(screen.getByText(/canceled hack/)).toBeTruthy();
  });

  it("text search filters EndMissionEvent by message", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [
      endMissionEvent(0, "WEST", "BLUFOR wins"),
      endMissionEvent(1, "EAST", "OPFOR defeated"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(5);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search events...");
    fireEvent.input(input, { target: { value: "BLUFOR" } });

    expect(screen.getByText("BLUFOR wins")).toBeTruthy();
    expect(screen.queryByText("OPFOR defeated")).toBeNull();
  });

  it("text search filters GeneralMissionEvent by message", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [
      generalEvent(0, "Alpha objective done"),
      generalEvent(1, "Bravo objective done"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(5);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search events...");
    fireEvent.input(input, { target: { value: "Alpha" } });

    expect(screen.getByText("Alpha objective done")).toBeTruthy();
    expect(screen.queryByText("Bravo objective done")).toBeNull();
  });

  it("text search filters CapturedEvent by unit name", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [
      capturedEvent(0, "AlphaCaptor", "flag"),
      capturedEvent(1, "BravoCaptor", "terminal"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(5);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search events...");
    fireEvent.input(input, { target: { value: "AlphaCaptor" } });

    expect(screen.getByText(/AlphaCaptor/)).toBeTruthy();
    expect(screen.queryByText(/BravoCaptor/)).toBeNull();
  });

  it("text search filters TerminalHackEvent by unit name", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Soldier" })];
    const events = [
      terminalHackEvent(0, "terminalHackStarted", "AlphaHacker"),
      terminalHackEvent(1, "terminalHackStarted", "BravoHacker"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(5);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    const input = screen.getByPlaceholderText("Search events...");
    fireEvent.input(input, { target: { value: "AlphaHacker" } });

    expect(screen.getByText(/AlphaHacker/)).toBeTruthy();
    expect(screen.queryByText(/BravoHacker/)).toBeNull();
  });

  it("text search filters ConnectEvent by unit name", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Player1" })];
    const events = [
      connectEvent(0, "connected", "AlphaPlayer"),
      connectEvent(1, "connected", "BravoPlayer"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(5);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Enable connection events
    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Connections"));

    const input = screen.getByPlaceholderText("Search events...");
    fireEvent.input(input, { target: { value: "AlphaPlayer" } });

    expect(screen.getByText(/AlphaPlayer/)).toBeTruthy();
    expect(screen.queryByText(/BravoPlayer/)).toBeNull();
  });

  it("side filter 'Friendly fire only' restricts to same-side kills", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
      unitDef({ id: 3, name: "CrossVictim", side: "EAST" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "M4A1", 100), // WEST kills WEST → friendly fire
      killedEvent(1, 3, 2, "M4A1", 100), // WEST kills EAST → cross-side
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Both kills visible by default.
    expect(screen.getByText("BlueVictim")).toBeTruthy();
    expect(screen.getByText("CrossVictim")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Friendly fire only"));

    // Only the friendly-fire kill remains; the cross-side kill is gone.
    expect(screen.getByText("BlueVictim")).toBeTruthy();
    expect(screen.queryByText("CrossVictim")).toBeNull();
  });

  it("side filter 'Hide friendly fire' excludes same-side kills", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
      unitDef({ id: 3, name: "EnemyVictim", side: "EAST" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "M4A1", 100), // WEST kills WEST → friendly fire
      killedEvent(1, 3, 2, "M4A1", 100), // WEST kills EAST → normal
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Hide friendly fire"));

    // Only the cross-side kill remains.
    expect(screen.queryByText("BlueVictim")).toBeNull();
    expect(screen.getByText("EnemyVictim")).toBeTruthy();
  });

  it("unchecking 'Kills' hides killed events", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Victim", side: "WEST" }),
      unitDef({ id: 2, name: "Killer", side: "EAST" }),
    ];
    const events = [killedEvent(0, 1, 2, "M4A1", 100)];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("Victim")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Kills"));

    expect(screen.queryByText("Victim")).toBeNull();
    expect(screen.getByText("No events to display")).toBeTruthy();
  });

  it("unchecking 'Captures' hides captured events", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Capturer", side: "WEST" })];
    const events = [capturedEvent(0, "CapturerName", "sector")];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/CapturerName/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Captures"));

    expect(screen.queryByText(/CapturerName/)).toBeNull();
  });

  it("unchecking 'Mission events' hides EndMission and General events", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Alpha", side: "WEST" })];
    const events = [
      endMissionEvent(0, "WEST", "BLUFOR wins"),
      generalEvent(1, "Objective completed"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("BLUFOR wins")).toBeTruthy();
    expect(screen.getByText("Objective completed")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Mission events"));

    expect(screen.queryByText("BLUFOR wins")).toBeNull();
    expect(screen.queryByText("Objective completed")).toBeNull();
  });

  it("lists chat under its own filter, off by default, apart from mission events", () => {
    const { engine, renderer } = createTestEngine();
    const events: EventDef[] = [
      generalEvent(0, "Recording started."),
      { type: "chat", frameNum: 1, channel: "Vehicle", fromName: "Driver (Player1)", message: "Engine starting..." },
    ];
    engine.loadRecording(makeManifest([unitDef()], events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("Recording started.")).toBeTruthy();
    expect(screen.queryByText("Engine starting...")).toBeNull();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Chat"));
    expect(screen.getByText("Engine starting...")).toBeTruthy();
    expect(screen.getByText(/Driver \(Player1\)/)).toBeTruthy();
    expect(screen.getByText("Vehicle")).toBeTruthy();

    // Mission events off leaves chat alone, and the other way round.
    fireEvent.click(screen.getByText("Mission events"));
    expect(screen.queryByText("Recording started.")).toBeNull();
    expect(screen.getByText("Engine starting...")).toBeTruthy();
  });

  it("side filter does not affect non-HitKilled events (connections pass through)", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Joiner", side: "WEST" }),
      unitDef({ id: 2, name: "FFVictim", side: "WEST" }),
      unitDef({ id: 3, name: "FFKiller", side: "WEST" }),
    ];
    const events = [
      connectEvent(0, "connected", "Joiner"),
      killedEvent(1, 2, 3, "M4A1", 100), // friendly fire
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Connections off by default; enable them, and select Friendly fire only.
    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Connections"));
    fireEvent.click(screen.getByText("Friendly fire only"));

    // The FF kill remains, AND the connection event passes through the side filter.
    expect(screen.getByText("FFVictim")).toBeTruthy();
    expect(screen.getByText(/Joiner/)).toBeTruthy();
  });

  it("side filter does not affect captures or mission events", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "Capper", side: "WEST" }),
      unitDef({ id: 2, name: "Victim", side: "WEST" }),
      unitDef({ id: 3, name: "Killer", side: "EAST" }),
    ];
    const events = [
      capturedEvent(0, "Capper", "sector"),
      endMissionEvent(1, "WEST", "BLUFOR wins"),
      killedEvent(2, 2, 3, "AK-47", 100), // cross-side kill
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Hide friendly fire"));

    // Capture and end-mission survive the side filter; cross-side kill also visible.
    expect(screen.getByText(/Capper/)).toBeTruthy();
    expect(screen.getByText("BLUFOR wins")).toBeTruthy();
    expect(screen.getByText("Victim")).toBeTruthy();
  });

  it("unchecking 'Terminal hacks' hides terminal hack events", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Hacker", side: "WEST" })];
    const events = [terminalHackEvent(0, "terminalHackStarted", "Hacker")];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText(/started hacking/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Terminal hacks"));

    expect(screen.queryByText(/started hacking/)).toBeNull();
  });

  it("faction filter hides kills that do not involve the enabled sides", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
      unitDef({ id: 3, name: "RedVictim", side: "EAST" }),
      unitDef({ id: 4, name: "RedKiller", side: "EAST" }),
      unitDef({ id: 5, name: "GreenVictim", side: "GUER" }),
      unitDef({ id: 6, name: "GreenKiller", side: "GUER" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "M4A1", 100),
      killedEvent(1, 3, 4, "AK-47", 100),
      killedEvent(2, 5, 6, "AK-74", 100),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText("BlueVictim")).toBeTruthy();
    expect(screen.getByText("RedVictim")).toBeTruthy();
    expect(screen.getByText("GreenVictim")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("Independent"));
    fireEvent.click(screen.getByText("Civilian"));
    fireEvent.click(screen.getByText("Virtual"));

    expect(screen.getByText("BlueVictim")).toBeTruthy();
    expect(screen.queryByText("RedVictim")).toBeNull();
    expect(screen.queryByText("GreenVictim")).toBeNull();
  });

  it("faction filter keeps a cross-side kill if either side is enabled", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "RedKiller", side: "EAST" }),
    ];
    const events = [killedEvent(0, 1, 2, "AK-47", 100)];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("Independent"));
    fireEvent.click(screen.getByText("Civilian"));
    fireEvent.click(screen.getByText("Virtual"));

    // Victim is WEST; BLUFOR is still enabled.
    expect(screen.getByText("BlueVictim")).toBeTruthy();
  });

  it("faction filter Virtual keeps Zeus modules and hides other sides", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
    ];
    const events: EventDef[] = [
      killedEvent(0, 1, 2, "M4A1", 100),
      {
        frameNum: 1,
        type: "zeusModule",
        payload: {
          curatorId: 90,
          curatorName: "Danny",
          displayName: "Heal",
          x: 100,
          y: 200,
        },
      },
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("BLUFOR"));
    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("Independent"));
    fireEvent.click(screen.getByText("Civilian"));

    expect(screen.queryByText("BlueVictim")).toBeNull();
    expect(screen.getByText(/Heal/)).toBeTruthy();
  });

  it("faction filter composes with hide-friendly-fire", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
      unitDef({ id: 3, name: "RedVictim", side: "EAST" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "M4A1", 100), // WEST TK
      killedEvent(1, 3, 2, "M4A1", 100), // WEST kills EAST
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Hide friendly fire"));
    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("Independent"));
    fireEvent.click(screen.getByText("Civilian"));
    fireEvent.click(screen.getByText("Virtual"));

    expect(screen.queryByText("BlueVictim")).toBeNull();
    expect(screen.getByText("RedVictim")).toBeTruthy();
  });

  it("faction filter Independent keeps GUER kills only", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
      unitDef({ id: 5, name: "GreenVictim", side: "GUER" }),
      unitDef({ id: 6, name: "GreenKiller", side: "GUER" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "M4A1", 100),
      killedEvent(1, 5, 6, "AK-74", 100),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("BLUFOR"));
    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("Civilian"));
    fireEvent.click(screen.getByText("Virtual"));

    expect(screen.queryByText("BlueVictim")).toBeNull();
    expect(screen.getByText("GreenVictim")).toBeTruthy();
  });

  it("faction filter leaves unsided mission events visible", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [
      unitDef({ id: 1, name: "BlueVictim", side: "WEST" }),
      unitDef({ id: 2, name: "BlueKiller", side: "WEST" }),
    ];
    const events = [
      killedEvent(0, 1, 2, "M4A1", 100),
      generalEvent(1, "Objective completed"),
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("BLUFOR"));
    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("Independent"));
    fireEvent.click(screen.getByText("Civilian"));
    fireEvent.click(screen.getByText("Virtual"));

    expect(screen.queryByText("BlueVictim")).toBeNull();
    expect(screen.getByText("Objective completed")).toBeTruthy();
  });

  it("faction filter OPFOR keeps an explosion with side EAST", () => {
    const { engine, renderer } = createTestEngine();
    const entities = [unitDef({ id: 1, name: "Rifleman", side: "WEST" })];
    const events: EventDef[] = [
      {
        frameNum: 0,
        type: "explosion",
        payload: {
          x: 100,
          y: 200,
          ammo: "SatchelCharge_Remote_Ammo",
          name: "Satchel Charge",
          radius: 10,
          power: 50,
          firerId: 2,
          vehicleId: -1,
          side: "EAST",
          source: "explosive",
        },
      },
    ];
    engine.loadRecording(makeManifest(entities, events));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Explosions"));
    expect(screen.getByText(/Satchel Charge/)).toBeTruthy();

    fireEvent.click(screen.getByText("OPFOR"));
    expect(screen.queryByText(/Satchel Charge/)).toBeNull();

    fireEvent.click(screen.getByText("OPFOR"));
    fireEvent.click(screen.getByText("BLUFOR"));
    expect(screen.getByText(/Satchel Charge/)).toBeTruthy();
  });
});

function zeusPingEvent(frameNum: number, name: string, side: string, x = 100, y = 200): EventDef {
  return {
    type: "zeusPing",
    frameNum,
    payload: { curatorId: 9, unitId: 2, name, side, x, y },
  } as EventDef;
}

function zeusModuleEvent(frameNum: number, displayName: string, x = 100, y = 200): EventDef {
  return {
    type: "zeusModule",
    frameNum,
    payload: { curatorId: 9, curatorName: "Zeus", displayName, className: "ModuleCup", x, y, attachedUnitId: 2, attachedName: "Alpha 1-1" },
  } as EventDef;
}

function serviceEvent(frameNum: number, kind: string, vehicleName: string): EventDef {
  return {
    type: "serviceEvent",
    frameNum,
    payload: { kind, vehicleId: -1, vehicleName, unitId: 2, unitName: "Alpha 1-1", side: "WEST", x: 100, y: 200, from: 0.2, to: 1, magazine: "30rnd_556", magazineName: "STANAG 30", count: 4 },
  } as unknown as EventDef;
}

function staticWeaponEvent(frameNum: number, action: string, name: string): EventDef {
  return {
    type: "staticWeapon",
    frameNum,
    payload: { action, unitId: 2, unitName: "Alpha 1-1", side: "WEST", vehicleId: -1, class: "M2", name, x: 100, y: 200 },
  } as unknown as EventDef;
}

function radioTransmission(frameNum: number, action: "Start" | "Stop", frequency: number): EventDef {
  return {
    type: "radioTransmission",
    frameNum,
    payload: { unitId: 2, radio: "TFAR_anprc152", type: "SW", action, channel: 1, additional: false, frequency, code: "" },
  };
}

describe("EventsTab event-type rendering", () => {
  function engineWithEvents(events: EventDef[]) {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([unitDef({ id: 2, name: "Alpha 1-1", side: "WEST" })], events, 60),
    );
    engine.seekTo(50);
    return { engine, renderer };
  }

  it("renders zeus pings with their pinger and pans on click", () => {
    const { engine, renderer } = engineWithEvents([zeusPingEvent(5, "Zeus", "WEST")]);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText((t) => t.includes("Zeus") && t.includes("pinged Zeus"))).toBeTruthy();

    const pan = vi.spyOn(engine, "panToPosition");
    fireEvent.click(screen.getByTestId("event-row-5"));
    expect(pan).toHaveBeenCalledWith([100, 200]);
    pan.mockRestore();
  });

  it("renders zeus module placements with their names and pans on click", () => {
    const { engine, renderer } = engineWithEvents([zeusModuleEvent(6, "Artillery strike")]);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText((t) => t.includes("Artillery strike"))).toBeTruthy();

    const pan = vi.spyOn(engine, "panToPosition");
    fireEvent.click(screen.getByTestId("event-row-6"));
    expect(pan).toHaveBeenCalledWith([100, 200]);
    pan.mockRestore();
  });

  it("renders servicing with the magazine detail for rearms and pans to the vehicle", () => {
    const { engine, renderer } = engineWithEvents([serviceEvent(7, "rearm", "Hunter")]);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText((t) => t.includes("rearmed") && t.includes("Hunter"))).toBeTruthy();
    expect(screen.getByText((t) => t.includes("STANAG 30"))).toBeTruthy();

    // vehicleId -1 falls back to the event position.
    const pan = vi.spyOn(engine, "panToPosition");
    fireEvent.click(screen.getByTestId("event-row-7"));
    expect(pan).toHaveBeenCalledWith([100, 200]);
    pan.mockRestore();
  });

  it("renders static weapon assembly and pans to its position", () => {
    const { engine, renderer } = engineWithEvents([staticWeaponEvent(8, "assembled", "M2 HMG")]);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    expect(screen.getByText((t) => t.includes("M2 HMG"))).toBeTruthy();

    const pan = vi.spyOn(engine, "panToPosition");
    fireEvent.click(screen.getByTestId("event-row-8"));
    expect(pan).toHaveBeenCalledWith([100, 200]);
    pan.mockRestore();
  });

  it("renders a transmission with the speaker and net, panning to the speaker", () => {
    const { engine, renderer } = engineWithEvents([
      radioTransmission(10, "Start", 100),
      radioTransmission(20, "Stop", 100),
    ]);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Transmissions are hidden by default; the comms tab owns them.
    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Transmissions"));
    const row = screen.getByText((t) => t.includes("transmitted on"));
    expect(row.textContent).toContain("Alpha 1-1");
    expect(row.textContent).toContain("100 MHz");

    const pan = vi.spyOn(engine, "panToEntity");
    fireEvent.click(screen.getByTestId("event-row-10"));
    expect(pan).toHaveBeenCalledWith(2);
    pan.mockRestore();
  });

  it("searches chat messages, transmissions and module names", () => {
    const { engine, renderer } = engineWithEvents([
      { frameNum: 5, type: "chat", channel: "Global", fromName: "Alpha 1-1", message: "pushing north" } as unknown as EventDef,
      radioTransmission(10, "Start", 100),
      radioTransmission(20, "Stop", 100),
      zeusModuleEvent(15, "Artillery strike"),
    ]);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Transmissions"));
    fireEvent.click(screen.getByText("Chat"));

    const input = screen.getByPlaceholderText("Search events...") as HTMLInputElement;

    // Chat haystack includes channel, sender and message.
    fireEvent.input(input, { target: { value: "global" } });
    expect(screen.getByText((t) => t.includes("pushing north"))).toBeTruthy();
    fireEvent.input(input, { target: { value: "alpha 1-1 pushing" } });
    expect(screen.getByText((t) => t.includes("pushing north"))).toBeTruthy();

    // Transmissions match on radio, formatted net, and speaker name.
    fireEvent.input(input, { target: { value: "anprc152" } });
    expect(screen.queryByText((t) => t.includes("pushing north"))).toBeNull();
    expect(screen.getByText((t) => t.includes("transmitted on"))).toBeTruthy();

    fireEvent.input(input, { target: { value: "artillery" } });
    expect(screen.getByText((t) => t.includes("Artillery strike"))).toBeTruthy();

    fireEvent.input(input, { target: { value: "zzz" } });
    expect(screen.queryByTestId("event-row-0")).toBeNull();
  });

  it("covers eventInvolvedSides, search, click, and rendering for service, static, explosion, ping, and hack events", () => {
    const { engine, renderer } = engineWithEvents([
      {
        frameNum: 1,
        type: "endMission",
        side: "WEST",
        message: "Victory",
      } as unknown as EventDef,
      {
        frameNum: 2,
        type: "capturedFlag",
        unitName: "FlagUnit",
        side: "EAST",
        objectType: "flag",
        position: [10, 20],
      } as unknown as EventDef,
      {
        frameNum: 3,
        type: "zeusPing",
        payload: { curatorId: 1, name: "PingUnit", side: "WEST", x: 30, y: 40 },
      } as unknown as EventDef,
      {
        frameNum: 4,
        type: "explosion",
        payload: { name: "SatchelCharge", side: "WEST", radius: 25, x: 50, y: 60 },
      } as unknown as EventDef,
      {
        frameNum: 5,
        type: "serviceEvent",
        payload: { kind: "rearm", vehicleId: 10, vehicleName: "Hunter", unitName: "Gunner1", side: "WEST", count: 3, magazine: "30Rnd", x: 70, y: 80 },
      } as unknown as EventDef,
      {
        frameNum: 6,
        type: "serviceEvent",
        payload: { kind: "repair", vehicleId: -1, vehicleName: "Marshall", unitName: "", side: "", progress: 0.75, x: 71, y: 81 },
      } as unknown as EventDef,
      {
        frameNum: 7,
        type: "staticWeapon",
        payload: { action: "assembled", name: "Mortar", unitName: "MortarGuy", side: "WEST", x: 90, y: 100 },
      } as unknown as EventDef,
      {
        frameNum: 8,
        type: "staticWeapon",
        payload: { action: "disassembled", name: "HMG", unitName: "", side: "", x: 91, y: 101 },
      } as unknown as EventDef,
      {
        frameNum: 9,
        type: "terminalHackCanceled",
        unitName: "Hacker1",
      } as unknown as EventDef,
    ]);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Toggle all filter pills on
    fireEvent.click(screen.getByLabelText("Event filters"));
    for (const label of ["Explosions", "Service", "Static weapons", "Zeus"]) {
      const btn = screen.queryByText(label);
      if (btn) fireEvent.click(btn);
    }

    const input = screen.getByPlaceholderText("Search events...") as HTMLInputElement;
    for (const q of ["PingUnit", "SatchelCharge", "Hunter", "Mortar", "zzz"]) {
      fireEvent.input(input, { target: { value: q } });
    }
    fireEvent.input(input, { target: { value: "" } });

    const panEntity = vi.spyOn(engine, "panToEntity");
    const panPos = vi.spyOn(engine, "panToPosition");
    const rows = screen.getAllByRole("button").filter((b) => b.getAttribute("data-testid")?.startsWith("event-row-"));
    for (const row of rows) {
      fireEvent.click(row);
    }
    expect(panEntity.mock.calls.length + panPos.mock.calls.length).toBeGreaterThan(0);
    panEntity.mockRestore();
    panPos.mockRestore();
  });

  it("covers disconnected, VIRTUAL side, PlayerSnapshotEvent, hideFriendlyFire, faction filter variants, TerminalHack, and fallback GameEvent", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest(
      [
        unitDef({ id: 1, name: "Blue1", side: "WEST", endFrame: 20 }),
        unitDef({ id: 2, name: "Blue2", side: "WEST", endFrame: 20 }),
      ],
      [
        // Friendly fire & non-FF hits, missing victim/causer/weapon names
        hitEvent(1, 1, 2, "M4", 10),
        { type: "killed", frameNum: 2, victimId: 999, causedById: 998 } as unknown as EventDef,
        connectEvent(3, "disconnected", "Blue1"),
        capturedEvent(4, "VirtualCap", "flag", "VIRTUAL", [1, 2]),
        capturedEvent(5, "NoSideCap", "flag", ""),
        endMissionEvent(6, "WEST", "West Wins"),
        endMissionEvent(6, "", "Draw"),
        generalEvent(7, "Mission Note"),
        terminalHackEvent(8, "terminalHackStarted", "Hack1"),
        terminalHackEvent(9, "terminalHackCanceled", "Hack2"),
        { frameNum: 10, type: "zeusPing", payload: { curatorId: 1, name: "ZPWest", side: "WEST", x: 1, y: 2 } } as unknown as EventDef,
        { frameNum: 10, type: "zeusPing", payload: { curatorId: 1, name: "ZPNoSide", side: "", x: 1, y: 2 } } as unknown as EventDef,
        { frameNum: 11, type: "zeusModule", payload: { curatorId: 7, className: "ModC" } } as unknown as EventDef,
        { frameNum: 11, type: "zeusModule", payload: { curatorId: 8, displayName: "ModD" } } as unknown as EventDef,
        { frameNum: 12, type: "explosion", payload: { name: "BlastNoSide", side: "", radius: 5, x: 1, y: 2 } } as unknown as EventDef,
        { frameNum: 13, type: "serviceEvent", payload: { kind: "refuel", vehicleId: 1, vehicleName: "Truck", unitName: "Blue1", side: "WEST", from: 0.25, to: 1, x: 1, y: 2 } } as unknown as EventDef,
        { frameNum: 13, type: "serviceEvent", payload: { kind: "refuel", vehicleId: 1, vehicleName: "Truck2", unitName: "Blue1", side: "", from: 0, to: 0.5, x: 1, y: 2 } } as unknown as EventDef,
        { frameNum: 14, type: "staticWeapon", payload: { action: "assembled", name: "TOW", unitName: "Blue1", side: "WEST", x: 1, y: 2 } } as unknown as EventDef,
        { frameNum: 14, type: "staticWeapon", payload: { action: "assembled", name: "TOW2", unitName: "Blue1", side: "", x: 1, y: 2 } } as unknown as EventDef,
        {
          frameNum: 15,
          type: "radioTransmission",
          payload: { unitId: 999, radio: "PRC152", mod: "ACRE", type: "SW", channel: 1, additional: false, frequency: 100, code: "", action: "Start" },
        } as unknown as EventDef,
      ],
      20,
    ));

    // Unhandled custom GameEvent (hits fallback type/search/JSX)
    class UnknownGameEvent extends GameEvent {
      constructor(frameNum: number) { super(frameNum, "customUnknown", 9002); }
    }
    engine.eventManager.addEvent(new UnknownGameEvent(17));
    engine.seekTo(20);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    // Open filter popover, enable Hits/Connections/Explosions/Transmissions/Chat, toggle faction BLUFOR off & on, enable Hide friendly fire
    fireEvent.click(screen.getByLabelText("Event filters"));
    for (const label of ["Hits", "Connections", "Explosions", "Transmissions", "Chat", "BLUFOR"]) {
      fireEvent.click(screen.getByText(label));
    }
    fireEvent.click(screen.getByText("Hide friendly fire"));
    fireEvent.click(screen.getByText("BLUFOR"));

    const input = screen.getByPlaceholderText("Search events...") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "ModC" } });
    fireEvent.input(input, { target: { value: "Unit999Search" } });
    fireEvent.input(input, { target: { value: "" } });

    expect(screen.getByText(/started hacking/)).toBeTruthy();
    expect(screen.getByText(/canceled hack/)).toBeTruthy();
    expect(screen.getByText("Zeus 7")).toBeTruthy();
    expect(screen.getByText("Unit 999")).toBeTruthy();
    expect(screen.getByText("Event")).toBeTruthy();
    // Click unknown event row (falls through handleEventClick)
    fireEvent.click(screen.getByTestId("event-row-17"));
  });
});
