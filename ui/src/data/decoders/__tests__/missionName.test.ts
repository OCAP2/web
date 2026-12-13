import { describe, expect, it } from "vitest";
import { extractV2OnLoadName, resolveMissionName } from "../missionName";
import { ProtobufDecoderV2 } from "../protobufDecoderV2";
import { JsonDecoder } from "../jsonDecoder";
import { Manifest as PbManifest } from "../generated/v2/ocap_v2";

describe("resolveMissionName", () => {
  it("prefers a distinct briefingName over PBO missionName and onLoadName", () => {
    expect(resolveMissionName("op_alpha_v1", "Operation Alpha")).toBe("Operation Alpha");
    expect(resolveMissionName("op_alpha_v1", "Operation Alpha", "Operation Alpha Loading")).toBe("Operation Alpha");
  });

  it("uses onLoadName when briefingName is unset or defaults to PBO missionName", () => {
    expect(resolveMissionName("op_bravo_v1", "op_bravo_v1", "Operation Bravo")).toBe("Operation Bravo");
    expect(resolveMissionName("op_charlie_v1", "", "Operation Charlie")).toBe("Operation Charlie");
    expect(resolveMissionName("op_delta_v1", "   ", "  Operation Delta  ")).toBe("Operation Delta");
  });

  it("falls back to briefingName then PBO missionName", () => {
    expect(resolveMissionName("op_echo_v1", "op_echo_v1", "")).toBe("op_echo_v1");
    expect(resolveMissionName("op_foxtrot_v1", undefined, undefined)).toBe("op_foxtrot_v1");
    expect(resolveMissionName(undefined, "Operation Golf", undefined)).toBe("Operation Golf");
    expect(resolveMissionName(undefined, undefined, undefined)).toBe("");
  });
});

describe("extractV2OnLoadName", () => {
  const encode = (value: string) => new TextEncoder().encode(value);

  it("returns undefined for empty or invalid payloads", () => {
    expect(extractV2OnLoadName(undefined)).toBeUndefined();
    expect(extractV2OnLoadName(new Uint8Array())).toBeUndefined();
    expect(extractV2OnLoadName(encode("{bad-json"))).toBeUndefined();
    expect(extractV2OnLoadName(encode(`{"Mission":{"OnLoadName":123}}`))).toBeUndefined();
  });

  it("extracts PascalCase and camelCase onLoadName", () => {
    expect(extractV2OnLoadName(encode(`{"Mission":{"OnLoadName":"Operation Alpha"}}`))).toBe("Operation Alpha");
    expect(extractV2OnLoadName(encode(`{"mission":{"onLoadName":"Operation Bravo"}}`))).toBe("Operation Bravo");
  });
});

describe("decoder mission display name integration", () => {
  it("resolves briefingName and metadataJson onLoadName in ProtobufDecoderV2", () => {
    const decoder = new ProtobufDecoderV2();

    const withBriefing = PbManifest.encode(
      PbManifest.fromPartial({
        version: 2,
        world: { worldName: "Altis" },
        mission: { missionName: "op_alpha_v1", briefingName: "Operation Alpha" },
        frameCount: 10,
        chunkSize: 300,
        captureDelayMs: 1000,
        chunkCount: 1,
      }),
    ).finish();
    expect(decoder.decodeManifest(withBriefing.slice().buffer).missionName).toBe("Operation Alpha");

    const withOnLoad = PbManifest.encode(
      PbManifest.fromPartial({
        version: 2,
        world: { worldName: "Altis" },
        mission: { missionName: "op_bravo_v1", briefingName: "op_bravo_v1" },
        metadataJson: new TextEncoder().encode(`{"Mission":{"OnLoadName":"Operation Bravo"}}`),
        frameCount: 10,
        chunkSize: 300,
        captureDelayMs: 1000,
        chunkCount: 1,
      }),
    ).finish();
    expect(decoder.decodeManifest(withOnLoad.slice().buffer).missionName).toBe("Operation Bravo");
  });

  it("resolves briefingName and onLoadName in JsonDecoder", () => {
    const decoder = new JsonDecoder();
    const buf = new TextEncoder().encode(
      JSON.stringify({
        worldName: "altis",
        missionName: "op_charlie_v1",
        briefingName: "op_charlie_v1",
        onLoadName: "Operation Charlie",
        endFrame: 5,
        captureDelay: 1,
        entities: [],
        events: [],
      }),
    ).buffer;
    expect(decoder.decodeManifest(buf).missionName).toBe("Operation Charlie");
  });
});
