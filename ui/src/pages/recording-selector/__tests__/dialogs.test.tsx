import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { I18nProvider } from "../../../hooks/useLocale";
import { EditModal, DeleteConfirm, UploadDialog } from "../dialogs";
import type { Recording } from "../../../data/types";

const mockRec: Recording = {
  id: "42",
  worldName: "Altis",
  missionName: "Op Thunder",
  missionDuration: 3600,
  date: "2000-01-01T01:01:01.000+09:00",
  tag: "TvT",
  storageFormat: "protobuf",
  conversionStatus: "completed",
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

// ─── EditModal ───

describe("EditModal", () => {
  it("renders with operation data", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();

    render(() => (
      <I18nProvider locale="en">
        <EditModal rec={mockRec} tags={[]} onClose={onClose} onSave={onSave} />
      </I18nProvider>
    ));

    expect(screen.getByText("Edit Recording")).not.toBeNull();
    expect(screen.getByText("#42")).not.toBeNull();
    expect(screen.getByText("Altis")).not.toBeNull();
    expect(screen.getByDisplayValue("Op Thunder")).not.toBeNull();
  });

  it("calls onClose when Cancel is clicked", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();

    render(() => (
      <I18nProvider locale="en">
        <EditModal rec={mockRec} tags={[]} onClose={onClose} onSave={onSave} />
      </I18nProvider>
    ));

    fireEvent.click(screen.getByText("Cancel"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onSave with updated data on form submit", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();

    const { container } = render(() => (
      <I18nProvider locale="en">
        <EditModal rec={mockRec} tags={[]} onClose={onClose} onSave={onSave} />
      </I18nProvider>
    ));

    const nameInput = screen.getByDisplayValue("Op Thunder");
    fireEvent.input(nameInput, { target: { value: "Op Lightning" } });

    fireEvent.submit(container.querySelector("form")!);

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("42", { missionName: "Op Lightning" });
  });

  it("shows tag input and allows free-form entry", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();

    const { container } = render(() => (
      <I18nProvider locale="en">
        <EditModal rec={mockRec} tags={["TvT", "COOP"]} onClose={onClose} onSave={onSave} />
      </I18nProvider>
    ));

    // Tag input should show current value
    const tagInput = screen.getByPlaceholderText("e.g. TvT, COOP, Zeus") as HTMLInputElement;
    expect(tagInput.value).toBe("TvT");

    // Type a custom tag
    fireEvent.input(tagInput, { target: { value: "CustomTag" } });

    // Submit and verify the new tag is sent
    fireEvent.submit(container.querySelector("form")!);
    expect(onSave).toHaveBeenCalledWith("42", { tag: "CustomTag" });

    // The server keeps a tag that is left out, so clearing one sends "".
    fireEvent.input(tagInput, { target: { value: "" } });
    fireEvent.submit(container.querySelector("form")!);
    expect(onSave).toHaveBeenLastCalledWith("42", { tag: "" });
  });

  it("sends a changed date as UTC and leaves an unchanged one out", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();

    const { container } = render(() => (
      <I18nProvider locale="en">
        <EditModal rec={mockRec} tags={[]} onClose={onClose} onSave={onSave} />
      </I18nProvider>
    ));

    fireEvent.submit(container.querySelector("form")!);
    expect(onSave).toHaveBeenCalledWith("42", {});

    const dateInput = container.querySelector("input[type='datetime-local']") as HTMLInputElement;
    fireEvent.input(dateInput, { target: { value: "2024-01-01T12:00:00" } });
    fireEvent.submit(container.querySelector("form")!);
    expect(onSave).toHaveBeenLastCalledWith("42", { date: new Date("2024-01-01T12:00:00").toISOString() });
  });
});

// ─── DeleteConfirm ───

describe("DeleteConfirm", () => {
  it("renders delete confirmation with operation name", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    render(() => (
      <I18nProvider locale="en">
        <DeleteConfirm rec={mockRec} onClose={onClose} onConfirm={onConfirm} />
      </I18nProvider>
    ));

    expect(screen.getAllByText("Delete Recording").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Op Thunder")).not.toBeNull();
  });

  it("shows warning text about permanent deletion", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    render(() => (
      <I18nProvider locale="en">
        <DeleteConfirm rec={mockRec} onClose={onClose} onConfirm={onConfirm} />
      </I18nProvider>
    ));

    expect(
      screen.getByText((content) => content.includes("cannot be undone")),
    ).not.toBeNull();
  });

  it("calls onConfirm with operation id when delete button clicked", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    render(() => (
      <I18nProvider locale="en">
        <DeleteConfirm rec={mockRec} onClose={onClose} onConfirm={onConfirm} />
      </I18nProvider>
    ));

    // The delete button contains both an icon and text "Delete Recording";
    // use getAllByText since the heading also says "Delete Recording".
    const deleteButtons = screen.getAllByText("Delete Recording");
    // The second match is the button (first is the heading title)
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("42");
  });

  it("calls onClose when Cancel clicked", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    render(() => (
      <I18nProvider locale="en">
        <DeleteConfirm rec={mockRec} onClose={onClose} onConfirm={onConfirm} />
      </I18nProvider>
    ));

    fireEvent.click(screen.getByText("Cancel"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on overlay click and ignores inner card click", () => {
    const onClose = vi.fn();
    const { container } = render(() => (
      <I18nProvider locale="en">
        <DeleteConfirm rec={mockRec} onClose={onClose} onConfirm={vi.fn()} />
      </I18nProvider>
    ));
    const overlay = container.firstElementChild as HTMLElement;
    fireEvent.click(overlay.firstElementChild!);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("EditModal additional branches", () => {
  it("handles missing tag, non-completed conversionStatus, date input, X close, and overlay click", () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    const recNoTag: Recording = { ...mockRec, tag: undefined, conversionStatus: "converting" };

    const { container } = render(() => (
      <I18nProvider locale="en">
        <EditModal rec={recNoTag} tags={[]} onClose={onClose} onSave={onSave} />
      </I18nProvider>
    ));
    expect(container.textContent).toContain("converting");

    const dtInput = container.querySelector("input[type='datetime-local']") as HTMLInputElement;
    fireEvent.input(dtInput, { target: { value: "2024-01-01T12:00:00" } });
    fireEvent.submit(container.querySelector("form")!);
    expect(onSave).toHaveBeenCalledWith("42", { date: new Date("2024-01-01T12:00:00").toISOString() });

    // Inner card click does not close; overlay and close X button do
    const overlay = container.firstElementChild as HTMLElement;
    fireEvent.click(overlay.firstElementChild!);
    expect(onClose).not.toHaveBeenCalled();

    const closeBtn = container.querySelector("[class*='dialogCloseBtn']") as HTMLElement;
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("UploadDialog branches", () => {
  it("handles drop, empty drop, pre-filled name, map/date inputs, overlay/close, and submit", () => {
    const onUpload = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(() => (
      <I18nProvider locale="en">
        <UploadDialog maps={["Altis"]} onUpload={onUpload} onCancel={onCancel} uploading={false} />
      </I18nProvider>
    ));

    // Drop empty ignores, dragOver/dragLeave update state
    const dropZone = screen.getByTestId("upload-drop-zone");
    fireEvent.dragOver(dropZone);
    fireEvent.dragLeave(dropZone);
    fireEvent.drop(dropZone, { dataTransfer: { files: [] } });

    // Click empty dropzone triggers fileInput click (note input.click bubbles to dropZone)
    const input = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const clickSpy = vi.spyOn(input, "click");
    fireEvent.click(dropZone);
    const clicksBeforeFile = clickSpy.mock.calls.length;
    expect(clicksBeforeFile).toBeGreaterThanOrEqual(1);

    // Fill name first so handleFile preserves existing name
    const nameInput = screen.getByPlaceholderText("e.g. MP_COOP_m05") as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: "Custom Name" } });
    const file = new File(["abc"], "mission.json.gz", { type: "application/gzip" });
    fireEvent.drop(dropZone, { dataTransfer: { files: [file] } });
    expect(nameInput.value).toBe("Custom Name");

    // Clicking dropzone when file is set does NOT click fileInput again
    fireEvent.click(dropZone);
    expect(clickSpy.mock.calls.length).toBe(clicksBeforeFile);

    // Map + cleared date -> localInputToIso returns undefined -> ?? ""
    const mapInput = screen.getByPlaceholderText("e.g. altis, tanoa, livonia") as HTMLInputElement;
    fireEvent.input(mapInput, { target: { value: "Altis" } });
    const dtInput = container.querySelector("input[type='datetime-local']") as HTMLInputElement;
    fireEvent.input(dtInput, { target: { value: "" } });

    fireEvent.click(screen.getByTestId("upload-submit"));
    expect(onUpload).toHaveBeenCalledWith({
      file,
      name: "Custom Name",
      map: "Altis",
      tag: "",
      date: "",
    });

    // Inner click stops propagation, overlay click & Cancel call onCancel
    const overlay = container.firstElementChild as HTMLElement;
    fireEvent.click(overlay.firstElementChild!);
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(overlay);
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
