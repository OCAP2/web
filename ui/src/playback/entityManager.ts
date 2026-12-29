import type { EntityDef, Side } from "../data/types";
import { Entity } from "./entities/entity";
import { Unit } from "./entities/unit";
import { Vehicle } from "./entities/vehicle";
import { Group } from "./entities/group";

/**
 * Manages all entities and groups for a mission playback session.
 * Pure data -- NO DOM, NO Leaflet, NO map dependencies.
 */
export class EntityManager {
  private entities: Map<number, Entity> = new Map();
  private groups: Group[] = [];

  /**
   * Create a Unit or Vehicle from an EntityDef and register it.
   * Type 'man' or 'zeus' produces a Unit; everything else produces a Vehicle.
   */
  addEntity(def: EntityDef): Entity {
    // Duplicate ID (e.g. empty placeholder entries): keep the entity with the most frames.
    const existing = this.entities.get(def.id);
    if (
      existing &&
      existing.endFrame - existing.startFrame >= def.endFrame - def.startFrame
    ) {
      return existing;
    }

    let entity: Entity;

    if (def.type === "man" || def.type === "zeus") {
      entity = new Unit(
        def.id,
        def.name,
        def.type,
        def.startFrame,
        def.endFrame,
        def.side,
        def.isPlayer,
        def.groupName,
        def.role ?? "",
        def.positions ?? null,
        def.type === "zeus" ? "zeus" : "man",
        def.framesFired ?? null,
        def.playerUid,
        def.className,
      );
    } else {
      entity = new Vehicle(
        def.id,
        def.name,
        def.type,
        def.startFrame,
        def.endFrame,
        def.type, // vehicleType = EntityType string
        def.positions ?? null,
        def.type, // iconType = same as entity type
      );
    }

    this.entities.set(def.id, entity);
    return entity;
  }

  /** Explicit replacement, bypassing normal duplicate-ID lifetime selection. */
  replaceEntity(def: EntityDef): Entity {
    this.entities.delete(def.id);
    return this.addEntity(def);
  }

  /** Look up an entity by ID. */
  getEntity(id: number): Entity | null {
    return this.entities.get(id) ?? null;
  }

  /** Iterate registered entities without allocating an intermediate array. */
  values(): IterableIterator<Entity> {
    return this.entities.values();
  }

  /** Return all registered entities. */
  getAll(): Entity[] {
    return Array.from(this.entities.values());
  }

  /** Return only Unit entities. */
  getUnits(): Unit[] {
    return this.getAll().filter((e): e is Unit => e instanceof Unit);
  }

  /** Return only Vehicle entities. */
  getVehicles(): Vehicle[] {
    return this.getAll().filter((e): e is Vehicle => e instanceof Vehicle);
  }

  /** One representative per roster slot for views that span the whole recording. */
  getBySide(side: Side, sideOf: (unit: Unit) => Side = (unit) => unit.side): Unit[] {
    return this.getUnitSlotsBySide(side, sideOf).map((units) => units.reduce((longest, unit) =>
      unit.endFrame - unit.startFrame > longest.endFrame - longest.startFrame ? unit : longest,
    ));
  }

  /** Keep each life of a player in the same roster slot. */
  getUnitSlotsBySide(side: Side, sideOf: (unit: Unit) => Side): Unit[][] {
    const named = new Map<string, Unit[]>();
    const unnamed: Unit[][] = [];
    for (const unit of this.getUnits()) {
      if (sideOf(unit) !== side) continue;
      if (!unit.name) {
        unnamed.push([unit]);
        continue;
      }
      // Converted v1 manifests have no UID, so use the named slot in their group.
      const identity = unit.playerUid ? `uid:${unit.playerUid}` : `name:${unit.name}`;
      const key = `${unit.groupName}\0${unit.type}\0${unit.isPlayer}\0${identity}`;
      const slot = named.get(key);
      if (slot) slot.push(unit);
      else named.set(key, [unit]);
    }
    return [...named.values(), ...unnamed];
  }

  /** Create and register a new Group. */
  addGroup(name: string, side: Side): Group {
    const group = new Group(name, side);
    this.groups.push(group);
    return group;
  }

  /** Find a group by name and side, or return null. */
  findGroup(name: string, side: Side): Group | null {
    return (
      this.groups.find((g) => g.name === name && g.side === side) ?? null
    );
  }

  /** Reset all entities and groups. */
  clear(): void {
    this.entities.clear();
    this.groups = [];
  }
}
