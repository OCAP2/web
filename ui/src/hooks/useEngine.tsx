import { createContext, createMemo, useContext } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import type { Side } from "../data/types";
import type { PlaybackEngine } from "../playback/engine";
import { Unit } from "../playback/entities/unit";

interface FactionPopulation {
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
  const recordedSides = createMemo(() => {
    const playback = engine();
    playback.recordingVersion();
    return new Set(playback.entityManager.getUnits().map((unit) => unit.side));
  });
  const frameFactions = createMemo(() => {
    const playback = engine();
    const counts = new Map<Side, FactionPopulation>();
    const sideOverrides = new Map<number, Side>();
    for (const side of recordedSides()) counts.set(side, { alive: 0, dead: 0 });
    for (const snap of playback.entitySnapshots().values()) {
      const entity = playback.entityManager.getEntity(snap.id);
      if (!(entity instanceof Unit)) continue;
      // A Zeus camera can take the host's display side, but the host already counts for that faction.
      const side = entity.type === "zeus" ? entity.side : (snap.side ?? entity.side);
      if (side !== entity.side) sideOverrides.set(entity.id, side);
      const population = counts.get(side) ?? { alive: 0, dead: 0 };
      if (snap.alive === 0) population.dead++;
      else population.alive++;
      counts.set(side, population);
    }
    return { counts, sideOverrides };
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
    <EngineContext.Provider value={{ engine, factions: { counts: () => frameFactions().counts, sideOverrides } }}>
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
