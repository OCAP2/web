import type { ChunkData, EntityState, EventDef, Manifest, Side } from "../data/types";
import { chunkStateAt } from "./chunkState";

export type KillState = Pick<EntityState, "crewIds" | "isInVehicle">;
type FactionEvent = Extract<EventDef, { type: "hit" | "killed" | "radioTransmission" }>;

/** Retain event-frame sides and vehicle occupancy from chunks that normal playback or analysis has loaded. */
export class EventSideIndex {
  private readonly byChunk = new Map<number, FactionEvent[]>();
  private readonly killedStates = new Map<number, Map<number, KillState>>();
  private readonly sampled = new Set<number>();
  private readonly killed = new Set<number>();
  private readonly earlierStarts = new Map<number, number>();
  private readonly bodies = new Map<number, { frame: number; side: Side }>();
  private readonly sides = new Map<number, Map<number, Side>>();
  private readonly entities: Map<number, Manifest["entities"][number]>;
  private readonly chunkSize: number;
  private readonly version: number;

  constructor(manifest: Manifest) {
    this.chunkSize = manifest.chunkSize || 300;
    this.version = manifest.version;
    this.entities = new Map(manifest.entities.map((entity) => [entity.id, entity]));
    for (const event of manifest.events) {
      if (event.type !== "hit" && event.type !== "killed" && event.type !== "radioTransmission") continue;
      const index = Math.floor(event.frameNum / this.chunkSize);
      if (index < 0 || index >= manifest.chunkCount) continue;
      if (event.type === "killed") this.killed.add(event.victimId);
      const events = this.byChunk.get(index) ?? [];
      events.push(event);
      this.byChunk.set(index, events);
    }
  }

  firstBody(id: number) { return this.bodies.get(id); }

  earlierStart(id: number) { return this.earlierStarts.get(id); }

  killedStateAt = (id: number, frame: number) => this.killedStates.get(frame)?.get(id);

  sideAt = (id: number, frame: number): Side | undefined => this.sides.get(frame)?.get(id);

  /** No network I/O. Once sampled, classification survives eviction and repeated seeks. */
  sample(index: number, chunk: ChunkData): boolean {
    if (this.sampled.has(index)) return false;
    this.sampled.add(index);

    // Chunks may arrive out of order. Keep the earliest recorded body even
    // after cleanup and cache eviction, without inferring death from absence.
    const start = index * this.chunkSize;
    let changed = false;
    for (const [id, states] of chunk.entities) {
      const entity = this.entities.get(id);
      if (entity?.type !== "man") continue;
      // Historical native manifests can give the reconnect frame as the start
      // of the entire life. A disconnect leaves a hole, not a soldier sample.
      const knownStart = this.earlierStarts.get(id) ?? entity.startFrame;
      if (this.version >= 2 && start < knownStart) {
        const first = states.findIndex(Boolean);
        if (first >= 0 && start + first < knownStart) {
          this.earlierStarts.set(id, start + first);
          changed = true;
        }
      }
      if (this.killed.has(id)) continue;
      const previous = this.bodies.get(id);
      if (previous && previous.frame <= start) continue;
      const offset = states.findIndex((state, i) =>
        state?.alive === 0 && !!chunkStateAt(chunk, entity, start + i, start, this.version),
      );
      if (offset < 0) continue;
      this.bodies.set(id, { frame: start + offset, side: states[offset].side ?? entity.side });
      changed = true;
    }

    const events = this.byChunk.get(index);
    if (!events) return changed;
    for (const event of events) {
      const atFrame = this.sides.get(event.frameNum) ?? new Map<number, Side>();
      const ids = event.type === "radioTransmission"
        ? [event.payload.unitId]
        : [event.victimId, event.causedById];
      for (const id of ids) {
        const entity = this.entities.get(id);
        if (!entity) continue;
        const state = chunkStateAt(chunk, entity, event.frameNum, index * this.chunkSize, this.version);
        if (state && event.type === "killed" && id === event.victimId) {
          const victims = this.killedStates.get(event.frameNum) ?? new Map<number, KillState>();
          victims.set(id, { crewIds: state.crewIds, isInVehicle: state.isInVehicle });
          this.killedStates.set(event.frameNum, victims);
        }
        const withinDeclaredBounds = event.frameNum >= entity.startFrame && event.frameNum <= entity.endFrame;
        if (state || withinDeclaredBounds) {
          atFrame.set(id, state?.side ?? entity.side);
        }
      }
      this.sides.set(event.frameNum, atFrame);
    }
    return true;
  }
}
