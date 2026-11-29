import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@solidjs/testing-library";
import { createTestEngine, TestProviders } from "./testHelpers";
import {
  formatSigned,
  GearDiffView,
  MedicalDiffView,
  StaminaDiffView,
  RadioDiffView,
  DiffEmpty,
} from "../components/PlayerProfileDiff";
import type { GearDiff, MedicalDiff, RadioDiff } from "../profileDiff";

afterEach(cleanup);

describe("PlayerProfileDiff branch coverage", () => {
  it("covers all formatField, itemLabel, EquippedLine, WeaponDiff, GearDiffView, and RadioDiffView branches", () => {
    const gearDiff: GearDiff = {
      net: [
        { polarity: "added", class: "mag_a", name: "Mag A", fromCount: 0, toCount: 2, toRounds: 30 },
        { polarity: "removed", class: "mag_r", name: "Mag R", fromCount: 1, toCount: 0, fromRounds: 15 },
        { polarity: "changed", class: "bandage", name: "Bandage", fromCount: 1, toCount: 3 },
        {
          polarity: "changed",
          class: "mag_c1",
          name: "Mag SameRds",
          fromCount: 1,
          toCount: 2,
          fromRounds: 20,
          toRounds: 20,
        },
        {
          polarity: "changed",
          class: "mag_c2",
          name: "Mag UndefRds",
          fromCount: 1,
          toCount: 2,
          fromRounds: undefined,
          toRounds: 10,
        },
        {
          polarity: "changed",
          class: "mag_c3",
          name: "Mag ToUndef",
          fromCount: 2,
          toCount: 1,
          fromRounds: 10,
          toRounds: undefined,
        },
      ],
      moved: [
        { class: "gren", name: "Grenade", count: 1, from: "uniform", to: "vest" },
        { class: "smoke", name: "Smoke", count: 2, from: "vest", to: "backpack" },
      ],
      equipped: [
        { polarity: "added", slotKey: "profile_head", fromName: "", toName: "Helmet" },
        { polarity: "removed", slotKey: "profile_face", fromName: "Goggles", toName: "" },
        { polarity: "changed", slotKey: "profile_uniform", fromName: "U1", toName: "U2" },
      ],
      weapons: [
        { polarity: "added", slot: "primary", fromName: "", toName: "MX", attachments: [] },
        { polarity: "removed", slot: "handgun", fromName: "P07", toName: "", attachments: [] },
        {
          polarity: "changed",
          slot: "launcher",
          fromName: "",
          toName: "",
          attachments: [{ polarity: "added", class: "att", name: "Att", fromCount: 0, toCount: 1 }],
        },
        { polarity: "changed", slot: "secondary", fromName: "NLAW", toName: "", attachments: [] },
      ],
      locations: [
        { location: "loaded", items: [] }, // skipped when !container && !items.length (line 220)
        {
          location: "uniform",
          container: { polarity: "added", slotKey: "profile_uniform", fromName: "", toName: "NewUni" },
          items: [],
        },
        {
          location: "vest",
          container: { polarity: "removed", slotKey: "profile_vest", fromName: "OldVest", toName: "" },
          items: [{ polarity: "added", class: "map", name: "Map", fromCount: 0, toCount: 1 }],
        },
      ],
    };

    const medDiff: MedicalDiff = {
      fields: [
        { labelKey: "profile_blood", kind: "number", from: "not-a-num", to: 5.5, digits: 1, suffix: " L" },
        { labelKey: "profile_heart_rate", kind: "number", from: 70, to: 80 },
        { labelKey: "profile_pain", kind: "percent", from: "bad", to: 0.5 },
        { labelKey: "profile_blood_pressure", kind: "bp", from: "bad", to: ["bad", 120] },
        { labelKey: "profile_blood_pressure", kind: "bp", from: [0, 0], to: [80, 120] },
        { labelKey: "profile_hemorrhage", kind: "hemorrhage", from: 1, to: 99 },
        { labelKey: "profile_stance", kind: "stance", from: 1, to: 99 },
        { labelKey: "profile_radio_active", kind: "bool", from: true, to: false },
        { labelKey: "profile_radio_additional", kind: "bool", from: false, to: "weird" },
        { labelKey: "profile_diff_code", kind: "text", from: "A", to: "B" },
      ],
      bodyParts: [
        {
          part: "head",
          damage: { labelKey: "profile_dmg", kind: "percent", from: 0, to: 0.4 },
          items: [{ polarity: "added", class: "w1", name: "Abrasion", fromCount: 0, toCount: 1 }],
        },
        { part: "unknown_part", items: [] },
      ],
      treatments: [{ polarity: "added", class: "morph", name: "Morphine", fromCount: 0, toCount: 1 }],
      activity: [{ time: "10:00", text: "Bandaged" }],
      quickView: [{ time: "10:01", text: "Stable" }],
    };

    const radioDiff: RadioDiff = {
      radios: [{ polarity: "changed", name: "PRC-152", fields: [] }],
    };

    const { engine, renderer } = createTestEngine();
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <GearDiffView diff={gearDiff} />
        <MedicalDiffView diff={medDiff} />
        <StaminaDiffView fields={medDiff.fields} />
        <RadioDiffView diff={radioDiff} />
        <DiffEmpty sameFrame={true} />
        <DiffEmpty sameFrame={false} />
      </TestProviders>
    ));

    expect(formatSigned(0)).toBe("0");
    expect(formatSigned(1.25, 1)).toBe("+1.3");
    expect(formatSigned(-3)).toBe("−3");
    expect(screen.getByText(/Mag SameRds/)).toBeTruthy();
    expect(screen.getByText(/Mag UndefRds/)).toBeTruthy();
    expect(screen.getByText(/Helmet/)).toBeTruthy();
    expect(screen.getByText(/PRC-152/)).toBeTruthy();
  });
});
