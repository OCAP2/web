import { describe, it, expect } from "vitest";
import { ChatEvent, LOGIN_MASK, redactLoginCommand } from "../chatEvent";

// Whitespace beyond ASCII, built from code points so the source stays plain.
const NBSP = String.fromCharCode(0xa0);
const NEL = String.fromCharCode(0x85);
const BOM = String.fromCharCode(0xfeff);
const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

describe("redactLoginCommand", () => {
  it.each([
    ["#login synthetic-password", "#login ********"],
    ["  #LOGIN synthetic-password ", "#LOGIN ********"],
    ["#Login\tsynthetic password with spaces", "#Login ********"],
    ["#loginsynthetic", "#login ********"],
    ["#login ********", "#login ********"],
  ])("masks the password in %j", (message, masked) => {
    expect(redactLoginCommand(message)).toBe(masked);
  });

  it.each([
    ["#login", "#login"],
    [" #login   ", "#login"],
  ])("keeps a bare %j, which has no password", (message, kept) => {
    expect(redactLoginCommand(message)).toBe(kept);
  });

  it.each(["#logout", "#log", "say #login later", "", "  moving up  "])("leaves %j unchanged", (message) => {
    expect(redactLoginCommand(message)).toBe(message);
  });

  it("skips the Unicode whitespace the server and the addon skip", () => {
    expect(redactLoginCommand(`${NBSP}#login synthetic-password`)).toBe("#login ********");
    expect(redactLoginCommand(`${BOM}${IDEOGRAPHIC_SPACE}${NEL}#LOGIN synthetic-password${NEL}`)).toBe("#LOGIN ********");
    expect(redactLoginCommand(`#login${NBSP}synthetic-password`)).toBe("#login ********");
    expect(redactLoginCommand(`#login${NBSP}${NEL}`)).toBe("#login");
    expect(redactLoginCommand(`${NBSP}say #login later`)).toBe(`${NBSP}say #login later`);
  });

  it("does not count a zero-width space as whitespace, as the server does not", () => {
    expect(redactLoginCommand(`${ZERO_WIDTH_SPACE}#login text`)).toBe(`${ZERO_WIDTH_SPACE}#login text`);
  });

  it("uses a fixed mask, whatever the password's length", () => {
    expect(redactLoginCommand("#login a")).toBe(redactLoginCommand("#login a-much-longer-password"));
    expect(LOGIN_MASK).toBe("********");
  });
});

describe("ChatEvent", () => {
  it("keeps the message fields", () => {
    const event = new ChatEvent(4, 9, "Side", "Nosey", "moving up");
    expect(event).toMatchObject({ frameNum: 4, id: 9, type: "chat", channel: "Side", fromName: "Nosey", message: "moving up" });
  });
});
