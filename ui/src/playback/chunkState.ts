import type { ChunkData, EntityDef, EntityState } from "../data/types";

type ChunkEntity = Pick<EntityDef, "id" | "type" | "startFrame" | "endFrame">;

/** Native soldier samples can resume outside stale historical manifest bounds. */
export function chunkStateAt(
  chunk: ChunkData | null,
  entity: ChunkEntity,
  frame: number,
  chunkStart: number,
  version: number,
): EntityState | undefined {
  const trustsNativeSamples = version >= 2 && entity.type === "man";
  if (!trustsNativeSamples && (frame < entity.startFrame || frame > entity.endFrame)) return;
  return chunk?.entities.get(entity.id)?.[frame - chunkStart];
}
