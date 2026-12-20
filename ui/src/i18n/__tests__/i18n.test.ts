/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach, vi } from "vitest";
import { createRoot } from "solid-js";
import { detectLocale, createI18n } from "../i18n";
import type { Locale } from "../i18n";
import { translations } from "../locales";

describe("detectLocale", () => {
  const originalNavigator = globalThis.navigator;

  function mockLanguage(lang: string) {
    Object.defineProperty(globalThis, "navigator", {
      value: { language: lang },
      writable: true,
      configurable: true,
    });
  }

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      writable: true,
      configurable: true,
    });
  });

  it("returns 'en' for English browser", () => {
    mockLanguage("en-US");
    expect(detectLocale()).toBe("en");
  });

  it("returns 'ru' for Russian browser", () => {
    mockLanguage("ru-RU");
    expect(detectLocale()).toBe("ru");
  });

  it("returns 'de' for German browser", () => {
    mockLanguage("de-DE");
    expect(detectLocale()).toBe("de");
  });

  it("returns 'cs' for Czech browser", () => {
    mockLanguage("cs");
    expect(detectLocale()).toBe("cs");
  });

  it("returns 'it' for Italian browser", () => {
    mockLanguage("it-IT");
    expect(detectLocale()).toBe("it");
  });

  it("falls back to 'en' for unsupported language", () => {
    mockLanguage("ja-JP");
    expect(detectLocale()).toBe("en");
  });

  it("falls back to 'en' for empty language", () => {
    mockLanguage("");
    expect(detectLocale()).toBe("en");
  });
});

describe("createI18n", () => {
  it("initializes with the provided locale", () => {
    createRoot((dispose) => {
      const i18n = createI18n("de");
      expect(i18n.locale()).toBe("de");
      dispose();
    });
  });

  it("t() returns correct string for English", () => {
    createRoot((dispose) => {
      const i18n = createI18n("en");
      expect(i18n.t("players")).toBe("Players");
      expect(i18n.t("events")).toBe("Events");
      expect(i18n.t("loading")).toBe("Loading...");
      dispose();
    });
  });

  it("t() returns correct string for Russian", () => {
    createRoot((dispose) => {
      const i18n = createI18n("ru");
      expect(i18n.t("players")).toBe("Игроки");
      expect(i18n.t("events")).toBe("События");
      dispose();
    });
  });

  it("t() returns correct string for German", () => {
    createRoot((dispose) => {
      const i18n = createI18n("de");
      expect(i18n.t("players")).toBe("Spieler");
      expect(i18n.t("close")).toBe("Schließen");
      dispose();
    });
  });

  it("t() returns correct string for Czech", () => {
    createRoot((dispose) => {
      const i18n = createI18n("cs");
      expect(i18n.t("players")).toBe("Hráči");
      expect(i18n.t("loading")).toBe("Načítání...");
      dispose();
    });
  });

  it("t() returns correct string for Italian", () => {
    createRoot((dispose) => {
      const i18n = createI18n("it");
      expect(i18n.t("players")).toBe("Giocatori");
      expect(i18n.t("close")).toBe("Chiudi");
      dispose();
    });
  });

  it("t() returns key itself for missing key", () => {
    createRoot((dispose) => {
      const i18n = createI18n("en");
      expect(i18n.t("nonexistent_key")).toBe("nonexistent_key");
      expect(i18n.t("another_missing")).toBe("another_missing");
      dispose();
    });
  });

  it("t() interpolates named placeholders", () => {
    createRoot((dispose) => {
      const i18n = createI18n("en");
      expect(i18n.t("profile_title", { name: "Rifleman" })).toBe("Rifleman profile");
      expect(i18n.t("profile_first_at", { label: "gear snapshot", frame: 50 })).toBe(
        "First gear snapshot is at frame 50. Scrub forward to see it.",
      );
      dispose();
    });
  });

  it("t() works with hyphenated keys", () => {
    createRoot((dispose) => {
      const i18n = createI18n("en");
      expect(i18n.t("play-pause")).toBe("Play/pause: space");
      expect(i18n.t("version-server")).toBe("Server version: ");
      expect(i18n.t("event_dis-connected")).toBe("Connects / Disconnects");
      dispose();
    });
  });

  it("setLocale switches language", () => {
    createRoot((dispose) => {
      const i18n = createI18n("en");
      expect(i18n.t("players")).toBe("Players");

      i18n.setLocale("ru");
      expect(i18n.locale()).toBe("ru");
      expect(i18n.t("players")).toBe("Игроки");

      i18n.setLocale("de");
      expect(i18n.locale()).toBe("de");
      expect(i18n.t("players")).toBe("Spieler");

      dispose();
    });
  });

  it("setLocale updates t() reactively", () => {
    createRoot((dispose) => {
      const i18n = createI18n("en");
      expect(i18n.t("close")).toBe("Close");

      i18n.setLocale("it");
      expect(i18n.t("close")).toBe("Chiudi");

      i18n.setLocale("cs");
      expect(i18n.t("close")).toBe("Zavřít");

      dispose();
    });
  });
});

describe("translations completeness", () => {
  const locales: Locale[] = ["en", "ru", "de", "cs", "it", "fr", "fi", "uk"];

  it("every key has all 8 locale entries", () => {
    for (const [key, entry] of Object.entries(translations)) {
      for (const locale of locales) {
        expect(
          entry[locale],
          `Missing locale '${locale}' for key '${key}'`,
        ).toBeDefined();
        expect(
          typeof entry[locale],
          `Translation for '${key}' in '${locale}' should be a string`,
        ).toBe("string");
      }
    }
  });

  it("has at least 50 translation keys (original has 58)", () => {
    const keyCount = Object.keys(translations).length;
    expect(keyCount).toBeGreaterThanOrEqual(50);
  });
});

it("uses the stored locale before browser detection", () => {
  localStorage.setItem("current_lang", "de");
  expect(detectLocale()).toBe("de");
});

it("falls back to English without storage or navigator and still changes locale", () => {
  vi.stubGlobal("localStorage", undefined);
  vi.stubGlobal("navigator", undefined);
  try {
    const i18n = createI18n();
    expect(i18n.locale()).toBe("en");
    i18n.setLocale("de");
    expect(i18n.locale()).toBe("de");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("falls back through partial translations and preserves missing placeholders", () => {
  translations.test_fallback = { en: "{name} is on {side}" } as typeof translations[string];
  translations.test_no_english = {} as typeof translations[string];
  try {
    const i18n = createI18n("de");
    expect(i18n.t("test_fallback", { name: "Alex" })).toBe("Alex is on {side}");
    expect(i18n.t("test_no_english")).toBe("test_no_english");
  } finally {
    delete translations.test_fallback;
    delete translations.test_no_english;
  }
});

// t() falls back to the key itself, so a missing translation shows as its name.
it("translates every key the source names", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const missing = readdirSync(src, { recursive: true, encoding: "utf-8" })
    .filter((file) => /\.tsx?$/.test(file) && !/__tests__/.test(file))
    .flatMap((file) => Array.from(
      readFileSync(join(src, file), "utf-8").matchAll(/\bt\(\s*"([^"]+)"/g),
      ([, key]) => key,
    ).filter((key) => !(key in translations)).map((key) => `${file}: ${key}`));
  expect(missing).toEqual([]);
});
