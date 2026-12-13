import type { ChunkData, EntityDef, EntityState } from "../data/types";

type ChunkEntity = Pick<EntityDef, "id" | "type" | "startFrame" | "endFrame">;

/** Native soldier samples can resume after the end of a historical stint. */
export function chunkStateAt(
  chunk: ChunkData | null,
  entity: ChunkEntity,
  frame: number,
  chunkStart: number,
  version: number,
): EntityState | undefined {
  const canResume = version >= 2 && entity.type === "man";
  if (frame < entity.startFrame || (frame > entity.endFrame && !canResume)) return;
  return chunk?.entities.get(entity.id)?.[frame - chunkStart];
}
