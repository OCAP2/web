import type { EntityState, EntityType, FiredRecord, Side } from "../../data/types";
import type { ArmaCoord } from "../../utils/coordinates";
import type { EntitySnapshot, FiredShotMeta } from "../types";
import { Entity } from "./entity";
import { SIDE_CLASS, SIDE_COLORS_DARK } from "../../config/sideColors";

/**
 * A human unit entity -- pure data, NO DOM, NO Leaflet, NO map dependencies.
 */
export class Unit extends Entity {
  readonly side: Side;
  readonly role: string;
  readonly isPlayer: boolean;
  readonly groupName: string;
  killCount: number;
  teamKillCount: number;
  deathCount: number;
  isInVehicle: boolean;
  private _framesFired: FiredRecord[] | null;
  private _firedByFrame: Map<number, ArmaCoord[]> | null = null;
  private _firedMetaByFrame: Map<number, Array<FiredShotMeta | undefined>> | null = null;
  private _firedFramesSorted: number[] | null = null;
  private _observedFiredWeapons: readonly string[] | null = null;

  constructor(
    id: number,
    name: string,
    type: EntityType,
    startFrame: number,
    endFrame: number,
    side: Side,
    isPlayer: boolean,
    groupName: string,
    role: string = "",
    positions: EntityState[] | null = null,
    iconType: string = "man",
    framesFired: FiredRecord[] | null = null,
    readonly playerUid?: string,
    readonly className?: string,
  ) {
    super(id, name, type, startFrame, endFrame, positions, iconType);
    this.side = side;
    this.role = role;
    this.isPlayer = isPlayer;
    this.groupName = groupName;
    this.killCount = 0;
    this.teamKillCount = 0;
    this.deathCount = 0;
    this.isInVehicle = false;
    this._framesFired = framesFired;
  }

  private ensureFiredIndex(): void {
    if (this._firedByFrame || !this._framesFired || this._framesFired.length === 0) return;
    const index = new Map<number, ArmaCoord[]>();
    let metaIndex: Map<number, Array<FiredShotMeta | undefined>> | null = null;
    for (const [f, pos, weapon, magazine] of this._framesFired) {
      let list = index.get(f);
      if (list) list.push(pos);
      else {
        list = [pos];
        index.set(f, list);
      }
      if (weapon || magazine) {
        if (!metaIndex) metaIndex = new Map();
        let mlist = metaIndex.get(f);
        if (!mlist) {
          mlist = new Array<FiredShotMeta | undefined>(list.length - 1);
          metaIndex.set(f, mlist);
        }
        mlist.push({ weapon, magazine });
      } else if (metaIndex?.has(f)) {
        metaIndex.get(f)!.push(undefined);
      }
    }
    this._firedByFrame = index;
    this._firedMetaByFrame = metaIndex;
  }

  /** Return all projectile target positions if this unit fired on the given absolute frame. */
  firedOnFrame(frame: number): ArmaCoord[] | null {
    if (!this._framesFired || this._framesFired.length === 0) return null;
    this.ensureFiredIndex();
    return this._firedByFrame?.get(frame) ?? null;
  }

  /** Unique weapon strings observed across this unit's recorded shots (v2 framesFired). */
  getObservedFiredWeapons(): readonly string[] {
    if (this._observedFiredWeapons) return this._observedFiredWeapons;
    if (!this._framesFired || this._framesFired.length === 0) {
      this._observedFiredWeapons = [];
      return this._observedFiredWeapons;
    }
    const seen = new Set<string>();
    for (const rec of this._framesFired) {
      const wep = rec[2];
      if (wep) seen.add(wep);
    }
    this._observedFiredWeapons = Array.from(seen);
    return this._observedFiredWeapons;
  }

  /** Return parallel per-shot weapon/magazine metadata for the given absolute frame, if recorded. */
  firedMetaOnFrame(frame: number): Array<FiredShotMeta | undefined> | null {
    if (!this._framesFired || this._framesFired.length === 0) return null;
    this.ensureFiredIndex();
    return this._firedMetaByFrame?.get(frame) ?? null;
  }

  /** Number of recorded shots at or before this absolute frame. */
  firedCountThrough(frame: number): number {
    if (!this._framesFired || this._framesFired.length === 0) return 0;
    if (!this._firedFramesSorted) {
      const frames = this._framesFired.map(([f]) => f);
      frames.sort((a, b) => a - b);
      this._firedFramesSorted = frames;
    }
    let lo = 0;
    let hi = this._firedFramesSorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this._firedFramesSorted[mid] <= frame) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Combat side at an absolute playback frame.
   * Prefers the per-frame position side (Zeus group-side switches, etc.)
   * and falls back to the entity's spawn-time side so recordings without
   * that field keep working.
   */
  sideAtFrame(absoluteFrame: number): Side {
    const relative = this.getRelativeFrameIndex(absoluteFrame);
    if (!this.isFrameOutOfBounds(relative)) {
      const state = this.positions![relative];
      if (state?.side) return state.side;
    }
    return this.side;
  }

  /**
   * Unit type at an absolute playback frame.
   * Prefers the per-frame getUnitType (Man, MG, AT, …) and falls back to
   * the CREATE roleDescription so recordings without that field keep working.
   */
  roleAtFrame(absoluteFrame: number): string {
    const relative = this.getRelativeFrameIndex(absoluteFrame);
    if (!this.isFrameOutOfBounds(relative)) {
      const state = this.positions![relative];
      if (state?.role) return state.role;
    }
    return this.role;
  }

  /** CSS class for the unit's side: WEST->'blufor', EAST->'opfor', etc. */
  get sideClass(): string {
    return SIDE_CLASS[this.side] ?? "unknown";
  }

  /** Hex colour for the unit's side. */
  get sideColour(): string {
    return SIDE_COLORS_DARK[this.side] ?? "#000000";
  }

  override getStateAtFrame(relativeFrame: number): EntitySnapshot | null {
    if (this.isFrameOutOfBounds(relativeFrame)) return null;
    const state = this.positions![relativeFrame];
    if (!state) return null;

    return {
      id: this.id,
      position: state.position,
      direction: state.direction,
      alive: state.alive,
      side: state.side ?? this.side,
      name: state.name ?? this.name,
      iconType: this.iconType,
      isPlayer: this.isPlayer,
      isInVehicle: state.isInVehicle ?? false,
      stance: state.stance,
      role: state.role,
      vehicleRole: state.vehicleRole,
    };
  }
}
