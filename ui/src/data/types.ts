import type { ArmaCoord } from "../utils/coordinates";
import type { AcreRadioPropagation, TfarRadioPropagation } from "./radioPropagation";

/** Faction side. */
export type Side = "WEST" | "EAST" | "GUER" | "CIV" | "VIRTUAL";

/** Entity class used for icon/behavior selection. */
export type EntityType =
  | "man"
  | "zeus"
  | "car"
  | "tank"
  | "apc"
  | "truck"
  | "ship"
  | "heli"
  | "plane"
  | "parachute"
  | "staticWeapon"
  | "staticMortar"
  | "unknown";

/** 0 = dead, 1 = alive, 2 = unconscious */
export type AliveState = 0 | 1 | 2;

/** Per-shot record: `[frameNum, endPos]` (v1) or `[frameNum, endPos, weapon?, magazine?]` (v2). */
export type FiredRecord = [number, ArmaCoord, string?, string?];

/** Static definition of an entity loaded from the manifest. */
export interface EntityDef {
  id: number;
  type: EntityType;
  name: string;
  side: Side;
  groupName: string;
  isPlayer: boolean;
  playerUid?: string;
  startFrame: number;
  endFrame: number;
  role?: string;
  className?: string;
  framesFired?: FiredRecord[];
  /** Per-frame states, populated by JSON decoder (not used by streaming decoders). */
  positions?: EntityState[];
}

/** Per-frame state of an entity within a chunk. */
export interface EntityState {
  position: ArmaCoord;
  direction: number;
  alive: AliveState;
  name?: string;
  /** IDs of crew members (for vehicles). */
  crewIds?: number[];
  /** Vehicle ID this entity is riding in. */
  vehicleId?: number;
  /** Whether this entity is currently inside a vehicle. */
  isInVehicle?: boolean;
  /** Whether this entity is a player this frame. */
  isPlayer?: boolean;
  /** Per-frame group name (may change mid-mission). */
  groupName?: string;
  /** Per-frame side (may change mid-mission). */
  side?: Side;
  /** Per-frame unit type from getUnitType (Man, MG, AT, Medic, …). */
  role?: string;
  // v2 soldier extensions
  /** Role within vehicle (driver, gunner, commander, cargo). */
  vehicleRole?: string;
  /** Stance (STAND, CROUCH, PRONE). */
  stance?: string;
  /** Whether soldier has stable vitals (ACE3 medical). */
  hasStableVitals?: boolean;
  /** Whether soldier is being dragged/carried. */
  isDraggedCarried?: boolean;
  /** Combat scores. */
  scores?: SoldierScores;
  // v2 vehicle extensions
  /** Vehicle fuel level (0-1). */
  fuel?: number;
  /** Vehicle damage level (0-1). */
  damage?: number;
  /** Vehicle lock state. */
  locked?: boolean;
  /** Vehicle engine state. */
  engineOn?: boolean;
  /** Turret horizontal angle. */
  turretAzimuth?: number;
  /** Turret vertical angle. */
  turretElevation?: number;
}

/** Soldier combat scores (v2). */
export interface SoldierScores {
  infantryKills: number;
  vehicleKills: number;
  armorKills: number;
  airKills: number;
  deaths: number;
  totalScore: number;
}

// --------------- Event discriminated union ---------------

export interface HitKilledEventDef {
  type: "hit" | "killed";
  victimId: number;
  causedById: number;
  distance: number;
  weapon: string;
}

export interface ConnectEventDef {
  type: "connected" | "disconnected";
  unitName: string;
}

export interface CounterEventDef {
  type: "respawnTickets" | "counterInit" | "counterSet";
  data: number[];
}

export interface EndMissionEventDef {
  type: "endMission";
  side: string;
  message: string;
}

export interface GeneralEventDef {
  type: "generalEvent";
  message: string;
}

export interface ChatEventDef {
  type: "chat";
  /** Arma channel name: "Side", "Vehicle", "Global", ... */
  channel: string;
  /** Sender as the game prints it, e.g. "Driver (<player>)". */
  fromName: string;
  message: string;
}

export interface CapturedEventDef {
  type: "captured" | "capturedFlag" | "contested";
  unitName: string;
  objectType: string;
  side?: string;
  position?: [number, number];
}

export interface TerminalHackEventDef {
  type: "terminalHackStarted" | "terminalHackCanceled";
  unitName: string;
}

export type PlayerSnapshotType =
  | "inventorySnapshot"
  | "medicalSnapshot"
  | "staminaSnapshot"
  | "radioSnapshot";

/** How the profile card groups an item. Absent means "items", the default. */
export type GearCategoryTag = "magazines" | "grenades" | "medical";

export interface GearItem {
  class: string;
  /**
   * The item's display name as the recorder read it from config, in English.
   * Absent when the config only had a stringtable reference, which cannot be
   * read in another language from SQF; `gearItemName` derives one from the class.
   */
  name?: string;
  count?: number;
  /**
   * Resolved by the recorder from config. Recordings used to carry the item's
   * `.paa` icon path so the UI could substring-match it into a group, which cost
   * megabytes for a path no browser can load. Only the lists the card groups —
   * container cargo and magazines — carry it.
   */
  cat?: GearCategoryTag;
}

export interface GearContainer extends GearItem {
  items: GearItem[];
}

/**
 * What a unit is allowed to do. The engine traits come from `getAllUnitTraits`;
 * `ace` holds the graded training ACE reads instead of them, present only for
 * the ACE components loaded on the client.
 */
export interface UnitTraits {
  medic?: boolean;
  engineer?: boolean;
  explosiveSpecialist?: boolean;
  uavHacker?: boolean;
  camouflageCoef?: number;
  audibleCoef?: number;
  loadCoef?: number;
  staminaDrainCoef?: number;
  /** Traits a mission or mod added with `setUnitTrait`, by name. */
  custom?: Record<string, string | number | boolean>;
  ace?: {
    /** 0 none, 1 medic, 2 doctor. */
    medic?: number;
    /** `medic` is the unit's class level: the Eden attribute was left on "Default". */
    medicDefault?: boolean;
    /** 0 none, 1 engineer, 2 advanced engineer. */
    engineer?: number;
    /** `engineer` is the unit's class level: the Eden attribute was left on "Default". */
    engineerDefault?: boolean;
    eod?: boolean;
  };
}

export interface InventorySnapshot {
  unitId: number;
  playerUid?: string;
  reason?: "periodic" | "death" | string;
  /** Recorded with the loadout, so a diff carries it only when it changes. */
  traits?: UnitTraits;
  /** Raw Arma mass units. */
  massUnits?: number;
  load: number;
  uniform: GearContainer;
  vest: GearContainer;
  backpack: GearContainer;
  headgear: GearItem;
  goggles: GearItem;
  weapons: Array<GearItem & { slot: string; attachments: GearItem[] }>;
  magazines: Array<GearItem & { totalRounds?: number; loadedCount?: number }>;
  assignedItems: GearItem[];
}

/**
 * Anything a medical mod attaches to, inserts into or injects at a body part.
 * Deliberately untyped beyond a label so a new treatment recorded by the addon
 * shows up without a UI change.
 */
export interface TreatmentItem {
  kind: string;
  /** An English label the recorder writes; never a localized config name. */
  name: string;
  count?: number;
  detail?: string;
}

export interface MedicalBodyPart {
  part: string;
  damage?: number;
  items: TreatmentItem[];
}

export interface MedicalLogEntry {
  time: string;
  text: string;
}

export interface MedicalSnapshot {
  unitId: number;
  playerUid?: string;
  reason?: "periodic" | "death" | string;
  vanilla: Record<string, unknown>;
  /** In ACE body part order: head, body, leftarm, rightarm, leftleg, rightleg. */
  bodyParts?: MedicalBodyPart[];
  /** Treatments that are not tied to a body part, such as medications in the system. */
  treatments?: TreatmentItem[];
  /** ACE activity log, already localized the way the medical menu prints it. */
  activity?: MedicalLogEntry[];
  /** ACE quick view (pulse, BP, response checks). */
  quickView?: MedicalLogEntry[];
  ace?: Record<string, unknown>;
  kat?: Record<string, unknown>;
}

export interface StaminaSnapshot {
  unitId: number;
  playerUid?: string;
  reason?: "periodic" | "death" | string;
  vanilla: Record<string, number>;
  ace?: Record<string, number>;
}

export interface RadioSnapshotEntry extends GearItem {
  mod: string;
  type: "SW" | "LR" | "SR" | string;
  channel: number;
  frequency: number;
  code: string;
  /** Read from the radio's own config where the mod publishes one. */
  rangeMeters: number;
  additional: boolean;
  /** ACRE models propagation instead of a range, so it reports transmit power. */
  powerMilliwatts?: number;
  active?: boolean;
}

export interface RadioSnapshot {
  unitId: number;
  playerUid?: string;
  reason?: "periodic" | "death" | string;
  radios: RadioSnapshotEntry[];
}

export type PlayerSnapshotPayload =
  | InventorySnapshot
  | MedicalSnapshot
  | StaminaSnapshot
  | RadioSnapshot;

/**
 * Follow-up snapshots record only what changed since the same player's previous
 * snapshot of that kind, identified by its frame number.
 */
export interface PlayerSnapshotDiff {
  unitId: number;
  diffOf: number;
  set: Record<string, unknown>;
  unset?: string[];
}

/**
 * An array patched entry by entry instead of replaced. `$key` names the field
 * that identifies an entry, `put` upserts (merging onto the entry already there)
 * and `del` removes. Entries the patch does not mention keep their place.
 */
export interface KeyedArrayPatch {
  $key: string;
  put?: Array<Record<string, unknown>>;
  del?: string[];
  /** Present only when put and del alone would leave the entries out of order. */
  ord?: string[];
}

export type RawPlayerSnapshot = PlayerSnapshotPayload | PlayerSnapshotDiff;

export interface PlayerSnapshotEventDef {
  type: PlayerSnapshotType;
  payload: RawPlayerSnapshot;
}

export interface TfarSettingsEventDef {
  type: "tfarSettings";
  payload: TfarRadioPropagation;
}

export interface AcreSettingsEventDef {
  type: "acreSettings";
  payload: AcreRadioPropagation;
}

export interface ServerFpsEventDef {
  type: "serverFps";
  fps: number;
}

/**
 * One global weather sample. Vanilla environment commands are always present.
 * `temperature` and ACE humidity are written only when ACE Weather is enabled
 * via CBA; older recordings omit the whole event.
 */
export interface WeatherPayload {
  overcast: number;
  rain?: number;
  fog?: number;
  windSpeed?: number;
  windDir?: number;
  gusts?: number;
  lightnings?: number;
  humidity?: number;
  waves?: number;
  moonPhase?: number;
  temperature?: number;
  ace?: boolean;
}

export interface WeatherEventDef {
  type: "weather";
  payload: WeatherPayload;
}

export interface ZeusEntityPayload {
  curatorId: number;
  name: string;
  playerUid: string;
  bodyUnitId: number;
}

export interface ZeusRemoteControlPayload {
  curatorId: number;
  unitId: number;
  active: boolean;
  playerUid?: string;
  playerName?: string;
}

export interface ZeusCameraPayload {
  curatorId: number;
  x: number;
  y: number;
  dir: number;
  fov: number;
  pitch?: number;
}

/** A player pinged Zeus. Reported by the Zeus client; position stamped server-side. */
export interface ZeusPingPayload {
  curatorId: number;
  unitId: number;
  name: string;
  side: string;
  x: number;
  y: number;
}

/**
 * A Zeus placed a module. Names are English-only at record time; the UI must
 * not localize `displayName`.
 */
export interface ZeusModulePayload {
  curatorId: number;
  curatorName?: string;
  className?: string;
  displayName: string;
  category?: string;
  source?: string;
  x: number;
  y: number;
  attachedUnitId?: number;
  attachedName?: string;
}

/**
 * A detonation. `radius` is the ammo's core indirectHitRange in metres, while
 * optional `outerRadius` holds the effective splash/fragmentation zone resolved
 * from the optional munitions catalog or built-in Arma 3 fallbacks.
 */
export interface ExplosionPayload {
  x: number;
  y: number;
  ammo: string;
  name: string;
  radius: number;
  outerRadius?: number;
  category?: string;
  power: number;
  firerId: number;
  vehicleId: number;
  side: string;
  source: "projectile" | "explosive" | string;
}

/**
 * A vehicle was repaired, refuelled or rearmed. `from`/`to` span the whole job:
 * fuel fraction for a refuel, damage for a repair, both 0 for a rearm, which
 * describes itself with the magazine fields instead.
 */
export interface ServiceEventPayload {
  kind: "repair" | "refuel" | "rearm" | string;
  vehicleId: number;
  vehicleName: string;
  unitId: number;
  unitName: string;
  side: string;
  x: number;
  y: number;
  from: number;
  to: number;
  magazine?: string;
  magazineName?: string;
  count?: number;
  rounds?: number;
}

/**
 * A static weapon was assembled from bags or taken apart. `vehicleId` points at
 * the gun's own entity record, or -1 when it never got one.
 */
export interface StaticWeaponPayload {
  action: "assembled" | "disassembled" | string;
  unitId: number;
  unitName: string;
  side: string;
  vehicleId: number;
  class: string;
  name: string;
  x: number;
  y: number;
}

/**
 * One push-to-talk. `Start` and `Stop` arrive as separate events from the same
 * unit, so a transmission's duration is the gap between the pair.
 *
 * Carries no range: what decides who could hear it is the radio, whose range
 * and mod are recorded by that player's radioSnapshot. A reader joins the two.
 */
export interface RadioTransmissionPayload {
  unitId: number;
  radio: string;
  type: "SW" | "LR" | "SR" | string;
  action: "Start" | "Stop" | string;
  channel: number;
  additional: boolean;
  frequency: number;
  code: string;
}

export interface RadioTransmissionEventDef {
  type: "radioTransmission";
  payload: RadioTransmissionPayload;
}

export interface ExplosionEventDef {
  type: "explosion";
  payload: ExplosionPayload;
}

export interface ServiceEventDef {
  type: "serviceEvent";
  payload: ServiceEventPayload;
}

export interface StaticWeaponEventDef {
  type: "staticWeapon";
  payload: StaticWeaponPayload;
}

export interface ZeusEntityEventDef {
  type: "zeusEntity";
  payload: ZeusEntityPayload;
}

export interface ZeusRemoteControlEventDef {
  type: "zeusRemoteControl";
  payload: ZeusRemoteControlPayload;
}

export interface ZeusCameraEventDef {
  type: "zeusCamera";
  payload: ZeusCameraPayload;
}

export interface ZeusPingEventDef {
  type: "zeusPing";
  payload: ZeusPingPayload;
}

export interface MissionStructureDef {
  id: number;
  className: string;
  /** Canonical normalized lowercase P3D path (matches /api/v1/buildings/catalog keys). */
  model: string;
  positionASL: [number, number, number];
  vectorDir: [number, number, number];
  vectorUp: [number, number, number];
  scale: number;
  bboxMin?: [number, number, number];
  bboxMax?: [number, number, number];
  startFrame: number;
  endFrame: number;
  removedReason?: "deleted" | "destroyed";
}

export interface MissionStructureEventDef {
  type: "missionStructure";
  structures: MissionStructureDef[];
}

export interface MissionStructureRemovedEventDef {
  type: "missionStructureRemoved";
  structureId: number;
  reason: "deleted" | "destroyed";
}

export interface TerrainHideZoneDef {
  frameNum: number;
  pos: [number, number];
  a: number;
  b: number;
  angle: number;
  rect: boolean;
  filter: number;
  hide: boolean;
}

export interface TerrainHideZoneEventDef {
  type: "terrainHideZone";
  zone: TerrainHideZoneDef;
}

export interface LaserKeyframe {
  frameNum: number;
  sourcePos: [number, number, number];
  targetPos: [number, number, number];
  code?: number;
  emitterId?: number;
  side?: Side;
}

export interface LaserTrack {
  id: number;
  emitterId?: number;
  side?: Side;
  code?: number;
  startFrame: number;
  endFrame: number;
  keyframes: LaserKeyframe[];
}

export interface ActiveLaser {
  id: number;
  emitterId?: number;
  side?: Side;
  code?: number;
  sourcePos: [number, number, number];
  targetPos: [number, number, number];
}

export interface LaserStateEventDef {
  type: "laserState";
  laserId: number;
  keyframe: LaserKeyframe;
}

export interface LaserOffEventDef {
  type: "laserOff";
  laserId: number;
}

export interface ZeusModuleEventDef {
  type: "zeusModule";
  payload: ZeusModulePayload;
}

export type EventDef = { frameNum: number } & (
  | HitKilledEventDef
  | ConnectEventDef
  | CounterEventDef
  | EndMissionEventDef
  | GeneralEventDef
  | ChatEventDef
  | CapturedEventDef
  | TerminalHackEventDef
  | PlayerSnapshotEventDef
  | TfarSettingsEventDef
  | AcreSettingsEventDef
  | ServerFpsEventDef
  | WeatherEventDef
  | ZeusEntityEventDef
  | ZeusRemoteControlEventDef
  | ZeusCameraEventDef
  | ZeusPingEventDef
  | ZeusModuleEventDef
  | ExplosionEventDef
  | ServiceEventDef
  | StaticWeaponEventDef
  | RadioTransmissionEventDef
  | MissionStructureEventDef
  | MissionStructureRemovedEventDef
  | TerrainHideZoneEventDef
  | LaserStateEventDef
  | LaserOffEventDef
);

// --------------- Markers ---------------

/** Sentinel: marker persists until mission end. Decoders must normalize to this value. */
export const FRAME_FOREVER = -1;

export interface MarkerDef {
  shape: "ICON" | "ELLIPSE" | "RECTANGLE" | "POLYLINE" | "POLYGON";
  type: string;
  text?: string;
  side: string;
  color: string;
  size?: [number, number];
  positions: Array<[number, ...any]>;
  player: number;
  alpha: number;
  brush?: string;
  startFrame: number;
  endFrame: number;
}

// --------------- Top-level structures ---------------

export interface Manifest {
  version: number;
  worldName: string;
  missionName: string;
  missionAuthor?: string;
  endFrame: number;
  chunkSize: number;
  captureDelayMs: number;
  chunkCount: number;
  entities: EntityDef[];
  events: EventDef[];
  markers: MarkerDef[];
  times: Array<{ frameNum: number; systemTimeUtc: string; date?: string; timeMultiplier?: number }>;
  extensionVersion?: string;
  addonVersion?: string;
  serverVersion?: string;
  serverCommit?: string;
  /** TFAR coverage settings stamped by the recorder, or omitted on older files. */
  radioPropagation?: TfarRadioPropagation;
  /** ACRE coverage settings stamped by the recorder, or omitted on older files. */
  acrePropagation?: AcreRadioPropagation;
  /** Eden/Zeus-placed static structures captured for 3D replay, if recorded. */
  missionStructures?: MissionStructureDef[];
  /** Eden/Zeus Hide Terrain Objects zones active during the mission, if recorded. */
  terrainHideZones?: TerrainHideZoneDef[];
  /** Laser designator tracks captured during the mission, if recorded. */
  lasers?: LaserTrack[];
  /**
   * Units whose player snapshots live in their own file rather than in `events`.
   * Only chunked protobuf recordings converted since the sidecars existed set
   * this; everywhere else the snapshots are in `events` and this stays empty.
   */
  snapshotUnitIds?: number[];
  // v2 extensions
  telemetry?: TelemetrySample[];
  world?: {
    worldSize?: number;
    latitude?: number;
    longitude?: number;
    author?: string;
    displayName?: string;
  };
  mission?: {
    serverName?: string;
    briefingName?: string;
    extensionBuild?: string;
    playableSlots?: { west: number; east: number; independent: number; civilian: number };
    sideFriendly?: { eastWest: boolean; eastIndependent: boolean; westIndependent: boolean };
    addons?: Array<{ name: string; workshopId: string }>;
  };
}

/** Telemetry sample: FPS + optional entity counts, weather, and player network data. */
export interface TelemetrySample {
  frameNum: number;
  fpsAverage: number;
  fpsMin: number;
  globalCounts?: {
    unitsAlive: number;
    unitsDead: number;
    groups: number;
    vehicles: number;
    weaponHolders: number;
    playersAlive: number;
    playersDead: number;
    playersConnected: number;
  };
  weather?: {
    fog: number;
    overcast: number;
    rain: number;
  };
  playerCount?: number;
}

/** A decoded chunk: entity ID -> array of states for this chunk's frames. */
export interface ChunkData {
  entities: Map<number, EntityState[]>;
}

/** Summary row returned by the recordings list API. */
export interface Recording {
  id: string;
  worldName: string;
  missionName: string;
  missionAuthor?: string;
  missionDuration: number;
  date: string;
  tag?: string;
  filename?: string;
  storageFormat?: string;
  conversionStatus?: string;
  schemaVersion?: number;
  chunkCount?: number;
  playerCount?: number;
  killCount?: number;
  playerKillCount?: number;
  sideComposition?: Record<string, { players: number; units: number; dead: number; kills: number }>;
  focusStart?: number;
  focusEnd?: number;
  serverVersion?: string;
  serverCommit?: string;
}

/** One page of the recording list and the number of matches across all pages. */
export interface RecordingPage {
  recordings: Recording[];
  total: number;
  /** Continues behind this page, as RecordingQuery.after; null on the last. */
  next: string | null;
}

/** Every stored recording at a glance, for the list header and filters. */
export interface RecordingsSummary {
  total: number;
  worlds: string[];
  tags: string[];
  maxPlayers: number;
  totalKills: number;
}

/**
 * Identifies a player: by Steam UID when their recordings have one, otherwise
 * by in-game name.
 */
export interface PlayerRef {
  uid?: string;
  name?: string;
}

/**
 * A player in a search result. `uid` is the Steam UID, absent for a player
 * recorded without one; `name` is the one used in their latest recording.
 */
export interface PlayerSummary {
  uid?: string;
  name: string;
  missions: number;
  kills: number;
  deaths: number;
  lastPlayed: string;
  combat?: PlayerCombatStats;
  /** Measured counts: zero is reported, never omitted. */
  teamKills: number;
  vehicleKills: number;
}

export type PlayerLeaderboardSort = "name" | "missions" | "shots" | "hits" | "kills" | "deaths"
  | "teamHits" | "teamKills" | "vehicleKills" | "accuracy" | "killRate" | "kd" | "killsPerMission";

export interface PlayerLeaderboardQuery {
  query?: string;
  tags?: string[];
  sort?: PlayerLeaderboardSort;
  dir?: "asc" | "desc";
  limit?: number;
  /** The previous page's nextCursor, with the same filters and order. */
  after?: string;
}

export interface PlayerLeaderboardEntry extends PlayerSummary {
  accuracy?: number;
  killRate?: number;
  /** Kills per death, counting no deaths as one, as the profile shows it. */
  kd: number;
  killsPerMission?: number;
}

export interface PlayerLeaderboardPage {
  players: PlayerLeaderboardEntry[];
  total: number;
  recordings?: number;
  indexedRecordings?: number;
  /** The `after` of the next page; absent on the last one. */
  nextCursor?: string;
}

/** Aggregate coverage of the player index across stored recordings. */
export interface PlayersSummary {
  players: number;
  recordings: number;
  participations: number;
  kills: number;
  deaths: number;
}

/** Player-detail measurements recorded during one mission. */
export interface PlayerMedicalStats {
  samples: number;
  incapacitations: number;
}

export interface PlayerCombatStats {
  shots?: number;
  hits: number;
  teamHits: number;
  longestKillDistance?: number;
}

export interface PlayerParticipation {
  playTimeSeconds?: number;
  distanceTraveledMeters?: number;
  commander?: boolean;
}

/** A player's part in one recording. */
export interface PlayerMission {
  operationId: string;
  missionName: string;
  worldName: string;
  date: string;
  tag: string;
  filename: string;
  missionDuration: number;
  uid?: string;
  name: string;
  side: string;
  role: string;
  group: string;
  kills: number;
  vehicleKills: number;
  teamKills: number;
  deaths: number;
  medical?: PlayerMedicalStats;
  combat?: PlayerCombatStats;
  participation?: PlayerParticipation;
}

export interface StatisticsCount {
  name: string;
  count: number;
}

export interface StatisticsAsset extends StatisticsCount {
  className: string;
}

export interface StatisticsWeapon {
  name: string;
  hits: number;
  kills: number;
  teamHits?: number;
  teamKills?: number;
  averageHitDistance?: number;
  averageKillDistance?: number;
  players?: StatisticsWeaponPlayer[];
}

export interface StatisticsWeaponPlayer {
  name: string;
  hits: number;
  kills: number;
  teamHits?: number;
  teamKills?: number;
}

export interface ArchiveStatistics {
  recordings: number;
  indexedRecordings?: number;
  playerRecordings?: number;
  players: number;
  appearances: number;
  durationSeconds: number;
  combatRecordings: number;
  shotRecordings: number;
  shots: number;
  hits: number;
  kills: number;
  deaths: number;
  teamHits: number;
  teamKills: number;
  medicalRecordings: number;
  incapacitations: number;
  maps: StatisticsCount[];
  roles: StatisticsCount[];
  groups: StatisticsCount[];
  authors: StatisticsCount[];
  months: StatisticsCount[];
  assets: StatisticsAsset[];
  weapons: StatisticsWeapon[];
}

export interface MissionStatistics {
  operationId: string;
  missionName: string;
  worldName: string;
  date: string;
  tag?: string;
  filename: string;
  missionDuration: number;
  indexReady?: boolean;
  playbackReady?: boolean;
  author?: string;
  players: PlayerMission[];
  weapons: StatisticsWeapon[];
  assets: StatisticsAsset[];
}

/** A recording credit tied to an exact, matched in-game author identity. */
export interface PlayerAuthoredRecording {
  operationId: string;
  missionName: string;
  worldName: string;
  date: string;
  tag: string;
  filename: string;
  missionDuration: number;
  playerCount: number;
}

/** A player's record across every indexed recording, newest recording first. */
export interface PlayerProfile {
  /** Steam UID, absent for a player recorded without one. */
  uid?: string;
  /** The name used in the latest recording. */
  name: string;
  /** Other names the player used, newest first. */
  aliases: string[];
  missions: number;
  kills: number;
  vehicleKills: number;
  teamKills: number;
  deaths: number;
  firstPlayed: string;
  lastPlayed: string;
  /** Recordings played per side. */
  sides: Record<string, number>;
  authoredRecordings?: PlayerAuthoredRecording[];
  recordings: PlayerMission[];
}

/** Per-world map configuration (from map.json). */
export interface WorldConfig {
  worldName: string;
  worldSize: number;
  imageSize?: number;
  maxZoom: number;
  minZoom: number;
  tileSize?: number;
  multiplier?: number;
  /** True when MapLibre + PMTiles rendering is available for this world. */
  maplibre?: boolean;
  /** Base URL for tile assets (set during probing). */
  tileBaseUrl?: string;
  /** Raster layer availability flags (from map.json). */
  hasTopo?: boolean;
  hasTopoDark?: boolean;
  hasTopoRelief?: boolean;
  hasColorRelief?: boolean;
  hasHeightmap?: boolean;
  terrainQualities?: ("low" | "high")[];
  terrainTileSizes?: Partial<Record<"low" | "high", { heightmap: number; satellite: number }>>;
  hasDem?: boolean;
  attribution?: string;
  /** Only in map.json from one generation of the raster tile renderer. */
  worldNameOriginal?: string;
}

/** Installed map world with display name resolved from meta.json / map.json. */
export interface WorldInfo {
  name: string;
  displayName: string;
}
