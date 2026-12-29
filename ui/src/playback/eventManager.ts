import type { EntityManager } from "./entityManager";
import { Unit } from "./entities/unit";
import { Vehicle } from "./entities/vehicle";
import { GameEvent } from "./events/gameEvent";
import { HitKilledEvent } from "./events/hitKilledEvent";
import { PlayerSnapshotEvent } from "./events/playerSnapshotEvent";
import { ServerFpsEvent } from "./events/serverFpsEvent";
import { WeatherEvent } from "./events/weatherEvent";
import {
  ZeusCameraEvent,
  ZeusEntityEvent,
  ZeusModuleEvent,
  ZeusPingEvent,
  ZeusRemoteControlEvent,
} from "./events/zeusEvents";
import { ExplosionEvent, RadioTransmissionEvent } from "./events/supportEvents";
import { applySnapshotDiff, isSnapshotDiff } from "../data/snapshotDiff";
import type { KillState } from "./eventSides";
import type { PlayerSnapshotPayload, PlayerSnapshotType, Side, WeatherPayload } from "../data/types";
import { ZEUS_RC_KILL_GRACE_FRAMES, type ZeusCameraSample, type ZeusEntityInfo, type ZeusFrameState } from "./zeus";

function upperBoundByFrame<T extends { frameNum: number }>(
  arr: readonly T[],
  frame: number,
): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].frameNum <= frame) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundByFrame<T extends { frameNum: number }>(
  arr: readonly T[],
  frame: number,
): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].frameNum < frame) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Manages all mission events for a playback session.
 * Indexes events by frame number for O(1) lookup.
 * Pure data -- NO DOM, NO Leaflet, NO map dependencies.
 */
export class EventManager {
  private events: GameEvent[] = [];
  private sortedEvents: GameEvent[] | null = null;
  private eventsMutationVersion = 0;
  private frameIndex: Map<number, GameEvent[]> = new Map();
  private playerSnapshots = new Map<number, Map<PlayerSnapshotType, PlayerSnapshotEvent[]>>();
  private playerSnapshotsSorted = new Set<PlayerSnapshotEvent[]>();
  private serverFpsEvents: ServerFpsEvent[] = [];
  private serverFpsSorted = true;
  private serverFpsFrames = new Set<number>();
  private weatherEvents: WeatherEvent[] = [];
  private weatherSorted = true;
  private zeusEntities = new Map<number, ZeusEntityInfo>();
  private zeusRemoteControl: ZeusRemoteControlEvent[] = [];
  private zeusRemoteControlByCurator = new Map<number, ZeusRemoteControlEvent[]>();
  private zeusRemoteControlByUnit = new Map<number, ZeusRemoteControlEvent[]>();
  private zeusRemoteControlSorted = true;
  private zeusCameras = new Map<number, ZeusCameraEvent[]>();
  private zeusCamerasUnsorted = new Set<number>();
  private zeusPings: ZeusPingEvent[] = [];
  private zeusPingsSorted = true;
  private zeusModules: ZeusModuleEvent[] = [];
  private zeusModulesSorted = true;
  private explosions: ExplosionEvent[] = [];
  private transmissions: RadioTransmissionEvent[] = [];
  private killEvents: HitKilledEvent[] = [];
  private killEventsSorted = true;
  private killStatsVersion = 0;
  private cachedKillCounts: {
    version: number;
    count: number;
    result: {
      kills: Map<number, number>;
      deaths: Map<number, number>;
      vehicleKills: Map<number, number>;
      teamKills: Map<number, number>;
    };
  } | null = null;
  private cachedObservedWeapons: {
    version: number;
    byUnit: Map<number, string[]>;
  } | null = null;

  // Arrays are ordered lazily on first read after an insert. Events normally
  // arrive in frame order and the sort is then a no-op scan, but nothing
  // guarantees it -- a sidecar or a late chunk can interleave -- so order is
  // established on read instead of per-insert O(N^2) sorting.
  private explosionsSorted = true;
  private transmissionsSorted = true;

  /** Monotonic counter incremented whenever this.events changes. */
  get eventsVersion(): number {
    return this.eventsMutationVersion;
  }

  /** Add an event and index it by frame number. */
  addEvent(event: GameEvent): void {
    if (event instanceof PlayerSnapshotEvent) {
      let unitSnapshots = this.playerSnapshots.get(event.unitId);
      if (!unitSnapshots) {
        unitSnapshots = new Map();
        this.playerSnapshots.set(event.unitId, unitSnapshots);
      }
      const type = event.type as PlayerSnapshotType;
      const series = unitSnapshots.get(type);
      if (series) {
        series.push(event);
        this.playerSnapshotsSorted.delete(series);
      } else {
        const created = [event];
        unitSnapshots.set(type, created);
        this.playerSnapshotsSorted.add(created);
      }
      return;
    }
    if (event instanceof ServerFpsEvent) {
      // The recorder samples once before its first frame and again at frame 0.
      // Older builds stamp the early one -1, newer ones clamp it to 0; either
      // way it is the start of the recording, and one sample per frame is kept
      // so the start does not count twice in the average and median.
      const sample = event.frameNum < 0 ? new ServerFpsEvent(0, event.id, event.fps) : event;
      if (this.serverFpsFrames.has(sample.frameNum)) return;
      this.serverFpsFrames.add(sample.frameNum);
      this.serverFpsEvents.push(sample);
      this.serverFpsSorted = false;
      return;
    }
    if (event instanceof WeatherEvent) {
      this.weatherEvents.push(event);
      this.weatherSorted = false;
      return;
    }
    if (event instanceof ZeusEntityEvent) {
      this.zeusEntities.set(event.payload.curatorId, {
        curatorId: event.payload.curatorId,
        name: event.payload.name,
        playerUid: event.payload.playerUid,
        bodyUnitId: event.payload.bodyUnitId,
        startFrame: event.frameNum,
      });
      this.killStatsVersion++;
      return;
    }
    if (event instanceof ZeusRemoteControlEvent) {
      this.zeusRemoteControl.push(event);
      const byCurator = this.zeusRemoteControlByCurator.get(event.payload.curatorId);
      if (byCurator) byCurator.push(event);
      else this.zeusRemoteControlByCurator.set(event.payload.curatorId, [event]);
      const byUnit = this.zeusRemoteControlByUnit.get(event.payload.unitId);
      if (byUnit) byUnit.push(event);
      else this.zeusRemoteControlByUnit.set(event.payload.unitId, [event]);
      this.zeusRemoteControlSorted = false;
      this.killStatsVersion++;
      return;
    }
    if (event instanceof ZeusCameraEvent) {
      let series = this.zeusCameras.get(event.payload.curatorId);
      if (!series) {
        series = [event];
        this.zeusCameras.set(event.payload.curatorId, series);
      } else {
        if (series[series.length - 1].frameNum > event.frameNum) {
          this.zeusCamerasUnsorted.add(event.payload.curatorId);
        }
        series.push(event);
      }
      return;
    }
    if (event instanceof RadioTransmissionEvent) {
      // Deliberately no early return: a transmission is indexed for the comms
      // rollup and still belongs in this.events so it shows in the event log.
      this.transmissions.push(event);
      this.transmissionsSorted = false;
    }
    if (event instanceof ExplosionEvent) {
      // Deliberately no early return: a blast is indexed for the map overlay and
      // still belongs in this.events so it shows in the event log.
      this.explosions.push(event);
      this.explosionsSorted = false;
    }
    if (event instanceof ZeusPingEvent) {
      // Deliberately no early return: a ping is indexed for the map overlay and
      // still belongs in this.events so it shows in the event log.
      this.zeusPings.push(event);
      this.zeusPingsSorted = false;
    }
    if (event instanceof ZeusModuleEvent) {
      this.zeusModules.push(event);
      this.zeusModulesSorted = false;
    }
    if (event instanceof HitKilledEvent && event.type === "killed") {
      this.killEvents.push(event);
      this.killEventsSorted = false;
      this.killStatsVersion++;
    }
    this.events.push(event);
    this.sortedEvents = null;
    this.eventsMutationVersion++;

    const existing = this.frameIndex.get(event.frameNum);
    if (existing) {
      existing.push(event);
    } else {
      this.frameIndex.set(event.frameNum, [event]);
    }
  }

  private ensureSortedEvents(): GameEvent[] {
    if (!this.sortedEvents) {
      this.sortedEvents = this.events.slice().sort((a, b) => a.frameNum - b.frameNum);
    }
    return this.sortedEvents;
  }

  private ensureZeusRemoteControlSorted(): void {
    if (this.zeusRemoteControlSorted) return;
    this.zeusRemoteControl.sort((a, b) => a.frameNum - b.frameNum);
    for (const series of this.zeusRemoteControlByCurator.values()) {
      series.sort((a, b) => a.frameNum - b.frameNum);
    }
    for (const series of this.zeusRemoteControlByUnit.values()) {
      series.sort((a, b) => a.frameNum - b.frameNum);
    }
    this.zeusRemoteControlSorted = true;
  }

  /** Return events that occur exactly at the given frame. O(1) lookup. */
  getEventsAtFrame(frame: number): GameEvent[] {
    return this.frameIndex.get(frame) ?? [];
  }

  /** Number of events where frameNum <= frame. O(log N) after lazy sort. */
  getActiveEventCount(frame: number): number {
    return upperBoundByFrame(this.ensureSortedEvents(), frame);
  }

  /** Return all events where frameNum <= frame (for the event log), sorted ascending by frame. */
  getActiveEvents(frame: number): GameEvent[] {
    const sorted = this.ensureSortedEvents();
    const count = upperBoundByFrame(sorted, frame);
    return sorted.slice(0, count);
  }

  /** Return all registered events. */
  getAll(): GameEvent[] {
    return this.events;
  }

  /**
   * Rebuild every player snapshot that was recorded as a diff into a full snapshot.
   * Must run once after all events are added and before the card reads them.
   */
  reconstructPlayerSnapshots(): void {
    for (const unitId of this.playerSnapshots.keys()) {
      this.reconstructPlayerSnapshotsFor(unitId);
    }
  }

  /**
   * Rebuild one player's diff-encoded snapshots. Snapshots that arrive from a
   * sidecar land after load, so the fold has to be runnable per unit; a series
   * is self-contained, which is why sharding by unit keeps the chain intact.
   */
  reconstructPlayerSnapshotsFor(unitId: number): void {
    const byType = this.playerSnapshots.get(unitId);
    if (!byType) return;
    for (const series of byType.values()) {
      series.sort((a, b) => a.frameNum - b.frameNum);
      this.playerSnapshotsSorted.add(series);
      let previous: PlayerSnapshotPayload | undefined;
      for (const event of series) {
        if (isSnapshotDiff(event.raw)) {
          // Without a base the keyframe was lost, so the diff is all we know.
          event.payload = previous
            ? applySnapshotDiff(previous, event.raw)
            : ({ unitId: event.raw.unitId, ...event.raw.set } as PlayerSnapshotPayload);
        } else {
          event.payload = event.raw;
        }
        previous = event.payload;
      }
    }
  }

  /** Players who have any snapshot indexed, in id order. */
  getPlayerSnapshotUnitIds(): number[] {
    return [...this.playerSnapshots.keys()].sort((a, b) => a - b);
  }

  /** Whether any snapshot has been indexed for a player. */
  hasPlayerSnapshots(unitId: number): boolean {
    return (this.playerSnapshots.get(unitId)?.size ?? 0) > 0;
  }

  /** Frame of a player's first snapshot of a type, so the UI can explain an empty card. */
  getFirstPlayerSnapshotFrame(unitId: number, type: PlayerSnapshotType): number | undefined {
    const series = this.playerSnapshots.get(unitId)?.get(type);
    if (!series || series.length === 0) return undefined;
    if (!this.playerSnapshotsSorted.has(series)) {
      series.sort((a, b) => a.frameNum - b.frameNum);
      this.playerSnapshotsSorted.add(series);
    }
    return series[0].frameNum;
  }

  /** Latest snapshot of one type for a player at or before the given frame. O(log N), zero allocations. */
  getLatestPlayerSnapshot(
    unitId: number,
    type: PlayerSnapshotType,
    frame: number,
  ): PlayerSnapshotEvent | undefined {
    const series = this.playerSnapshots.get(unitId)?.get(type);
    if (!series || series.length === 0) return undefined;
    if (!this.playerSnapshotsSorted.has(series)) {
      series.sort((a, b) => a.frameNum - b.frameNum);
      this.playerSnapshotsSorted.add(series);
    }
    const idx = upperBoundByFrame(series, frame) - 1;
    return idx >= 0 ? series[idx] : undefined;
  }

  /** Latest snapshot of each requested type for a player at the given frame. */
  getPlayerSnapshots(unitId: number, frame: number): Map<PlayerSnapshotType, PlayerSnapshotEvent> {
    const result = new Map<PlayerSnapshotType, PlayerSnapshotEvent>();
    const unitSnapshots = this.playerSnapshots.get(unitId);
    if (!unitSnapshots) return result;
    for (const [type, series] of unitSnapshots) {
      if (series.length === 0) continue;
      if (!this.playerSnapshotsSorted.has(series)) {
        series.sort((a, b) => a.frameNum - b.frameNum);
        this.playerSnapshotsSorted.add(series);
      }
      const idx = upperBoundByFrame(series, frame) - 1;
      if (idx >= 0) {
        result.set(type, series[idx]);
      }
    }
    return result;
  }

  /** Current and aggregate server FPS through the requested playback frame. */
  getServerFpsStats(frame: number): { current: number; average: number; median: number } | undefined {
    if (!this.serverFpsSorted) {
      this.serverFpsEvents.sort((a, b) => a.frameNum - b.frameNum);
      this.serverFpsSorted = true;
    }
    const count = upperBoundByFrame(this.serverFpsEvents, frame);
    if (count === 0) return undefined;

    const values = new Array<number>(count);
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const fps = this.serverFpsEvents[i].fps;
      values[i] = fps;
      sum += fps;
    }
    const average = sum / count;
    values.sort((a, b) => a - b);
    const middle = Math.floor(count / 2);
    const median = count % 2 === 1
      ? values[middle]
      : (values[middle - 1] + values[middle]) / 2;

    return { current: this.serverFpsEvents[count - 1].fps, average, median };
  }

  /** Every server FPS sample in the recording, in frame order. */
  getServerFpsSamples(): { frame: number; fps: number }[] {
    if (!this.serverFpsSorted) {
      this.serverFpsEvents.sort((a, b) => a.frameNum - b.frameNum);
      this.serverFpsSorted = true;
    }
    return this.serverFpsEvents.map((event) => ({ frame: event.frameNum, fps: event.fps }));
  }

  /** Latest weather sample at or before the requested playback frame. */
  getWeatherAt(frame: number): WeatherPayload | undefined {
    if (!this.weatherSorted) {
      this.weatherEvents.sort((a, b) => a.frameNum - b.frameNum);
      this.weatherSorted = true;
    }
    const idx = upperBoundByFrame(this.weatherEvents, frame) - 1;
    return idx >= 0 ? this.weatherEvents[idx].payload : undefined;
  }

  /**
   * Pings whose map lifetime covers `frame`, oldest first.
   * A ping is drawn from its own frame until `frameNum + lifetimeFrames`.
   */
  getActivePings(frame: number, lifetimeFrames: number): ZeusPingEvent[] {
    const pings = this.getZeusPings();
    return sliceActiveWindow(pings, frame, lifetimeFrames);
  }

  /**
   * Module placements whose map lifetime covers `frame`, oldest first.
   * Drawn from the placement frame until `frameNum + lifetimeFrames`.
   */
  getActiveZeusModules(frame: number, lifetimeFrames: number): ZeusModuleEvent[] {
    if (!this.zeusModulesSorted) {
      this.zeusModules.sort((a, b) => a.frameNum - b.frameNum);
      this.zeusModulesSorted = true;
    }
    return sliceActiveWindow(this.zeusModules, frame, lifetimeFrames);
  }

  /**
   * Blasts whose map lifetime covers `frame`, oldest first. A blast is drawn
   * from its own frame until `frameNum + lifetimeFrames`.
   */
  getActiveExplosions(frame: number, lifetimeFrames: number): ExplosionEvent[] {
    return sliceActiveWindow(this.getExplosions(), frame, lifetimeFrames);
  }

  /**
   * Every push-to-talk in the recording, oldest first. Start and Stop are
   * separate entries here; `pairTransmissions` folds them.
   */
  getRadioTransmissions(): RadioTransmissionEvent[] {
    if (!this.transmissionsSorted) {
      this.transmissions.sort((a, b) => a.frameNum - b.frameNum);
      this.transmissionsSorted = true;
    }
    return this.transmissions;
  }

  /** Every explosion in the recording, oldest first. */
  getExplosions(): ExplosionEvent[] {
    if (!this.explosionsSorted) {
      this.explosions.sort((a, b) => a.frameNum - b.frameNum);
      this.explosionsSorted = true;
    }
    return this.explosions;
  }

  /** Every ping in the recording, oldest first. */
  getZeusPings(): ZeusPingEvent[] {
    if (!this.zeusPingsSorted) {
      this.zeusPings.sort((a, b) => a.frameNum - b.frameNum);
      this.zeusPingsSorted = true;
    }
    return this.zeusPings;
  }

  /** Zeus identities discovered in this recording, in curatorId order. */
  getZeusEntities(): ZeusEntityInfo[] {
    return [...this.zeusEntities.values()].sort((a, b) => a.curatorId - b.curatorId);
  }

  /** Occupancy + last camera for one Zeus at or before `frame`. */
  getZeusState(curatorId: number, frame: number): ZeusFrameState | null {
    const info = this.zeusEntities.get(curatorId);
    if (!info || frame < info.startFrame) return null;

    let controllingUnitId: number | null = null;
    let controllingName: string | null = null;
    const rcSeries = this.zeusRemoteControlByCurator.get(curatorId);
    if (rcSeries && rcSeries.length > 0) {
      this.ensureZeusRemoteControlSorted();
      const limit = upperBoundByFrame(rcSeries, frame);
      for (let i = 0; i < limit; i++) {
        const event = rcSeries[i];
        if (event.payload.active) {
          controllingUnitId = event.payload.unitId;
          controllingName = event.payload.playerName ?? info.name;
        } else if (event.payload.unitId === controllingUnitId) {
          controllingUnitId = null;
          controllingName = null;
        }
      }
    }

    let camera: ZeusCameraSample | null = null;
    const series = this.zeusCameras.get(curatorId);
    if (series && series.length > 0) {
      if (this.zeusCamerasUnsorted.has(curatorId)) {
        series.sort((a, b) => a.frameNum - b.frameNum);
        this.zeusCamerasUnsorted.delete(curatorId);
      }
      const idx = upperBoundByFrame(series, frame) - 1;
      if (idx >= 0) {
        const sample = series[idx];
        camera = {
          x: sample.payload.x,
          y: sample.payload.y,
          dir: sample.payload.dir,
          fov: sample.payload.fov,
          pitch: sample.payload.pitch ?? 0,
        };
      }
    }

    if (controllingUnitId === null && camera === null) return null;

    return {
      curatorId,
      name: info.name,
      controllingUnitId,
      controllingName,
      camera,
      side: "VIRTUAL",
    };
  }

  /** Curator who was remote-controlling `unitId` at `frame`, if any. */
  getZeusControllingUnit(unitId: number, frame: number): number | null {
    const series = this.zeusRemoteControlByUnit.get(unitId);
    if (!series || series.length === 0) return null;
    this.ensureZeusRemoteControlSorted();
    const idx = upperBoundByFrame(series, frame) - 1;
    if (idx < 0) return null;
    const latest = series[idx];
    return latest.payload.active ? latest.payload.curatorId : null;
  }

  /**
   * Curator who should also receive a kill recorded as `causedById`.
   *
   * Vanilla/ACE instigator is still the Zeus player's body (`player`) while
   * flying or after leaving a possessed unit, so those kills land on
   * `bodyUnitId` rather than the synthesized VIRTUAL curator id. Occupancy
   * covers a live possess; a short grace after `active: false` covers the
   * kill EH firing after the poll already recorded a leave (pure-virtual
   * Zeus has no body to fall back on).
   */
  getZeusAttributedKiller(causedById: number, frame: number): number | null {
    const fromRc = this.getZeusControllingUnit(causedById, frame)
      ?? this.getZeusRecentlyControllingUnit(causedById, frame);
    if (fromRc !== null && fromRc !== causedById) return fromRc;

    for (const info of this.zeusEntities.values()) {
      if (frame < info.startFrame) continue;
      if (info.bodyUnitId < 0 || info.bodyUnitId !== causedById) continue;
      if (info.curatorId === causedById) continue;
      return info.curatorId;
    }
    return null;
  }

  /** Last curator who released `unitId`, if `frame` is still inside the kill grace. */
  private getZeusRecentlyControllingUnit(unitId: number, frame: number): number | null {
    const series = this.zeusRemoteControlByUnit.get(unitId);
    if (!series || series.length === 0) return null;
    this.ensureZeusRemoteControlSorted();
    const idx = upperBoundByFrame(series, frame) - 1;
    if (idx < 0) return null;
    const latest = series[idx];
    if (latest.payload.active) return null;
    if (frame - latest.frameNum > ZEUS_RC_KILL_GRACE_FRAMES) return null;
    return latest.payload.curatorId;
  }

  /**
   * Resolve entity references on HitKilledEvent instances.
   * Populates names, sides at the event frame, and computes kill counts.
   * `sideAt` supplies chunked state; missing per-frame sides retain the dense
   * position/spawn-side fallback used by older recordings.
   *
   * Kill score formula (matching old frontend):
   *   killCount - (teamKillCount * 2)
   * Only "killed" events with a Unit victim (not Vehicle) increment counts.
   */
  resolveReferences(
    entityManager: EntityManager,
    sideAt?: (unitId: number, frame: number) => Side | undefined,
    killedStateAt?: (id: number, frame: number) => KillState | undefined,
  ): void {
    this.killStatsVersion++;
    this.cachedKillCounts = null;
    // Resolution may run again as streamed faction data arrives. Rebuild scores
    // from events instead of incrementing counters left by the previous pass.
    for (const unit of entityManager.getUnits()) {
      unit.killCount = 0;
      unit.teamKillCount = 0;
      unit.deathCount = 0;
    }
    // Arma can credit the crew for destroying their own vehicle, or record
    // each occupant as their own killer. Match only confirmed crew at impact.
    const crewAttacks = new Map<number, Map<number, HitKilledEvent>>();
    for (const event of this.killEvents) {
      const victim = entityManager.getEntity(event.victimId);
      if (!victim) continue;
      const state = killedStateAt?.(victim.id, event.frameNum)
        ?? victim.positions?.[event.frameNum - victim.startFrame];
      if (victim instanceof Vehicle && state?.crewIds?.length) {
        event.vehicleLoss = state.crewIds.includes(event.recordedCauser) || event.recordedCauser === victim.id;
        if (event.vehicleLoss || !entityManager.getEntity(event.recordedCauser)) continue;
        const attacks = crewAttacks.get(event.frameNum) ?? new Map<number, HitKilledEvent>();
        for (const id of state.crewIds) attacks.set(id, event);
        crewAttacks.set(event.frameNum, attacks);
      } else if (victim instanceof Unit && event.recordedCauser === victim.id) {
        event.diedInVehicle = !!state?.isInVehicle;
      }
    }

    // First pass: resolve names/sides
    for (const event of this.events) {
      if (event instanceof HitKilledEvent) {
        if (event.type === "killed" && event.recordedCauser === event.victimId) {
          event.vehicleAttack = crewAttacks.get(event.frameNum)?.get(event.victimId);
        }
        const victim = entityManager.getEntity(event.victimId);
        if (victim) {
          event.victimName = victim.name;
          event.victimIsVehicle = victim instanceof Vehicle;
          if (victim instanceof Unit) {
            event.victimSide = sideAt?.(victim.id, event.frameNum) ?? victim.sideAtFrame(event.frameNum);
          }
        }

        event.causerName = undefined;
        event.causerSide = undefined;
        event.causerKillScore = undefined;
        if (event.unattributedVehicleDeath) continue;
        const causer = entityManager.getEntity(event.causedById);
        if (causer) {
          event.causerName = causer.name;
          if (causer instanceof Unit) {
            event.causerSide = sideAt?.(causer.id, event.frameNum) ?? causer.sideAtFrame(event.frameNum);
          }
        }
      }
    }

    // Second pass: compute kill counts (events are already sorted by frame)
    for (const event of this.killEvents) {
      const victim = entityManager.getEntity(event.victimId);
      const causer = entityManager.getEntity(event.causedById);

      // Only count kills on Unit victims (not vehicles), skip self-kills.
      // killCount tracks ALL non-self kills (including team kills).
      // teamKillCount additionally tracks same-side kills.
      // Score = killCount - teamKillCount * 2 (matching old frontend).
      if (victim instanceof Unit && causer instanceof Unit) {
        if (event.victimId !== event.causedById) {
          causer.killCount++;
          if (event.isFriendlyFire()) {
            causer.teamKillCount++;
          }
          const curatorId = this.getZeusAttributedKiller(event.causedById, event.frameNum);
          if (curatorId !== null) {
            const zeus = entityManager.getEntity(curatorId);
            if (zeus instanceof Unit) {
              zeus.killCount++;
              if (event.isFriendlyFire()) zeus.teamKillCount++;
            }
          }
        }
        // Attach current score to the event (even for self-kills)
        event.causerKillScore = causer.killCount - causer.teamKillCount * 2;
      }

      // Increment death count for the victim
      if (victim instanceof Unit) {
        victim.deathCount++;
      }
    }
  }

  /**
   * Compute per-unit kill and death counts up to (and including) the given frame.
   * Only counts "killed" events on Unit victims (not vehicles), matching resolveReferences logic.
   */
  getKillDeathCounts(frame: number): {
    kills: Map<number, number>;
    deaths: Map<number, number>;
    vehicleKills: Map<number, number>;
    teamKills: Map<number, number>;
  } {
    if (!this.killEventsSorted) {
      this.killEvents.sort((a, b) => a.frameNum - b.frameNum);
      this.killEventsSorted = true;
    }
    const count = upperBoundByFrame(this.killEvents, frame);
    if (
      this.cachedKillCounts &&
      this.cachedKillCounts.version === this.killStatsVersion &&
      this.cachedKillCounts.count === count
    ) {
      return this.cachedKillCounts.result;
    }

    const kills = new Map<number, number>();
    const deaths = new Map<number, number>();
    const vehicleKills = new Map<number, number>();
    const teamKills = new Map<number, number>();

    for (let i = 0; i < count; i++) {
      const event = this.killEvents[i];

      if (event.victimIsVehicle) {
        // Vehicle kill for causer (non-self kills only)
        if (!event.vehicleLoss && event.causedById !== event.victimId) {
          vehicleKills.set(event.causedById, (vehicleKills.get(event.causedById) ?? 0) + 1);
          const curatorId = this.getZeusAttributedKiller(event.causedById, event.frameNum);
          if (curatorId !== null) {
            vehicleKills.set(curatorId, (vehicleKills.get(curatorId) ?? 0) + 1);
          }
        }
        continue;
      }

      // Death for victim
      deaths.set(event.victimId, (deaths.get(event.victimId) ?? 0) + 1);

      // Kill for causer (non-self kills only)
      if (event.causedById !== event.victimId) {
        kills.set(event.causedById, (kills.get(event.causedById) ?? 0) + 1);
        if (event.isFriendlyFire()) {
          teamKills.set(event.causedById, (teamKills.get(event.causedById) ?? 0) + 1);
        }
        const curatorId = this.getZeusAttributedKiller(event.causedById, event.frameNum);
        if (curatorId !== null) {
          kills.set(curatorId, (kills.get(curatorId) ?? 0) + 1);
          if (event.isFriendlyFire()) {
            teamKills.set(curatorId, (teamKills.get(curatorId) ?? 0) + 1);
          }
        }
      }
    }

    const result = { kills, deaths, vehicleKills, teamKills };
    this.cachedKillCounts = { version: this.killStatsVersion, count, result };
    return result;
  }

  /** Unique weapon strings observed on hit/killed events attributed to the given unit ID. */
  getObservedWeaponsForUnit(unitId: number): readonly string[] | undefined {
    if (!this.cachedObservedWeapons || this.cachedObservedWeapons.version !== this.eventsMutationVersion) {
      const byUnit = new Map<number, string[]>();
      for (const ev of this.events) {
        if (!(ev instanceof HitKilledEvent)) continue;
        const causerId = ev.causedById;
        const wep = ev.weapon;
        if (causerId < 0 || !wep) continue;
        let list = byUnit.get(causerId);
        if (!list) {
          list = [wep];
          byUnit.set(causerId, list);
        } else if (!list.includes(wep)) {
          list.push(wep);
        }
      }
      this.cachedObservedWeapons = { version: this.eventsMutationVersion, byUnit };
    }
    return this.cachedObservedWeapons.byUnit.get(unitId);
  }

  /** Remove all events and clear the frame index. */
  clear(): void {
    this.events = [];
    this.sortedEvents = null;
    this.eventsMutationVersion++;
    this.frameIndex = new Map();
    this.playerSnapshots = new Map();
    this.playerSnapshotsSorted.clear();
    this.serverFpsEvents = [];
    this.serverFpsSorted = true;
    this.serverFpsFrames.clear();
    this.weatherEvents = [];
    this.weatherSorted = true;
    this.zeusEntities = new Map();
    this.zeusRemoteControl = [];
    this.zeusRemoteControlByCurator.clear();
    this.zeusRemoteControlByUnit.clear();
    this.zeusRemoteControlSorted = true;
    this.zeusCameras = new Map();
    this.zeusCamerasUnsorted.clear();
    this.zeusPings = [];
    this.zeusPingsSorted = true;
    this.zeusModules = [];
    this.zeusModulesSorted = true;
    this.explosions = [];
    this.transmissions = [];
    this.killEvents = [];
    this.killEventsSorted = true;
    this.killStatsVersion++;
    this.cachedKillCounts = null;
    this.cachedObservedWeapons = null;
    this.explosionsSorted = true;
    this.transmissionsSorted = true;
  }
}

function sliceActiveWindow<T extends { frameNum: number }>(
  sorted: readonly T[],
  frame: number,
  lifetimeFrames: number,
): T[] {
  if (sorted.length === 0 || lifetimeFrames <= 0) return [];
  const end = upperBoundByFrame(sorted, frame);
  if (end === 0) return [];
  const minFrame = frame - lifetimeFrames;
  let start = lowerBoundByFrame(sorted, Math.floor(minFrame));
  while (start < end && !(frame < sorted[start].frameNum + lifetimeFrames)) {
    start++;
  }
  return start < end ? sorted.slice(start, end) : [];
}
