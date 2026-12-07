import { describe, it, expect } from "vitest";
import { playerKey, playerPath } from "../players";

describe("playerKey", () => {
  it("keys a player by Steam UID, whatever their name", () => {
    expect(playerKey({ uid: "76561190000000001", name: "Nosey" })).toBe("uid:76561190000000001");
    expect(playerKey({ uid: "76561190000000001" })).toBe(playerKey({ uid: "76561190000000001", name: "Ghost" }));
  });

  it("keys a player without a Steam UID by name in any case", () => {
    expect(playerKey({ name: "  NoSey " })).toBe("name:nosey");
    expect(playerKey({ uid: "", name: "Nosey" })).toBe("name:nosey");
  });

  it("tells a name that looks like a UID from that player", () => {
    expect(playerKey({ name: "76561190000000001" })).not.toBe(playerKey({ uid: "76561190000000001" }));
  });

  it("is empty for neither", () => {
    expect(playerKey({})).toBe("");
    expect(playerKey({ name: "   " })).toBe("");
  });
});

describe("playerPath", () => {
  it("links by Steam UID when there is one", () => {
    expect(playerPath({ uid: "76561190000000001", name: "Nosey" })).toBe("/players?uid=76561190000000001");
  });

  it("links by name otherwise, encoded", () => {
    expect(playerPath({ name: "Nosey #1" })).toBe("/players?name=Nosey+%231");
    expect(playerPath({})).toBe("/players?name=");
  });
});
