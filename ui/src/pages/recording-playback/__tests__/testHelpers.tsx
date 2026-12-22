/**
 * Shared test helpers for recording-playback component tests.
 */
import type { JSX } from "solid-js";
import { PlaybackEngine } from "../../../playback/engine";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { EngineProvider } from "../../../hooks/useEngine";
import { RendererProvider } from "../../../hooks/useRenderer";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { AuthProvider } from "../../../hooks/useAuth";
import type { Manifest, EntityDef, EventDef, ChunkData } from "../../../data/types";
import type { ApiClient } from "../../../data/apiClient";
import { ChunkManager } from "../../../data/chunkManager";

/** Exercise the real cache and load callbacks with synthetic decoded samples. */
export async function makeTestChunks(manifest: Manifest, data: ChunkData[]) {
  const chunks = new ChunkManager({
    decodeManifest: () => manifest,
    decodeChunk: buffer => data[new Uint8Array(buffer)[0]],
    decodePlayerSnapshots: () => [],
  }, {
    getManifest: async () => new ArrayBuffer(0),
    getChunk: async (_name: string, index: number) => Uint8Array.of(index).buffer,
  } as unknown as ApiClient);
  await chunks.loadManifest("synthetic");
  return chunks;
}

/** Create a PlaybackEngine backed by a MockRenderer. */
export function createTestEngine(): { engine: PlaybackEngine; renderer: MockRenderer } {
  const renderer = new MockRenderer();
  const engine = new PlaybackEngine(renderer);
  return { engine, renderer };
}

/** Wrapper component that provides Engine + Renderer + I18n context. */
export function TestProviders(props: {
  engine: PlaybackEngine;
  renderer: MockRenderer;
  children: JSX.Element;
}): JSX.Element {
  return (
    <I18nProvider locale="en">
      <CustomizeProvider>
        <AuthProvider>
          <EngineProvider engine={props.engine}>
            <RendererProvider renderer={props.renderer}>
              {props.children}
            </RendererProvider>
          </EngineProvider>
        </AuthProvider>
      </CustomizeProvider>
    </I18nProvider>
  );
}

/** Build a minimal entity definition for a unit. */
export function unitDef(overrides: Partial<EntityDef> = {}): EntityDef {
  return {
    id: 1,
    type: "man",
    name: "Rifleman",
    side: "WEST",
    groupName: "Alpha",
    isPlayer: true,
    startFrame: 0,
    endFrame: 100,
    role: "Rifleman",
    positions: [{ position: [100, 200], direction: 0, alive: 1 }],
    ...overrides,
  };
}

/** Build a minimal entity definition for a vehicle. */
export function vehicleDef(overrides: Partial<EntityDef> = {}): EntityDef {
  return {
    id: 50,
    type: "car",
    name: "HMMWV",
    side: "CIV",
    groupName: "",
    isPlayer: false,
    startFrame: 0,
    endFrame: 100,
    role: "",
    positions: [{ position: [300, 400], direction: 90, alive: 1 }],
    ...overrides,
  };
}

/** Build a manifest with the given entities and events. */
export function makeManifest(
  entities: EntityDef[],
  events: EventDef[] = [],
  endFrame = 99,
): Manifest {
  return {
    version: 1,
    worldName: "test_world",
    missionName: "test_mission",
    endFrame,
    chunkSize: 300,
    chunkCount: Math.ceil((endFrame + 1) / 300),
    captureDelayMs: 1000,
    entities,
    events,
    markers: [],
    times: [],
  };
}

/** Create a killed event definition. */
export function killedEvent(
  frameNum: number,
  victimId: number,
  causedById: number,
  weapon = "M4A1",
  distance = 100,
): EventDef {
  return {
    type: "killed",
    frameNum,
    victimId,
    causedById,
    weapon,
    distance,
  } as EventDef;
}

/** Create a hit event definition. */
export function hitEvent(
  frameNum: number,
  victimId: number,
  causedById: number,
  weapon = "M4A1",
  distance = 50,
): EventDef {
  return {
    type: "hit",
    frameNum,
    victimId,
    causedById,
    weapon,
    distance,
  } as EventDef;
}

/** Create a connected/disconnected event definition. */
export function connectEvent(
  frameNum: number,
  type: "connected" | "disconnected",
  unitName: string,
): EventDef {
  return { type, frameNum, unitName } as EventDef;
}

/** Create an endMission event definition. */
export function endMissionEvent(
  frameNum: number,
  side: string,
  message: string,
): EventDef {
  return { type: "endMission", frameNum, side, message } as EventDef;
}

/** Create a generalEvent definition. */
export function generalEvent(
  frameNum: number,
  message: string,
): EventDef {
  return { type: "generalEvent", frameNum, message } as EventDef;
}

/** Create a captured event definition. */
export function capturedEvent(
  frameNum: number,
  unitName: string,
  objectType: string,
): EventDef {
  return { type: "captured", frameNum, unitName, objectType } as EventDef;
}

/** Create a terminalHack event definition. */
export function terminalHackEvent(
  frameNum: number,
  type: "terminalHackStarted" | "terminalHackCanceled",
  unitName: string,
): EventDef {
  return { type, frameNum, unitName } as EventDef;
}
