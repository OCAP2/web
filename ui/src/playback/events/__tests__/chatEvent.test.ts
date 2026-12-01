import { describe, it, expect } from "vitest";
import { ChatEvent, LOGIN_MASK, redactLoginCommand } from "../chatEvent";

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
