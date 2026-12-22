import type { Side } from "../../data/types";
import { GameEvent } from "./gameEvent";

/**
 * Represents a hit or killed event during mission playback.
 * After entity resolution, victimName/causerName/victimSide/causerSide are populated.
 */
export class HitKilledEvent extends GameEvent {
  readonly victimId: number;
  readonly recordedCauser: number;
  private readonly recordedDistance: number;
  private readonly recordedWeapon: string;
  vehicleLoss = false;
  diedInVehicle = false;
  vehicleAttack?: HitKilledEvent;

  get unattributedVehicleDeath(): boolean {
    return this.vehicleLoss || (this.diedInVehicle && !this.vehicleAttack);
  }

  get causedById(): number {
    return this.vehicleAttack?.recordedCauser ?? this.recordedCauser;
  }

  get distance(): number {
    if (this.unattributedVehicleDeath) return 0;
    return this.vehicleAttack?.recordedDistance ?? this.recordedDistance;
  }

  get weapon(): string {
    if (this.unattributedVehicleDeath) return "";
    return this.vehicleAttack?.recordedWeapon ?? this.recordedWeapon;
  }

  /** Resolved after entity manager is populated. */
  victimName?: string;
  causerName?: string;
  victimSide?: Side;
  causerSide?: Side;
  /** Causer's kill score at the time of this event: killCount - (teamKillCount * 2). */
  causerKillScore?: number;
  /** True if victim is a vehicle (no kill score shown for vehicle kills). */
  victimIsVehicle?: boolean;

  constructor(
    frameNum: number,
    type: "hit" | "killed",
    id: number,
    victimId: number,
    causedById: number,
    distance: number,
    weapon: string,
  ) {
    super(frameNum, type, id);
    this.victimId = victimId;
    this.recordedCauser = causedById;
    this.recordedDistance = distance;
    this.recordedWeapon = weapon;
  }

  /**
   * True if this is a friendly-fire (team kill / team hit) event:
   * causer and victim share a side at this event's frame, the event is
   * not a suicide, and the victim is a unit (not a vehicle). Requires
   * resolveReferences() to have populated victimSide, causerSide, and
   * victimIsVehicle from per-frame state when available.
   */
  isFriendlyFire(): boolean {
    return (
      this.causerSide !== undefined &&
      this.victimSide !== undefined &&
      this.causerSide === this.victimSide &&
      this.victimId !== this.causedById &&
      !this.victimIsVehicle
    );
  }
}
