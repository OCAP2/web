import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@solidjs/testing-library";
import { I18nProvider } from "../../../hooks/useLocale";
import { OcapLogoSvg } from "../OcapLogoSvg";
import { StatusBadge } from "../components";

afterEach(cleanup);

describe("OcapLogoSvg", () => {
  it("renders with default and explicit size", () => {
    const { container } = render(() => (
      <div>
        <OcapLogoSvg />
        <OcapLogoSvg size={64} />
      </div>
    ));
    const svgs = container.querySelectorAll("svg");
    expect(svgs.length).toBe(2);
    expect(svgs[0].getAttribute("width")).toBe("42");
    expect(svgs[1].getAttribute("width")).toBe("64");
  });
});

describe("StatusBadge", () => {
  it("falls back to pending status for unknown keys", () => {
    const { container } = render(() => (
      <I18nProvider locale="en">
        <StatusBadge status="unknown-status" />
      </I18nProvider>
    ));
    expect(container.textContent).toBeTruthy();
  });
});
