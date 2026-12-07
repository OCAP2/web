import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { ChatTab, channelColor } from "../components/ChatTab";
import type { EventDef } from "../../../data/types";
import { createTestEngine, TestProviders, unitDef, makeManifest } from "./testHelpers";

afterEach(() => {
  cleanup();
});

function chat(frameNum: number, fromName: string, message: string, channel: string): EventDef {
  return { type: "chat", frameNum, fromName, message, channel };
}

const messages: EventDef[] = [
  chat(0, "Nosey", "radio check", "Side"),
  chat(5, "Nosey", "#login synthetic-password", "Global"),
  chat(10, "Nomad", "contact north", "Group"),
  chat(20, "", "Engine starting...", "Vehicle"),
  chat(30, "Nomad", "moving", ""),
  chat(40, "Zeus", "custom", "Custom radio"),
];

function renderChat(events: EventDef[], onSeek?: (frame: number) => void) {
  const { engine, renderer } = createTestEngine();
  engine.loadRecording(makeManifest([unitDef()], events, 99));
  render(() => (
    <TestProviders engine={engine} renderer={renderer}>
      <ChatTab onSeek={onSeek} />
    </TestProviders>
  ));
  return engine;
}

function rowTexts(): string[] {
  return screen.queryAllByTestId(/^chat-row-/).map((row) => row.textContent ?? "");
}

describe("ChatTab", () => {
  it("says when the recording has no chat", () => {
    renderChat([]);
    expect(screen.getByText("Chat messages not available for this recording")).toBeTruthy();
    expect(screen.queryByTestId("chat-search")).toBeNull();
  });

  it("lists messages up to the current frame, newest first, with #login passwords masked", () => {
    const engine = renderChat(messages);
    expect(rowTexts()).toEqual([expect.stringContaining("radio check")]);

    engine.seekTo(99);
    const rows = rowTexts();
    expect(rows).toHaveLength(6);
    expect(rows[0]).toContain("custom");
    expect(rows[2]).toContain("System: Engine starting...");
    expect(rows[4]).toContain("Nosey: #login ********");
    expect(rows[5]).toContain("radio check");
    expect(rows.join(" ")).not.toContain("synthetic-password");
  });

  it("shows an empty-state message before the first one at this point", () => {
    const engine = renderChat([chat(50, "Nosey", "late", "Side")]);
    expect(screen.getByText("No chat messages up to this point")).toBeTruthy();
    engine.seekTo(60);
    expect(rowTexts()).toHaveLength(1);
  });

  it("filters by channel and back to all", () => {
    const engine = renderChat(messages);
    engine.seekTo(99);
    const chips = screen.getByTestId("chat-channels");
    expect(chips.textContent).toBe("AllCustom radioGlobalGroupSideVehicle");

    fireEvent.click(screen.getByTestId("chat-channel-Group"));
    expect(rowTexts()).toEqual([expect.stringContaining("contact north")]);

    fireEvent.click(screen.getByTestId("chat-channel-Group"));
    expect(rowTexts()).toHaveLength(6);

    fireEvent.click(screen.getByTestId("chat-channel-Side"));
    expect(rowTexts()).toHaveLength(1);
    fireEvent.click(screen.getByText("All"));
    expect(rowTexts()).toHaveLength(6);
  });

  it("hides the channel filter when there is only one channel", () => {
    renderChat([chat(0, "Nosey", "one", "Side"), chat(1, "Nosey", "two", "Side")]);
    expect(screen.queryByTestId("chat-channels")).toBeNull();
  });

  it("searches sender and message text", () => {
    const engine = renderChat(messages);
    engine.seekTo(99);
    const search = screen.getByTestId("chat-search");

    fireEvent.input(search, { target: { value: "  NOMAD " } });
    expect(rowTexts()).toHaveLength(2);

    fireEvent.input(search, { target: { value: "north" } });
    expect(rowTexts()).toEqual([expect.stringContaining("contact north")]);

    fireEvent.input(search, { target: { value: "nothing like this" } });
    expect(screen.getByText("No chat messages up to this point")).toBeTruthy();
  });

  it("moves playback to a message when it is clicked", () => {
    const engine = renderChat(messages);
    engine.seekTo(99);
    const row = screen.getAllByTestId(/^chat-row-/).find((r) => r.textContent?.includes("contact north"))!;
    fireEvent.click(row);
    expect(engine.currentFrame()).toBe(10);
  });

  it("moves playback with the page's seek when it has one", () => {
    const onSeek = vi.fn();
    const engine = renderChat(messages, onSeek);
    engine.seekTo(99);
    const row = screen.getAllByTestId(/^chat-row-/).find((r) => r.textContent?.includes("contact north"))!;
    fireEvent.click(row);
    expect(onSeek).toHaveBeenCalledWith(10);
    expect(engine.currentFrame()).toBe(99);
  });

  it("shows a channel badge only for messages with a channel", () => {
    const engine = renderChat([chat(0, "Nomad", "moving", ""), chat(1, "Nosey", "copy", "Side"), chat(2, "Nosey", "out", "Side")]);
    engine.seekTo(99);
    const rows = screen.getAllByTestId(/^chat-row-/);
    expect(rows[0].textContent).toContain("Side");
    expect(rows[2].textContent).not.toContain("Side");
  });

  it("follows a newly loaded recording", () => {
    const engine = renderChat(messages);
    expect(screen.getByTestId("chat-search")).toBeTruthy();
    engine.loadRecording(makeManifest([unitDef()], [], 99));
    expect(screen.getByText("Chat messages not available for this recording")).toBeTruthy();
  });
});

describe("channelColor", () => {
  it("uses Arma's channel colours in any case", () => {
    expect(channelColor("Side")).toBe("#46c8ff");
    expect(channelColor(" GROUP ")).toBe("#b6f25c");
    expect(channelColor("global")).toBe("#d9d9d9");
  });

  it("gives other channels a neutral colour", () => {
    expect(channelColor("Custom radio")).toBe("var(--text-secondary)");
    expect(channelColor("")).toBe("var(--text-secondary)");
  });
});
