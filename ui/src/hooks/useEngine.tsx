import { createContext, createMemo, useContext } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import type { Side } from "../data/types";
import type { PlaybackEngine } from "../playback/engine";
import { HitKilledEvent } from "../playback/events/hitKilledEvent";

interface FactionPopulation {
  spawned: number;
  deaths: number;
  alive: number;
  dead: number;
}

interface FactionState {
  counts: Accessor<ReadonlyMap<Side, FactionPopulation>>;
  sideOverrides: Accessor<ReadonlyMap<number, Side>>;
}

const EngineContext = createContext<{
  engine: Accessor<PlaybackEngine>;
  factions: FactionState;
}>();

/**
 * Provider component that wraps children with PlaybackEngine context.
 */
export function EngineProvider(props: {
  engine: PlaybackEngine;
  children: JSX.Element;
}): JSX.Element {
  const engine = () => props.engine;
  const roster = createMemo(() => {
    const playback = engine();
    playback.recordingVersion();
    const units = playback.entityManager.getUnits();
    const deaths = new Map<number, HitKilledEvent>();
    for (const event of playback.eventManager.getAll()) {
      if (!(event instanceof HitKilledEvent) || event.type !== "killed") continue;
      const previous = deaths.get(event.victimId);
      if (!previous || event.frameNum < previous.frameNum) deaths.set(event.victimId, event);
    }
    // Dense recordings carry the complete history. Chunked samples are
    // indexed by the engine as they arrive, independently of the playhead.
    const bodies = new Map<number, { frame: number; side: Side }>();
    for (const unit of units) {
      if (deaths.has(unit.id) || !unit.positions) continue;
      const index = unit.positions.findIndex(state => state?.alive === 0);
      if (index >= 0) bodies.set(unit.id, { frame: unit.startFrame + index, side: unit.positions[index].side ?? unit.side });
    }
    return { units, deaths, bodies };
  });
  const frameFactions = createMemo(() => {
    const playback = engine();
    const counts = new Map<Side, FactionPopulation>();
    const sideOverrides = new Map<number, Side>();
    const frame = playback.currentFrame();
    const snapshots = playback.entitySnapshots();
    playback.eventReferencesVersion();
    const { units, deaths, bodies } = roster();
    const forSide = (side: Side) => {
      let population = counts.get(side);
      if (!population) {
        population = { spawned: 0, deaths: 0, alive: 0, dead: 0 };
        counts.set(side, population);
      }
      return population;
    };
    for (const entity of units) {
      const origin = forSide(entity.side);
      const snap = snapshots.get(entity.id);
      const death = deaths.get(entity.id);
      const body = bodies.get(entity.id) ?? playback.firstRecordedBody(entity.id);
      const died = death && death.frameNum <= frame;
      if (playback.recordedStart(entity) <= frame || died) origin.spawned++;
      if (died) forSide(death.victimSide ?? entity.side).deaths++;
      else if (body && body.frame <= frame) forSide(body.side).deaths++;
      if (!snap) continue;
      // A Zeus camera can take the host's display side, but the host already counts for that faction.
      const side = entity.type === "zeus" ? entity.side : (snap.side ?? entity.side);
      if (side !== entity.side) sideOverrides.set(entity.id, side);
      const population = forSide(side);
      if (snap.alive === 0) population.dead++;
      else population.alive++;
    }
    return { counts, sideOverrides };
  });
  // Avoid rewriting TopBar / side-tab DOM when faction counts did not change on a frame.
  const counts = createMemo(() => frameFactions().counts, new Map<Side, FactionPopulation>(), {
    equals(previous, next) {
      if (previous.size !== next.size) return false;
      for (const [side, prev] of previous) {
        const cur = next.get(side);
        if (
          !cur ||
          prev.alive !== cur.alive ||
          prev.dead !== cur.dead ||
          prev.deaths !== cur.deaths ||
          prev.spawned !== cur.spawned
        ) {
          return false;
        }
      }
      return true;
    },
  });
  // Position changes alone must not rebuild the grouped unit list.
  const sideOverrides = createMemo(() => frameFactions().sideOverrides, new Map<number, Side>(), {
    equals(previous, next) {
      if (previous.size !== next.size) return false;
      for (const [id, side] of previous) {
        if (next.get(id) !== side) return false;
      }
      return true;
    },
  });

  return (
    <EngineContext.Provider value={{ engine, factions: { counts, sideOverrides } }}>
      {props.children}
    </EngineContext.Provider>
  );
}

/**
 * Hook to access the PlaybackEngine from any component within the EngineProvider.
 * Throws a descriptive error if used outside the provider.
 */
export function useEngine(): PlaybackEngine {
  const ctx = useContext(EngineContext);
  if (!ctx) {
    throw new Error("useEngine must be used within an EngineProvider");
  }
  return ctx.engine();
}

export function useFactionPopulation(): FactionState {
  const ctx = useContext(EngineContext);
  if (!ctx) throw new Error("useFactionPopulation must be used within an EngineProvider");
  return ctx.factions;
}
