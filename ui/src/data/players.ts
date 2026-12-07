import type { PlayerRef } from "./types";

/**
 * One key per player, telling them apart the way the server does: by Steam UID
 * when they have one, otherwise by name in any case. Empty for neither.
 */
export function playerKey(player: PlayerRef): string {
  if (player.uid) return `uid:${player.uid}`;
  const name = player.name?.trim().toLowerCase();
  return name ? `name:${name}` : "";
}

/**
 * The link to a player's profile: by Steam UID when they have one, otherwise
 * by name.
 */
export function playerPath(player: PlayerRef): string {
  const params = new URLSearchParams(player.uid ? { uid: player.uid } : { name: player.name ?? "" });
  return `/players?${params}`;
}
