import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Accessor } from "solid-js";
import type {
  MarkerHandle,
  LineHandle,
  CrewInfo,
  CrewMemberInfo,
  BriefingMarkerHandle,
  LaserOverlay,
} from "../../renderers/renderer.types";
import { resolveVehicleCrewRole, sortCrewMembers } from "../../renderers/vehicleCrewRole";
import type { EntitySnapshot } from "../../playback/types";
import { formatLaserLabel } from "../../data/lasers";
import { SIDE_COLORS_BRIGHT, SIDE_COLORS_DARK } from "../../config/sideColors";
import type { PlaybackEngine } from "../../playback/engine";
import type { MarkerManager } from "../../playback/markerManager";
import { Vehicle } from "../../playback/entities/vehicle";
import { Unit } from "../../playback/entities/unit";
import { HitKilledEvent } from "../../playback/events/hitKilledEvent";
import {
  groupZeusPings,
  groupZeusModules,
  zeusPingAlpha,
  zeusPingLifetimeFrames,
  zeusModuleAlpha,
  zeusModuleFadeFrames,
  zeusModuleLifetimeFrames,
  type ZeusPingGroup,
  type ZeusModuleGroup,
} from "../../playback/zeus";
import {
  explosionAlpha,
  explosionColor,
  explosionLifetimeFrames,
  explosionOuterAlpha,
} from "../../playback/explosions";
import {
  activeWeaponFromInventory,
  ballisticFlightTime,
  hasTrajectoryMetadata,
  parseCombatWeaponText,
  resolveShotBallistics,
} from "../../playback/ballistics";
import {
  binDeathSites,
  buildDeathSites,
  busiestCell,
  deathBlobAlpha,
  deathBlobRadius,
  type DeathSite,
} from "../../playback/deathHeatmap";
import {
  fallbackRange,
  matchTransmissionRadio,
  pairTransmissions,
  reachability,
  transmissionsAtFrame,
} from "../../playback/comms";
import { loadWorldDem, type DemGrid } from "../../playback/radioRange/demGrid";
import { FRAME_FOREVER, type InventorySnapshot, type RadioSnapshot, type StaminaSnapshot } from "../../data/types";
import type { ArmaCoord } from "../../utils/coordinates";
import { formatTime, type TimeMode } from "../../playback/time";
import type { Side } from "../../data/types";
import type { MapRenderer } from "../../renderers/renderer.interface";
import { isLauncherWeapon, resolveSoldierKit, resolveStaminaStance } from "../../renderers/cesium/soldierKit";
import { leftPanelVisible, activeSide } from "./shortcuts";
import {
  DEATH_HEATMAP_CELL_M,
  TRAIL_SAMPLES,
  TRAIL_SECONDS,
  constructionLabelsVisible,
  deathHeatmapVisible,
  explosionsVisible,
  lasersVisible,
  trailMode,
  trajectoryMode,
  transmissionsVisible,
} from "./viewOptions";

/**
 * Build structured crew info for a vehicle.
 * The renderer decides how to format this for display.
 */
function getCrewInfo(
  vehicle: Vehicle,
  entityManager: PlaybackEngine["entityManager"],
  snapshots: Map<number, EntitySnapshot>,
): CrewInfo {
  const members: CrewMemberInfo[] = [];
  let hasAnyRole = false;
  for (const id of vehicle.crew) {
    const member = entityManager.getEntity(id);
    if (member instanceof Unit && member.isPlayer) {
      const name = member.name || `Unit ${id}`;
      const snap = snapshots.get(id);
      const role = resolveVehicleCrewRole(
        snap?.vehicleRole,
        snap?.role,
        member.role,
      );
      if (role) hasAnyRole = true;
      members.push(role ? { name, role } : { name });
    }
  }
  if (hasAnyRole) {
    const sorted = sortCrewMembers(members);
    return {
      count: vehicle.crew.length,
      names: sorted.map((m) => m.name),
      members: sorted,
    };
  }
  return {
    count: vehicle.crew.length,
    names: members.map((m) => m.name),
  };
}

/** Marker colour for a ping, as the bare hex the marker image route expects. */
function pingColor(side: string): string {
  const color = SIDE_COLORS_BRIGHT[side as Side] ?? "#ffcc00";
  return color.replace("#", "");
}

/**
 * The text drawn beside a ping icon: one `[Zeus ping] - Name - Time` line per
 * ping, newest first, so repeat pings from the same player are distinguishable
 * at a glance. The name is always shown so a ping is attributable on its own.
 */
function pingLabel(
  group: ZeusPingGroup,
  format: (frame: number) => string,
): string {
  const name = group.name || `Unit ${group.unitId}`;
  return group.frames
    .map((frame) => `[Zeus ping] - ${name} - ${format(frame)}`)
    .join("\n");
}

function moduleColor(): string {
  return SIDE_COLORS_BRIGHT.VIRTUAL.replace("#", "");
}

/**
 * Text beside a module icon. The display name is the English string recorded
 * in the event — do not translate it.
 */
function moduleLabel(
  group: ZeusModuleGroup,
  format: (frame: number) => string,
): string {
  const zeus = group.curatorName || `Zeus ${group.curatorId}`;
  const target = group.attachedName ? ` - ${group.attachedName}` : "";
  return group.frames
    .map((frame) => `[Zeus module] - ${zeus} - ${group.displayName}${target} - ${format(frame)}`)
    .join("\n");
}

interface PingRender {
  icon: BriefingMarkerHandle;
  label: BriefingMarkerHandle;
  labelText: string;
}

interface BlastRender {
  circle: BriefingMarkerHandle;
  outerCircle?: BriefingMarkerHandle;
  position: [number, number];
  frameNum: number;
}

interface InFlightShot {
  from: ArmaCoord;
  to: ArmaCoord;
  color: string;
  speedMps: number;
  airFriction: number;
  launchOffsetSec: number;
  flightTimeSec: number;
  originFrame: number;
}

/**
 * Syncs engine snapshots to renderer markers, updates briefing markers
 * per frame, and keeps the CSS left-offset in sync with panel visibility.
 */
export function useRenderBridge(
  engine: PlaybackEngine,
  renderer: MapRenderer,
  markerManager: MarkerManager,
  timeMode: Accessor<TimeMode> = () => "elapsed",
): void {
  const markerHandles = new Map<number, MarkerHandle>();
  let firelineHandles: LineHandle[] = [];
  let inFlightShots: InFlightShot[] = [];
  let lastShotFrame = -1;
  let lastShotRecordingVersion = -1;
  const requestedSnapshotUnits = new Set<number>();

  // Entity snapshot → marker sync
  createEffect(() => {
    const snapshots = engine.entitySnapshots();
    const frame = engine.currentFrame();
    const recVersion = engine.recordingVersion();
    const mode = trajectoryMode();
    const captureDelayMs = engine.captureDelayMs();
    const catalog = engine.getMunitionsCatalog();
    const useAdvanced =
      !!renderer.supportsAnimatedLines &&
      mode === "advanced" &&
      hasTrajectoryMetadata(captureDelayMs, catalog);
    const captureDelaySec = captureDelayMs > 0 ? captureDelayMs / 1000 : 1;
    const in3D = Boolean(renderer.is3DMode?.());
    if (useAdvanced || in3D) {
      // Re-run when on-demand player inventory/radio/stamina sidecars finish loading.
      engine.playerSnapshotsVersion();
    }

    // Build sets of hit victims and same-frame combat weapon names (lazily allocated).
    // The canvas layer handles the visual duration (wall-clock fade-out).
    let hitEntityIds: Set<number> | null = null;
    let combatWeaponByCauser: Map<number, string> | null = null;
    for (const ev of engine.eventManager.getEventsAtFrame(frame)) {
      if (ev instanceof HitKilledEvent) {
        if (ev.type === "hit") {
          if (!hitEntityIds) hitEntityIds = new Set();
          hitEntityIds.add(ev.victimId);
        }
        if (useAdvanced && ev.weapon && !combatWeaponByCauser?.has(ev.causedById)) {
          if (!combatWeaponByCauser) combatWeaponByCauser = new Map();
          combatWeaponByCauser.set(ev.causedById, ev.weapon);
        }
      }
    }

    for (const handle of firelineHandles) {
      renderer.removeLine(handle);
    }
    firelineHandles = [];

    if (recVersion !== lastShotRecordingVersion) {
      requestedSnapshotUnits.clear();
    }

    if (
      !useAdvanced ||
      recVersion !== lastShotRecordingVersion ||
      (frame !== lastShotFrame + 1 && frame !== lastShotFrame)
    ) {
      inFlightShots = [];
    } else if (frame === lastShotFrame) {
      // Same-frame rerun (e.g. a player inventory sidecar or chunk finished loading):
      // preserve in-flight shots carried from earlier frames and drop only shots
      // originating on this frame so the loop below re-emits them cleanly.
      inFlightShots = inFlightShots.filter((shot) => shot.originFrame < frame);
    } else if (inFlightShots.length > 0) {
      // Retain shots whose ballistic flight extends past the previous frame boundary.
      const settleSec = Math.max(0.25, captureDelaySec * 0.45);
      inFlightShots = inFlightShots.filter((shot) => {
        const elapsed = (frame - shot.originFrame) * captureDelaySec;
        return elapsed < shot.launchOffsetSec + shot.flightTimeSec + settleSec;
      });
    }
    const isNewActionFrame =
      frame !== lastShotFrame || recVersion !== lastShotRecordingVersion;
    lastShotFrame = frame;
    lastShotRecordingVersion = recVersion;

    for (const [id, handle] of markerHandles) {
      if (!snapshots.has(id)) {
        renderer.removeEntityMarker(handle);
        markerHandles.delete(id);
      }
    }

    // Carry over multi-frame in-flight shots first.
    if (useAdvanced && inFlightShots.length > 0) {
      for (const shot of inFlightShots) {
        firelineHandles.push(
          renderer.addLine(shot.from, shot.to, {
            color: shot.color,
            weight: 2,
            opacity: 0.4,
            animated: true,
            speedMps: shot.speedMps,
            airFriction: shot.airFriction,
            launchOffsetSec: shot.launchOffsetSec,
            initialElapsedSec: (frame - shot.originFrame) * captureDelaySec,
            captureDelaySec,
          }),
        );
      }
    }

    // Build occupied crew -> host vehicle iconType AND host vehicle fired bearing in a first pass
    // so lookup works regardless of entity ordering (units precede vehicles in v1/v2).
    let crewVehicleType: Map<number, string> | null = null;
    let vehicleFiredBearing: Map<number, number> | null = null;
    for (const [id, snap] of snapshots) {
      const entity = engine.entityManager.getEntity(id);
      if (entity instanceof Vehicle && entity.crew.length > 0) {
        if (useAdvanced) {
          if (!crewVehicleType) crewVehicleType = new Map();
          for (const memberId of entity.crew) {
            crewVehicleType.set(memberId, snap.iconType);
          }
        }
        for (const memberId of entity.crew) {
          const memberSnap = snapshots.get(memberId);
          if (memberSnap?.firedTargets && memberSnap.firedTargets.length > 0) {
            const target = memberSnap.firedTargets[0];
            const dx = target[0] - snap.position[0];
            const dy = target[1] - snap.position[1];
            const bearing = (Math.atan2(dx, dy) * 180) / Math.PI;
            if (!vehicleFiredBearing) vehicleFiredBearing = new Map();
            vehicleFiredBearing.set(id, (bearing + 360) % 360);
            break;
          }
        }
      }
    }

    const soldierActions = markerManager.getSoldierActionsAtFrame?.(frame);

    for (const [id, snap] of snapshots) {
      let isPlayer = snap.isPlayer;
      let crew: CrewInfo | undefined;
      let stance = snap.stance;
      let weaponKind: "pistol" | "rifle" | "marksman" | "mg" | undefined;
      let hasLauncher: boolean | undefined;
      let hasRtoBackpack: boolean | undefined;
      const entity = engine.entityManager.getEntity(id);
      if (entity instanceof Vehicle) {
        crew = getCrewInfo(entity, engine.entityManager, snapshots);
        // In "players" mode, show vehicle popup if any crew member is a player
        isPlayer = crew.names.length > 0;
      } else if (entity instanceof Unit && !snap.isInVehicle && snap.iconType === "man") {
        if (
          in3D &&
          entity.isPlayer &&
          !engine.eventManager.hasPlayerSnapshots(id) &&
          engine.hasPlayerSnapshots(id) &&
          !requestedSnapshotUnits.has(id)
        ) {
          requestedSnapshotUnits.add(id);
          void engine.ensurePlayerSnapshots(id);
        }
        const inv = engine.eventManager
          .getLatestPlayerSnapshot(id, "inventorySnapshot", frame)
          ?.payload as InventorySnapshot | undefined;
        const rad = engine.eventManager
          .getLatestPlayerSnapshot(id, "radioSnapshot", frame)
          ?.payload as RadioSnapshot | undefined;
        if (!stance) {
          const stam = engine.eventManager
            .getLatestPlayerSnapshot(id, "staminaSnapshot", frame)
            ?.payload as StaminaSnapshot | undefined;
          stance = resolveStaminaStance(stam?.vanilla?.stance);
        }
        let observedWeapons: readonly string[] | undefined;
        if (!inv) {
          const fired = entity.getObservedFiredWeapons();
          const combat = engine.eventManager.getObservedWeaponsForUnit(id);
          if (fired.length > 0 && combat && combat.length > 0) {
            observedWeapons = [...fired, ...combat];
          } else if (fired.length > 0) {
            observedWeapons = fired;
          } else if (combat && combat.length > 0) {
            observedWeapons = combat;
          }
        }
        const kit = resolveSoldierKit(
          inv,
          rad,
          entity.roleAtFrame(frame) || entity.role,
          entity.className,
          observedWeapons,
        );
        weaponKind = kit.weapon;
        hasLauncher = kit.hasLauncher;
        hasRtoBackpack = kit.hasRtoBackpack;
      }

      let handle = markerHandles.get(id);
      if (!handle) {
        handle = renderer.createEntityMarker(id, {
          position: snap.position,
          direction: snap.direction,
          iconType: snap.iconType,
          side: snap.side,
          name: snap.name,
          isPlayer,
          crew,
          fov: snap.fov,
          pitch: snap.pitch,
        });
        markerHandles.set(id, handle);
      }
      let fired = false;
      let firedBearing: number | undefined;
      let grenadeThrown = false;
      let launcherFired = false;
      if (isNewActionFrame) {
        if (entity instanceof Unit && !snap.isInVehicle && snap.iconType === "man") {
          const act = soldierActions?.get(id);
          grenadeThrown = Boolean(act?.grenade);
          launcherFired =
            Boolean(act?.launcher) ||
            Boolean(snap.firedMeta?.some((m) => m?.weapon && isLauncherWeapon(m.weapon)));
        }
        if (!launcherFired) {
          if (snap.firedTargets && snap.firedTargets.length > 0) {
            fired = true;
            const target = snap.firedTargets[0];
            const b = (Math.atan2(target[0] - snap.position[0], target[1] - snap.position[1]) * 180) / Math.PI;
            firedBearing = (b + 360) % 360;
          } else if (vehicleFiredBearing?.has(id)) {
            fired = true;
            firedBearing = vehicleFiredBearing.get(id);
          }
        }
      }

      renderer.updateEntityMarker(handle, {
        position: snap.position,
        direction: snap.direction,
        alive: snap.alive,
        side: snap.side,
        name: snap.name,
        iconType: snap.iconType,
        isPlayer,
        isInVehicle: snap.isInVehicle,
        hit: hitEntityIds ? hitEntityIds.has(id) : false,
        crew,
        fov: snap.fov,
        pitch: snap.pitch,
        stance,
        weaponKind,
        hasLauncher,
        hasRtoBackpack,
        fired,
        grenadeThrown,
        launcherFired,
        firedBearing,
        engineOn: snap.engineOn,
        turretAzimuth: snap.turretAzimuth,
        turretElevation: snap.turretElevation,
      });

      if (snap.firedTargets && snap.firedTargets.length > 0) {
        const color = snap.side ? SIDE_COLORS_DARK[snap.side] : "#FFFFFF";
        if (useAdvanced) {
          const hostVehicleType = snap.isInVehicle ? crewVehicleType?.get(id) : undefined;
          const combatParsed = parseCombatWeaponText(combatWeaponByCauser?.get(id));
          const firedMeta = snap.firedMeta;
          const needsInventory =
            !hostVehicleType &&
            snap.firedTargets.some((_, idx) => !firedMeta?.[idx]?.weapon && !firedMeta?.[idx]?.magazine);

          let active: ReturnType<typeof activeWeaponFromInventory> = {};
          if (needsInventory) {
            if (
              !engine.eventManager.hasPlayerSnapshots(id) &&
              engine.hasPlayerSnapshots(id) &&
              !requestedSnapshotUnits.has(id)
            ) {
              requestedSnapshotUnits.add(id);
              void engine.ensurePlayerSnapshots(id);
            }
            const invPayload = engine.eventManager
              .getLatestPlayerSnapshot(id, "inventorySnapshot", frame)
              ?.payload as InventorySnapshot | undefined;
            active = activeWeaponFromInventory(invPayload, catalog);
          }

          const count = snap.firedTargets.length;
          const maxStagger = Math.min(captureDelaySec * 0.65, 0.55);

          snap.firedTargets.forEach((target, idx) => {
            const shotMeta = firedMeta?.[idx];
            const ballistics =
              shotMeta?.weapon || shotMeta?.magazine
                ? resolveShotBallistics({
                    weaponClass: shotMeta.weapon,
                    magazineClass: shotMeta.magazine,
                    weaponName: shotMeta.weapon ?? shotMeta.magazine,
                    entityType: hostVehicleType ?? snap.iconType,
                    catalog,
                  })
                : hostVehicleType
                  ? resolveShotBallistics({
                      weaponClass: combatParsed.weapon,
                      magazineClass: combatParsed.magazine,
                      weaponName: combatParsed.weapon,
                      entityType: hostVehicleType,
                      catalog,
                    })
                  : resolveShotBallistics({
                      weaponClass: active.weaponClass ?? combatParsed.weapon,
                      magazineClass: active.magazineClass ?? (active.weaponClass ? undefined : combatParsed.magazine),
                      weaponName: active.weaponName ?? combatParsed.weapon,
                      entityType: snap.iconType,
                      catalog,
                    });
            const launchOffsetSec = count > 1 ? (idx / count) * maxStagger : 0;
            const distance = Math.hypot(
              target[0] - snap.position[0],
              target[1] - snap.position[1],
            );
            const flightTimeSec = ballisticFlightTime(
              distance,
              ballistics.speedMps,
              ballistics.airFriction,
            );
            firelineHandles.push(
              renderer.addLine(snap.position, target, {
                color,
                weight: 2,
                opacity: 0.4,
                animated: true,
                speedMps: ballistics.speedMps,
                airFriction: ballistics.airFriction,
                launchOffsetSec,
                initialElapsedSec: 0,
                captureDelaySec,
              }),
            );
            if (launchOffsetSec + flightTimeSec > captureDelaySec) {
              inFlightShots.push({
                from: snap.position,
                to: target,
                color,
                speedMps: ballistics.speedMps,
                airFriction: ballistics.airFriction,
                launchOffsetSec,
                flightTimeSec,
                originFrame: frame,
              });
            }
          });
        } else {
          for (const target of snap.firedTargets) {
            firelineHandles.push(
              renderer.addLine(snap.position, target, {
                color,
                weight: 2,
                opacity: 0.4,
              }),
            );
          }
        }
      }
    }
  });

  // Zeus pings → transient map overlay.
  // A ping is drawn for ZEUS_PING_MAP_SECONDS of playback time and then removed
  // from the map; the event itself stays in the event log forever. Recomputing
  // the active set from the frame means scrubbing backwards works for free.
  const pingRenders = new Map<string, PingRender>();

  createEffect(() => {
    const frame = engine.currentFrame();
    const mode = timeMode();
    const lifetime = zeusPingLifetimeFrames(engine.captureDelayMs());
    const groups = groupZeusPings(
      engine.eventManager.getActivePings(frame, lifetime),
    );

    const config = engine.timeConfig;
    const format = (f: number) => formatTime(f, mode, config);

    const live = new Set<string>();

    for (const group of groups) {
      live.add(group.key);
      const labelText = pingLabel(group, format);
      const color = pingColor(group.side);

      let render = pingRenders.get(group.key);
      if (render && render.labelText !== labelText) {
        // The label is baked into the divIcon at creation, so a changed line
        // count (a second ping, or a different clock) needs a fresh marker.
        renderer.removeBriefingMarker(render.label);
        render.label = renderer.createBriefingMarker({
          shape: "ICON",
          type: "Empty",
          color,
          text: labelText,
          side: "GLOBAL",
          layer: "systemMarkers",
          textClass: "zeus-ping-label",
        });
        render.labelText = labelText;
      }

      if (!render) {
        render = {
          icon: renderer.createBriefingMarker({
            shape: "ICON",
            type: "zeus",
            color,
            side: "GLOBAL",
            layer: "systemMarkers",
          }),
          label: renderer.createBriefingMarker({
            shape: "ICON",
            type: "Empty",
            color,
            text: labelText,
            side: "GLOBAL",
            layer: "systemMarkers",
            textClass: "zeus-ping-label",
          }),
          labelText,
        };
        pingRenders.set(group.key, render);
      }

      const alpha = zeusPingAlpha(frame, group.latestFrame, lifetime);
      const state = { position: group.position, direction: 0, alpha };
      renderer.updateBriefingMarker(render.icon, state);
      renderer.updateBriefingMarker(render.label, state);
    }

    for (const [key, render] of pingRenders) {
      if (live.has(key)) continue;
      renderer.removeBriefingMarker(render.icon);
      renderer.removeBriefingMarker(render.label);
      pingRenders.delete(key);
    }
  });

  // Zeus modules → transient map overlay, same pattern as pings but 30 s.
  const moduleRenders = new Map<string, PingRender>();

  createEffect(() => {
    const frame = engine.currentFrame();
    const mode = timeMode();
    const delay = engine.captureDelayMs();
    const lifetime = zeusModuleLifetimeFrames(delay);
    const fade = zeusModuleFadeFrames(delay);
    const groups = groupZeusModules(
      engine.eventManager.getActiveZeusModules(frame, lifetime),
    );

    const config = engine.timeConfig;
    const format = (f: number) => formatTime(f, mode, config);

    const live = new Set<string>();

    for (const group of groups) {
      live.add(group.key);
      const labelText = moduleLabel(group, format);
      const color = moduleColor();

      let render = moduleRenders.get(group.key);
      if (render && render.labelText !== labelText) {
        renderer.removeBriefingMarker(render.label);
        render.label = renderer.createBriefingMarker({
          shape: "ICON",
          type: "Empty",
          color,
          text: labelText,
          side: "GLOBAL",
          layer: "systemMarkers",
          textClass: "zeus-module-label",
        });
        render.labelText = labelText;
      }

      if (!render) {
        render = {
          icon: renderer.createBriefingMarker({
            shape: "ICON",
            type: "zeus",
            color,
            side: "GLOBAL",
            layer: "systemMarkers",
          }),
          label: renderer.createBriefingMarker({
            shape: "ICON",
            type: "Empty",
            color,
            text: labelText,
            side: "GLOBAL",
            layer: "systemMarkers",
            textClass: "zeus-module-label",
          }),
          labelText,
        };
        moduleRenders.set(group.key, render);
      }

      const alpha = zeusModuleAlpha(frame, group.latestFrame, lifetime, fade);
      const state = { position: group.position, direction: 0, alpha };
      renderer.updateBriefingMarker(render.icon, state);
      renderer.updateBriefingMarker(render.label, state);
    }

    for (const [key, render] of moduleRenders) {
      if (live.has(key)) continue;
      renderer.removeBriefingMarker(render.icon);
      renderer.removeBriefingMarker(render.label);
      moduleRenders.delete(key);
    }
  });

  // Explosions → transient blast circles.
  // The circle is the ammo's own indirectHitRange, so it shows the area the
  // blast could actually damage. Recomputing the active set from the frame keeps
  // scrubbing backwards working, exactly as it does for pings.
  const blastRenders = new Map<number, BlastRender>();

  createEffect(() => {
    const frame = engine.currentFrame();
    if (!explosionsVisible()) {
      for (const render of blastRenders.values()) {
        if (render.outerCircle) renderer.removeBriefingMarker(render.outerCircle);
        renderer.removeBriefingMarker(render.circle);
      }
      blastRenders.clear();
      return;
    }

    const lifetime = explosionLifetimeFrames(engine.captureDelayMs());
    const blasts = engine.eventManager.getActiveExplosions(frame, lifetime);

    const live = new Set<number>();

    for (const blast of blasts) {
      live.add(blast.id);

      let render = blastRenders.get(blast.id);
      if (!render) {
        const outerCircle =
          blast.outerRadius > blast.radius * 1.05
            ? renderer.createBriefingMarker({
                shape: "ELLIPSE",
                type: "Empty",
                color: explosionColor(blast.outerRadius),
                side: "GLOBAL",
                size: [blast.outerRadius, blast.outerRadius],
                brush: "SolidBorder",
                dashArray: "6 4",
                layer: "systemMarkers",
              })
            : undefined;
        render = {
          circle: renderer.createBriefingMarker({
            shape: "ELLIPSE",
            type: "Empty",
            color: explosionColor(blast.radius),
            side: "GLOBAL",
            size: [blast.radius, blast.radius],
            brush: "Solid",
            layer: "systemMarkers",
          }),
          outerCircle,
          position: blast.position,
          frameNum: blast.frameNum,
        };
        blastRenders.set(blast.id, render);
      }

      if (render.outerCircle) {
        renderer.updateBriefingMarker(render.outerCircle, {
          position: render.position,
          direction: 0,
          alpha: explosionOuterAlpha(frame, render.frameNum, lifetime),
        });
      }
      renderer.updateBriefingMarker(render.circle, {
        position: render.position,
        direction: 0,
        alpha: explosionAlpha(frame, render.frameNum, lifetime),
      });
    }

    for (const [id, render] of blastRenders) {
      if (live.has(id)) continue;
      if (render.outerCircle) {
        renderer.removeBriefingMarker(render.outerCircle);
      }
      renderer.removeBriefingMarker(render.circle);
      blastRenders.delete(id);
    }
  });

  // Live transmissions → who could hear them.
  //
  // A line is drawn from the speaker to every unit tuned to that net: solid
  // where the signal reaches, dashed and red where terrain or distance breaks
  // it. That turns "was the net split" into something visible at the frame the
  // contact report went out, rather than a claim in a table.
  //
  // Reachability is evaluated at the playhead against the terrain model the
  // coverage overlay already uses, so the two always agree.
  let commsLines: LineHandle[] = [];

  // loadWorldDem is cached per world, so asking for it here costs nothing when
  // the comms tab or a profile card has already pulled it.
  const [commsDem, setCommsDem] = createSignal<DemGrid | null>(null);
  createEffect(() => {
    const world = engine.worldConfig;
    setCommsDem(null);
    if (!world) return;
    let active = true;
    onCleanup(() => { active = false; });
    void loadWorldDem({
      tileBaseUrl: world.tileBaseUrl,
      worldName: world.worldName,
      worldSize: world.worldSize,
      hasDem: world.hasDem,
      hasHeightmap: world.hasHeightmap,
    }).then((grid) => {
      if (active) setCommsDem(grid ?? null);
    }).catch((error) => console.error("Failed to load transmission terrain", error));
  });

  // Pairing folds every Start/Stop in the recording into spans. That depends on
  // the recording, not on the playhead, so it is computed once per recording
  // rather than rebuilt on each of the sixty frames a second the effect below
  // runs at. The recording version also changes for missions of equal length.
  const pairedTransmissions = createMemo(() => {
    engine.recordingVersion();
    return pairTransmissions(
      engine.eventManager.getRadioTransmissions().map((event) => ({
        frameNum: event.frameNum,
        payload: event.payload,
      })),
    );
  });

  const liveTransmissions = createMemo(() =>
    transmissionsAtFrame(pairedTransmissions(), engine.currentFrame()),
  );
  const hasLiveTransmission = createMemo(() => liveTransmissions().length > 0);
  createEffect(() => {
    engine.recordingVersion();
    if (!transmissionsVisible() || !hasLiveTransmission()) return;
    // Receiver membership needs every player's radios. Share the engine's
    // deduplicated sidecar loads with panels, without waiting for a panel visit.
    void engine.ensureAllPlayerSnapshots();
  });

  createEffect(() => {
    const frame = engine.currentFrame();
    const snapshots = engine.entitySnapshots();

    for (const handle of commsLines) renderer.removeLine(handle);
    commsLines = [];

    if (!transmissionsVisible()) return;
    const live = liveTransmissions();
    if (live.length === 0) return;
    engine.playerSnapshotsVersion();

    // Radios for everyone with a snapshot at this frame, so net membership can
    // be resolved again as the overlay's own sidecar requests finish.
    const radiosByUnit = new Map<number, RadioSnapshot>();
    for (const unitId of engine.eventManager.getPlayerSnapshotUnitIds()) {
      const snapshot = engine.eventManager.getLatestPlayerSnapshot(unitId, "radioSnapshot", frame);
      const payload = snapshot?.payload as RadioSnapshot | undefined;
      if (payload?.radios?.length) radiosByUnit.set(unitId, payload);
    }

    for (const tx of live) {
      const origin = snapshots.get(tx.unitId)?.position;
      if (!origin) continue;

      const speakerRadios = radiosByUnit.get(tx.unitId)?.radios ?? [];
      const radio = matchTransmissionRadio(speakerRadios, tx);

      const peers: Parameters<typeof reachability>[0]["peers"] = [];
      for (const [unitId, snapshot] of radiosByUnit) {
        if (unitId === tx.unitId) continue;
        if (!snapshot.radios.some((entry) => matchTransmissionRadio([entry], tx))) continue;
        const position = snapshots.get(unitId)?.position;
        if (!position) continue;
        peers.push({
          unitId,
          name: "",
          side: "",
          position: [position[0], position[1], position[2] ?? 0],
          monitoring: false,
        });
      }
      if (peers.length === 0) continue;

      const results = reachability({
        origin: [origin[0], origin[1], origin[2] ?? 0],
        peers,
        rangeMeters: radio?.rangeMeters ?? fallbackRange(tx.type),
        mod: radio?.mod ?? "TFAR",
        grid: commsDem(),
        tfar: engine.radioPropagation,
        acre: engine.acrePropagation,
        frequencyMHz: tx.frequency,
      });

      for (const result of results) {
        const target = snapshots.get(result.unitId)!.position;
        commsLines.push(
          renderer.addLine(origin, target, {
            color: result.inRange ? "#4ade80" : "#f87171",
            weight: result.inRange ? 2 : 1,
            opacity: result.inRange ? 0.7 : 0.35,
          }),
        );
      }
    }
  });

  // Movement trails.
  //
  // Drawn from the recording rather than accumulated during playback, so
  // scrubbing backwards shows the trail as it was rather than an empty line.
  // Positions are sampled at a fixed count regardless of the window length,
  // which keeps a two-minute trail the same cost at any capture delay.
  const trailHandles = new Map<number, BriefingMarkerHandle>();

  // Sampled positions per unit, keyed by the frame they were read at.
  //
  // The window slides by one frame at a time while the samples inside it are
  // snapped to absolute multiples of `step` below, so consecutive playhead
  // frames ask for almost entirely the same frames. Without this every frame
  // re-read all forty samples for every unit with a trail, which in "players"
  // mode is a few thousand chunk lookups a frame.
  //
  // Only resolved positions are cached. A miss means the covering chunk is not
  // loaded yet, and caching that would freeze the gap into the trail even after
  // the chunk arrives.
  const trailSamples = new Map<number, Map<number, [number, number]>>();

  createEffect(() => {
    const frame = engine.currentFrame();
    const mode = trailMode();
    const snapshots = engine.entitySnapshots();

    const wanted = new Set<number>();
    if (mode === "followed") {
      const target = engine.followTarget();
      if (target !== null) wanted.add(target);
    } else if (mode === "players") {
      for (const [id, snap] of snapshots) {
        if (snap.isPlayer && !snap.isInVehicle) wanted.add(id);
      }
    }

    for (const [id, handle] of trailHandles) {
      if (wanted.has(id)) continue;
      renderer.removeBriefingMarker(handle);
      trailHandles.delete(id);
    }
    for (const id of trailSamples.keys()) {
      if (!wanted.has(id)) trailSamples.delete(id);
    }
    if (wanted.size === 0) return;

    const captureDelayMs = engine.captureDelayMs() || 1000;
    const windowFrames = Math.max(1, Math.round((TRAIL_SECONDS * 1000) / captureDelayMs));
    const step = Math.max(1, Math.round(windowFrames / TRAIL_SAMPLES));
    const windowStart = Math.max(0, frame - windowFrames);

    for (const id of wanted) {
      let cache = trailSamples.get(id);
      if (!cache) {
        cache = new Map();
        trailSamples.set(id, cache);
      }
      // Samples that have fallen out of the back of the window, and anything
      // ahead of the playhead, which is what a backwards scrub leaves behind.
      for (const sampled of cache.keys()) {
        if (sampled < windowStart || sampled > frame) cache.delete(sampled);
      }

      const points: [number, number][] = [];
      // Snapped to absolute multiples of `step`, so the sample frames are stable
      // as the playhead advances and the cache above actually hits.
      const first = Math.ceil(windowStart / step) * step;
      for (let f = first; f <= frame; f += step) {
        let position = cache.get(f);
        if (!position) {
          const state = engine.getPositionAt(id, f);
          if (!state) continue;
          position = [state[0], state[1]];
          cache.set(f, position);
        }
        points.push(position);
      }
      const head = snapshots.get(id)?.position;
      if (head) points.push([head[0], head[1]]);

      // One point is not a line, and Leaflet renders a degenerate polyline as a
      // dot that reads as a stray marker.
      if (points.length < 2) {
        const stale = trailHandles.get(id);
        if (stale) {
          renderer.removeBriefingMarker(stale);
          trailHandles.delete(id);
        }
        continue;
      }

      let handle = trailHandles.get(id);
      if (!handle) {
        const side = snapshots.get(id)?.side;
        handle = renderer.createBriefingMarker({
          shape: "POLYLINE",
          type: "Empty",
          color: (side ? SIDE_COLORS_BRIGHT[side] : "#ffffff").replace("#", ""),
          side: "GLOBAL",
          layer: "systemMarkers",
        });
        trailHandles.set(id, handle);
      }

      renderer.updateBriefingMarker(handle, {
        position: points[points.length - 1],
        direction: 0,
        alpha: 0.55,
        points,
      });
    }
  });

  // Death heatmap.
  //
  // Every death up to the playhead, binned into a grid so overlapping kills in
  // one building become one blob whose size and opacity carry the count. Bound
  // to the playhead rather than the whole mission so it grows as you watch.
  // The radius is baked into an ELLIPSE handle at creation, so a blob that grows
  // as more deaths land in its cell has to be recreated rather than updated.
  const deathBlobs = new Map<string, { handle: BriefingMarkerHandle; radius: number }>();

  // Resolve positions during traversal, then keep only the small site list.
  const [deathSites, setDeathSites] = createSignal<DeathSite[]>([]);
  let deathSitesLoad: Promise<DeathSite[]> | undefined;

  createEffect(() => {
    engine.endFrame();
    deathSitesLoad = undefined;
    setDeathSites([]);
  });

  createEffect(() => {
    if (!deathHeatmapVisible()) return;
    engine.endFrame();
    let active = true;
    onCleanup(() => { active = false; });
    deathSitesLoad ??= buildDeathSites(engine).catch((error) => {
      deathSitesLoad = undefined;
      console.error("Failed to resolve death sites", error);
      return [];
    });
    void deathSitesLoad.then((sites) => {
      if (active) setDeathSites(sites);
    });
  });

  createEffect(() => {
    const frame = engine.currentFrame();
    const visible = deathHeatmapVisible();

    if (!visible) {
      for (const blob of deathBlobs.values()) renderer.removeBriefingMarker(blob.handle);
      deathBlobs.clear();
      return;
    }

    const cells = binDeathSites(deathSites(), frame, DEATH_HEATMAP_CELL_M);

    for (const [key, blob] of deathBlobs) {
      if (cells.has(key)) continue;
      renderer.removeBriefingMarker(blob.handle);
      deathBlobs.delete(key);
    }

    const busiest = busiestCell(cells.values());

    for (const [key, cell] of cells) {
      const radius = deathBlobRadius(cell.count, busiest, DEATH_HEATMAP_CELL_M);

      let blob = deathBlobs.get(key);
      if (blob && Math.abs(blob.radius - radius) > 1) {
        renderer.removeBriefingMarker(blob.handle);
        blob = undefined;
      }
      if (!blob) {
        blob = {
          handle: renderer.createBriefingMarker({
            shape: "ELLIPSE",
            type: "Empty",
            color: "ff3b3b",
            side: "GLOBAL",
            size: [radius, radius],
            brush: "Solid",
            layer: "systemMarkers",
          }),
          radius,
        };
        deathBlobs.set(key, blob);
      }

      renderer.updateBriefingMarker(blob.handle, {
        position: [cell.x, cell.y],
        direction: 0,
        alpha: deathBlobAlpha(cell.count, busiest),
      });
    }
  });

  // Side filter → briefing markers
  createEffect(() => {
    markerManager.setSideFilter(activeSide());
  });

  // Frame → briefing markers. The construction label setting shares this effect
  // so markers it drops are recreated straight away, even while paused.
  createEffect(() => {
    markerManager.setConstructionLabelsVisible(constructionLabelsVisible());
    const frame = engine.currentFrame();
    markerManager.updateFrame(frame);
  });

  // Frame → mission/Zeus-placed static structures for 3D view.
  createEffect(() => {
    void engine.recordingVersion();
    const frame = engine.currentFrame();
    const all = engine.getMissionStructures();
    if (all.length === 0) {
      renderer.setMissionStructures3D?.([]);
    } else {
      const active = all.filter(
        (s) => s.startFrame <= frame && (s.endFrame === FRAME_FOREVER || frame < s.endFrame),
      );
      renderer.setMissionStructures3D?.(active);
    }
    const allZones = engine.getTerrainHideZones();
    if (allZones.length === 0) {
      renderer.setTerrainHideZones3D?.([]);
    } else {
      renderer.setTerrainHideZones3D?.(allZones.filter((z) => z.frameNum <= frame));
    }
  });

  // Frame → active laser designators (2D canvas + 3D CesiumJS).
  createEffect(() => {
    void engine.recordingVersion();
    const frame = engine.currentFrame();
    if (!lasersVisible()) {
      renderer.setLasers?.([]);
      return;
    }
    const active = engine.getActiveLasersAt(frame);
    if (active.length === 0) {
      renderer.setLasers?.([]);
      return;
    }
    const snapshots = engine.entitySnapshots();
    const overlays: LaserOverlay[] = active.map((laser) => {
      const snap = laser.emitterId !== undefined ? snapshots.get(laser.emitterId) : undefined;
      const entity =
        laser.emitterId !== undefined ? engine.entityManager.getEntity(laser.emitterId) : undefined;
      const emitterName = snap?.name || entity?.name || undefined;
      return {
        id: laser.id,
        sourcePos: laser.sourcePos,
        targetPos: laser.targetPos,
        code: laser.code,
        side: laser.side ?? snap?.side ?? undefined,
        emitterId: laser.emitterId,
        emitterName,
        label: formatLaserLabel(laser.code, emitterName),
      };
    });
    renderer.setLasers?.(overlays);
  });

  // Auto-unfollow on map drag
  renderer.on("dragstart", () => {
    engine.unfollowEntity();
  });

  // Smoothing: enable sub-frame interpolation during playback. The interval
  // passed is the wall-clock gap between two position updates so the renderer
  // can size its tween to complete in exactly one frame interval.
  createEffect(() => {
    const playing = engine.isPlaying();
    const speed = engine.playbackSpeed();
    const captureDelayMs = engine.captureDelayMs();
    const frameIntervalSec = captureDelayMs / 1000 / speed;
    renderer.setSmoothingEnabled(playing, frameIntervalSec);
  });

  // Side panel visibility → CSS custom property
  createEffect(() => {
    const offset = leftPanelVisible()
      ? "calc(var(--pb-panel-width) + 16px)"
      : "10px";
    document.documentElement.style.setProperty("--leaflet-left-offset", offset);
  });
}
