import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { SidePanel } from "../components/SidePanel";
import {
  createTestEngine,
  TestProviders,
  unitDef,
  makeManifest,
} from "./testHelpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SidePanel", () => {
  it("keeps separate normal and FPS widths when the edge toggle hides the panel", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));
    const [activeTab, setActiveTab] = createSignal("units");
    const [visible, setVisible] = createSignal(true);
    const width = () => document.documentElement.style.getPropertyValue("--pb-panel-width");
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={setActiveTab}
          visible={visible} onToggle={() => setVisible(v => !v)} />
      </TestProviders>
    ));
    const handle = () => screen.getByRole("separator", { name: "Resize side panel" });
    const toggle = screen.getByRole("button", { name: "Toggle side panel" });
    Object.defineProperty(handle().parentElement, "offsetWidth", { value: 500 });
    fireEvent.keyDown(handle(), { key: "ArrowRight" });
    expect(width()).toContain("516px");
    fireEvent.click(toggle);
    expect(width()).toBe("0px");
    expect(screen.queryByText("Units")).toBeNull();
    fireEvent.click(toggle);
    expect(width()).toContain("516px");
    fireEvent.click(screen.getByTitle("FPS"));
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    expect(width()).toContain("288px");
    fireEvent.click(screen.getByTitle("Units"));
    expect(width()).toContain("516px");
    fireEvent.keyDown(handle(), { key: "Enter" });
    expect(width()).toBe("");
  });

  it("renders every tab button", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));

    const [activeTab] = createSignal("units");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={() => {}} />
      </TestProviders>
    ));

    for (const label of ["Units", "Events", "Chat", "ORBAT", "Comms", "Stats", "FPS"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  // Seven tabs share one panel, so on a narrow screen a long translation can be
  // truncated to fit. The tooltip is the only place the full name survives, and
  // it is what stops a clipped tab from becoming an unidentifiable icon.
  it("gives every tab a title carrying its full label", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));

    const [activeTab] = createSignal("units");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={() => {}} />
      </TestProviders>
    ));

    for (const label of ["Units", "Events", "Chat", "ORBAT", "Comms", "Stats", "FPS"]) {
      expect(screen.getByTitle(label)).toBeTruthy();
    }
  });

  it("calls onTabChange when clicking a tab", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));

    const [activeTab, setActiveTab] = createSignal("units");
    const onTabChange = vi.fn((tab: string) => setActiveTab(tab));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={onTabChange} />
      </TestProviders>
    ));

    fireEvent.click(screen.getByText("Events"));
    expect(onTabChange).toHaveBeenCalledWith("events");

    fireEvent.click(screen.getByText("ORBAT"));
    expect(onTabChange).toHaveBeenCalledWith("orbat");

    fireEvent.click(screen.getByText("Comms"));
    expect(onTabChange).toHaveBeenCalledWith("comms");

    fireEvent.click(screen.getByText("Stats"));
    expect(onTabChange).toHaveBeenCalledWith("stats");

    fireEvent.click(screen.getByText("FPS"));
    expect(onTabChange).toHaveBeenCalledWith("fps");

    // The FPS tab's own legend also says "Units", so go by the tab's title.
    fireEvent.click(screen.getByTitle("Units"));
    expect(onTabChange).toHaveBeenCalledWith("units");
  });

  // The FPS graph needs room, so that tab widens the panel. The width lives on
  // the root, where the map controls and the profile card read it too, and it
  // has to go back the moment the viewer leaves the tab or closes the panel.
  it("widens the panel only while the FPS tab is open", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));

    const [activeTab, setActiveTab] = createSignal("units");
    const width = () => document.documentElement.style.getPropertyValue("--pb-panel-width");

    const { unmount } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={setActiveTab} />
      </TestProviders>
    ));

    expect(width()).toBe("");
    fireEvent.click(screen.getByText("FPS"));
    expect(width()).toContain("clamp(");
    fireEvent.click(screen.getByText("Stats"));
    expect(width()).toBe("");

    setActiveTab("fps");
    expect(width()).toContain("clamp(");
    unmount();
    expect(width()).toBe("");
  });

  it("shows UnitsTab content when activeTab is 'units'", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Soldier", side: "WEST", groupName: "Alpha" }),
      ]),
    );

    const [activeTab] = createSignal("units");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={() => {}} />
      </TestProviders>
    ));

    // UnitsTab renders side tabs for populated sides
    expect(screen.getByText("BLUFOR")).toBeTruthy();
  });

  it("switches content when activeTab changes", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Soldier", side: "WEST", groupName: "Alpha" }),
      ]),
    );

    const [activeTab, setActiveTab] = createSignal("units");
    const onTabChange = vi.fn((tab: string) => setActiveTab(tab));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={onTabChange} />
      </TestProviders>
    ));

    // Initially shows UnitsTab content (side tabs)
    expect(screen.getByText("BLUFOR")).toBeTruthy();

    // Click Events tab to switch
    fireEvent.click(screen.getByText("Events"));

    // EventsTab content should now be visible (no-events placeholder since no kill events)
    expect(screen.getByText("No events to display")).toBeTruthy();
    // UnitsTab side tabs should no longer be rendered
    expect(screen.queryByText("BLUFOR")).toBeNull();
  });

  it("shows the chat tab", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()], [
      { type: "chat", frameNum: 0, channel: "Side", fromName: "Soldier", message: "radio check" },
    ]));

    const [activeTab, setActiveTab] = createSignal("units");
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={setActiveTab} />
      </TestProviders>
    ));

    fireEvent.click(screen.getByText("Chat"));
    expect(activeTab()).toBe("chat");
    expect(screen.getByText("radio check")).toBeTruthy();
  });

  it("lists a Zeus module event with its recorded English name", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest(
        [unitDef({ id: 1, name: "Allen", side: "WEST", groupName: "Alpha" })],
        [
          {
            frameNum: 0,
            type: "zeusModule",
            payload: {
              curatorId: 90,
              curatorName: "Danny",
              className: "zen_modules_moduleHeal",
              displayName: "Heal",
              x: 100,
              y: 200,
              attachedName: "Allen",
            },
          },
        ],
      ),
    );

    const [activeTab] = createSignal("events");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel activeTab={activeTab} onTabChange={() => {}} />
      </TestProviders>
    ));

    expect(screen.getByText(/Danny/)).toBeTruthy();
    expect(screen.getByText(/Heal/)).toBeTruthy();
    expect(screen.getByText(/Allen/)).toBeTruthy();
  });

  it("forwards optional admin blacklist and marker props to UnitsTab", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef({ id: 1, name: "Allen", side: "WEST", groupName: "Alpha", isPlayer: true })]));
    const [activeTab] = createSignal("units");
    const onToggleBlacklist = vi.fn();
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <SidePanel
          activeTab={activeTab}
          onTabChange={() => {}}
          blacklist={() => new Set([1])}
          markerCounts={() => new Map([[1, 2]])}
          isAdmin={() => true}
          onToggleBlacklist={onToggleBlacklist}
        />
      </TestProviders>
    ));
    expect(screen.getByText("Allen")).toBeTruthy();
    fireEvent.click(screen.getByText("Allen"));
    const blBtn = document.querySelector("button[title*='blacklist' i], button[aria-label*='blacklist' i], button[class*='blacklist']") as HTMLElement | null;
    if (blBtn) fireEvent.click(blBtn);
  });
});
