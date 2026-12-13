/**
 * Resolves the mission display name from Arma 3 metadata.
 * Arma 3 sets `missionName` to the PBO/folder name while mission makers set
 * `briefingName` (Eden title or description.ext) and/or `onLoadName`
 * (description.ext). When `briefingName` is unset, Arma 3 defaults it to
 * `missionName`, so a distinct `briefingName` wins first, then `onLoadName`,
 * then `briefingName`, falling back to `missionName`.
 */
export function resolveMissionName(
  missionName?: string,
  briefingName?: string,
  onLoadName?: string,
): string {
  const pbo = missionName?.trim() ?? "";
  const briefing = briefingName?.trim() ?? "";
  const onLoad = onLoadName?.trim() ?? "";

  if (briefing !== "" && briefing !== pbo) {
    return briefing;
  }
  if (onLoad !== "") {
    return onLoad;
  }
  if (briefing !== "") {
    return briefing;
  }
  return pbo;
}

/**
 * Extracts `onLoadName` from a v2 manifest's `metadataJson` payload when present.
 */
export function extractV2OnLoadName(metadataJson?: Uint8Array): string | undefined {
  if (!metadataJson || metadataJson.length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(metadataJson)) as {
      Mission?: { OnLoadName?: unknown };
      mission?: { onLoadName?: unknown };
    };
    const raw = parsed.Mission?.OnLoadName ?? parsed.mission?.onLoadName;
    return typeof raw === "string" ? raw : undefined;
  } catch {
    return undefined;
  }
}
