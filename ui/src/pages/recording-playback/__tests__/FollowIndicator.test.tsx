import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { FollowIndicator } from "../components/FollowIndicator";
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

describe("FollowIndicator", () => {
  it("is hidden when no follow target is set", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef()]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FollowIndicator />
      </TestProviders>
    ));

    expect(screen.queryByTestId("follow-indicator")).toBeNull();
  });

  it("shows chip with unit name when following", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef({ id: 1, name: "Rifleman" })]));
    engine.followEntity(1);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FollowIndicator />
      </TestProviders>
    ));

    expect(screen.queryByTestId("follow-indicator")).not.toBeNull();
    expect(screen.getByText("Rifleman")).toBeTruthy();
  });

  it("shows side-colored dot when snapshot has side", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([unitDef({ id: 1, name: "Grenadier", side: "WEST" })]),
    );
    engine.followEntity(1);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FollowIndicator />
      </TestProviders>
    ));

    // The dot is a span inside the chip with an inline background style
    const chip = screen.getByTestId("follow-indicator");
    const dot = chip.querySelector("span[style]");
    expect(dot).not.toBeNull();
    expect(dot!.getAttribute("style")).toContain("background");
  });

  it("close button calls unfollowEntity", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef({ id: 1, name: "Medic" })]));
    engine.followEntity(1);

    const unfollowSpy = vi.spyOn(engine, "unfollowEntity");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FollowIndicator />
      </TestProviders>
    ));

    const closeBtn = screen.getByLabelText("Stop following");
    fireEvent.click(closeBtn);

    expect(unfollowSpy).toHaveBeenCalledOnce();
  });

  it("hides when follow target is cleared", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef({ id: 1, name: "Sniper" })]));
    engine.followEntity(1);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FollowIndicator />
      </TestProviders>
    ));

    // Chip should be visible while following
    expect(screen.queryByTestId("follow-indicator")).not.toBeNull();

    // Clear the follow target
    engine.unfollowEntity();

    // Chip should disappear
    expect(screen.queryByTestId("follow-indicator")).toBeNull();
  });

  it("hides when follow target id does not match any entity and falls back to entity name/null side when outside entity frame range", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "Sniper" }),
        unitDef({ id: 2, name: "LateUnit", startFrame: 50, endFrame: 80 }),
      ]),
    );
    engine.followEntity(999);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FollowIndicator />
      </TestProviders>
    ));

    expect(screen.queryByTestId("follow-indicator")).toBeNull();

    engine.followEntity(2);
    expect(screen.getByTestId("follow-indicator").textContent).toContain("LateUnit");
  });
});
