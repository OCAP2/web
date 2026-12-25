import { createSignal, createMemo, createEffect, For, Show } from "solid-js";
import type { JSX, Accessor } from "solid-js";
import { Portal } from "solid-js/web";
import { Unit } from "../../../playback/entities/unit";
import { SIDE_COLORS_UI, SIDE_BG_COLORS, SIDES, SIDE_LABELS } from "../../../config/sideColors";
import { useEngine, useFactionPopulation } from "../../../hooks/useEngine";
import { useCustomize } from "../../../hooks/useCustomize";
import { useI18n } from "../../../hooks/useLocale";
import { activeSide, setActiveSide } from "../shortcuts";
import { CrosshairIcon, ChevronRightIcon } from "../../../components/Icons";
import styles from "./SidePanel.module.css";
import { PlayerProfileCard } from "./PlayerProfileCard";

interface GroupData {
  name: string;
  slots: Unit[][];
}

const byStartFrame = (a: Unit, b: Unit) => a.startFrame - b.startFrame || a.id - b.id;

export interface UnitsTabProps {
  blacklist?: Accessor<Set<number>>;
  markerCounts?: Accessor<Map<number, number>>;
  isAdmin?: Accessor<boolean>;
  onToggleBlacklist?: (playerEntityId: number) => void;
}

export function UnitsTab(props: UnitsTabProps): JSX.Element {
  const engine = useEngine();
  const { counts, sideOverrides } = useFactionPopulation();
  const customize = useCustomize();
  const { t } = useI18n();
  const showKillCount = (): boolean => !customize().disableKillCount;
  const [expandedGroups, setExpandedGroups] = createSignal<Set<string>>(new Set());
  const [search, setSearch] = createSignal("");
  const query = createMemo(() => search().trim().toLowerCase());
  const [selectedUnit, setSelectedUnit] = createSignal<number | null>(null);
  const populatedSides = createMemo(() => {
    engine.recordingVersion();
    const sides = new Set(engine.entityManager.getUnits().map((unit) => unit.side));
    for (const side of sideOverrides().values()) sides.add(side);
    return SIDES.filter((side) => sides.has(side));
  });
  const slotsBySide = createMemo(() => {
    const overrides = sideOverrides();
    return new Map(populatedSides().map((side) => [
      side,
      engine.entityManager.getUnitSlotsBySide(side, (unit) => overrides.get(unit.id) ?? unit.side)
        .map((slot) => slot.sort(byStartFrame)),
    ]));
  });
  const slotsForSide = () => slotsBySide().get(activeSide()) ?? [];

  const unitAtPlayhead = (slot: Unit[]): Unit => {
    if (slot.length === 1) return slot[0];
    const frame = engine.currentFrame();
    const snapshots = engine.entitySnapshots();
    let latest: Unit | undefined;
    let aliveFallback: Unit | undefined;
    for (let i = slot.length - 1; i >= 0; i--) {
      const unit = slot[i];
      const snapshot = snapshots.get(unit.id);
      if (!snapshot && unit.startFrame > frame) continue;
      if (snapshot && snapshot.alive !== 0) {
        const state = engine.getStateAt(unit.id, frame);
        if (state?.isPlayer === true) return unit;
        if (state?.isPlayer !== false) aliveFallback ??= unit;
      }
      latest ??= unit;
    }
    // Keep the last body through death or the respawn gap; a known abandoned AI
    // body from an earlier life must not displace the current life. Before the
    // player's first spawn, its first body gives the profile its snapshot timeline.
    return aliveFallback ?? latest ?? slot[0];
  };
  const profileUnits = createMemo(() => {
    const id = selectedUnit();
    if (id === null) return;
    engine.recordingVersion();
    const selected = engine.entityManager.getEntity(id);
    if (selected instanceof Unit && selected.playerUid) {
      // The roster is grouped by faction and group. The open profile follows
      // a known player's recorded identity across those group boundaries.
      return engine.entityManager.getUnits()
        .filter((unit) => unit.type === selected.type && unit.playerUid === selected.playerUid)
        .sort(byStartFrame);
    }
    for (const slots of slotsBySide().values()) {
      const slot = slots.find((units) => units.some((unit) => unit.id === id));
      if (slot) return slot;
    }
  });
  const selectedProfileUnit = createMemo(() => {
    const units = profileUnits();
    return units && unitAtPlayhead(units);
  });

  // Auto-select first populated side
  createEffect(() => {
    const sides = populatedSides();
    if (sides.length > 0 && !sides.includes(activeSide())) {
      setActiveSide(sides[0]);
    }
  });

  // Auto-expand all groups when side changes or operation loads
  createEffect(() => {
    const sides = populatedSides();
    if (sides.length > 0) {
      const groups = new Set(slotsForSide().map(([unit]) => unit.groupName || t("ungrouped")));
      setExpandedGroups(groups);
    }
  });

  // Frame-aware kill counts
  const killDeathCounts = createMemo(() => {
    engine.eventReferencesVersion();
    return engine.eventManager.getKillDeathCounts(engine.currentFrame());
  });

  const getUnitStatus = (unitId: number): "alive" | "dead" | "inactive" => {
    const snap = engine.entitySnapshots().get(unitId);
    if (snap) return snap.alive === 0 ? "dead" : "alive";
    if ((killDeathCounts().deaths.get(unitId) ?? 0) > 0) return "dead";
    return "inactive";
  };

  /**
   * Name shown in the list. Zeus curators are renamed as they take over units,
   * so their label only exists in the frame snapshot.
   */
  const unitLabel = (unit: Unit): string => {
    if (unit.type === "zeus") {
      return engine.entitySnapshots().get(unit.id)?.name || unit.name || `Unit ${unit.id}`;
    }
    return unit.name || `Unit ${unit.id}`;
  };

  /** A unit matches on its own name or role; the group name is tested separately. */
  const unitMatches = (unit: Unit, q: string): boolean =>
    unitLabel(unit).toLowerCase().includes(q) || unit.role.toLowerCase().includes(q);

  const groups = createMemo((): GroupData[] => {
    const q = query();
    const groupMap = new Map<string, Unit[][]>();
    for (const slot of slotsForSide()) {
      const gn = slot[0].groupName || t("ungrouped");
      // A hit on the group name keeps the whole group, so searching a callsign
      // still shows who is in it; otherwise only the matching members remain.
      if (q && !gn.toLowerCase().includes(q) && !slot.some((unit) => unitMatches(unit, q))) continue;
      const arr = groupMap.get(gn);
      if (arr) {
        arr.push(slot);
      } else {
        groupMap.set(gn, [slot]);
      }
    }
    return Array.from(groupMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, slots]) => ({ name, slots }));
  });

  /** While searching, every surviving group is open — hits must be visible. */
  const isExpanded = (name: string): boolean =>
    query().length > 0 || expandedGroups().has(name);

  const toggleGroup = (name: string) => {
    const current = expandedGroups();
    const next = new Set(current);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
    }
    setExpandedGroups(next);
  };

  const aliveCount = (slots: Unit[][]): number => {
    const snapshots = engine.entitySnapshots();
    let count = 0;
    for (const slot of slots) {
      if (snapshots.get(unitAtPlayhead(slot).id)?.alive) count++;
    }
    return count;
  };

  const toggleFollow = (unitId: number) => {
    if (engine.followTarget() === unitId) {
      engine.unfollowEntity();
    } else {
      engine.followEntity(unitId);
    }
  };

  return (
    <>
      {/* Side tabs */}
      <div class={styles.sideTabs}>
        <For each={populatedSides()}>
          {(side) => {
            const alive = () => counts().get(side)!.alive;
            const isActive = () => activeSide() === side;
            return (
              <button
                class={styles.sideTab}
                classList={{ [styles.sideTabActive]: isActive() }}
                style={{
                  background: isActive() ? SIDE_BG_COLORS[side] : "transparent",
                  color: isActive() ? SIDE_COLORS_UI[side] : "var(--text-dimmer)",
                }}
                onClick={() => setActiveSide(side)}
              >
                <span
                  class={styles.sideDot}
                  style={{ background: SIDE_COLORS_UI[side] }}
                />
                {SIDE_LABELS[side]}
                <span class={styles.sideCount} title={`${t("alive")}: ${alive()}`}>{alive()}</span>
              </button>
            );
          }}
        </For>
      </div>

      {/* Search: player, unit or group name */}
      <div class={styles.filterBar}>
        <input
          class={styles.filterInput}
          type="text"
          placeholder={t("search_units")}
          value={search()}
          onInput={(e) => setSearch(e.currentTarget.value)}
        />
      </div>

      {/* Scrollable unit list */}
      <div class={styles.tabContent}>
        <Show when={groups().length > 0 || !query()}
          fallback={<div class={styles.placeholder}>{t("no_units_match")}</div>}
        >
        <For each={groups()}>
          {(group) => {
            const expanded = () => isExpanded(group.name);
            const alive = createMemo(() => aliveCount(group.slots));
            return (
              <>
                <button
                  class={styles.groupHeader}
                  classList={{ [styles.groupHeaderExpanded]: expanded() }}
                  style={{ "border-left-color": SIDE_COLORS_UI[activeSide()] }}
                  onClick={() => toggleGroup(group.name)}
                >
                  <span
                    class={styles.groupChevron}
                    classList={{ [styles.groupChevronExpanded]: expanded() }}
                  >
                    <ChevronRightIcon size={12} />
                  </span>
                  <span class={styles.groupName}>{group.name}</span>
                  <span class={styles.groupCount}>
                    <span class={styles.groupAlive}>{alive()}</span>
                    <span class={styles.groupAliveSlash}>/</span>
                    {group.slots.length}
                  </span>
                </button>
                <Show when={expanded()}>
                  <For each={group.slots}>
                    {(slot) => {
                      const unit = createMemo(() => unitAtPlayhead(slot));
                      const status = createMemo(() => getUnitStatus(unit().id));
                      const selected = createMemo(() => selectedProfileUnit()?.id === unit().id);
                      const displayName = createMemo(() => unitLabel(unit()));
                      const displayRole = createMemo(() => {
                        const u = unit();
                        if (u.type === "zeus" && engine.entitySnapshots().get(u.id)?.controllingUnitId != null) {
                          return "";
                        }
                        return u.role;
                      });
                      return (
                        <>
                          <button
                            class={styles.unitRow}
                            classList={{
                              [styles.unitRowSelected]: selected(),
                              [styles.unitRowDead]: status() === "dead",
                              [styles.unitRowInactive]: status() === "inactive",
                            }}
                            title={t("profile_open")}
                            aria-label={t("profile_open_named", {
                              name: displayName(),
                            })}
                            onClick={() =>
                              setSelectedUnit(selected() ? null : unit().id)
                            }
                          >
                            <span
                              class={styles.unitIcon}
                              style={{
                                width: "8px",
                                height: "8px",
                                background: SIDE_COLORS_UI[activeSide()],
                              }}
                            />
                            <span class={styles.unitInfo}>
                              <span
                                class={styles.unitName}
                                classList={{
                                  [styles.unitNameAlive]: status() === "alive",
                                  [styles.unitNameDead]: status() === "dead",
                                  [styles.unitNameInactive]: status() === "inactive",
                                }}
                              >
                                {displayName()}
                                <Show when={!unit().isPlayer && unit().type !== "zeus"}>
                                  <span class={styles.unitAiBadge}>{t("ai_label")}</span>
                                </Show>
                              </span>
                              <Show when={displayRole()}>
                                <span class={styles.unitRole}>{displayRole()}</span>
                              </Show>
                            </span>
                            <Show when={showKillCount() && (killDeathCounts().kills.get(unit().id) ?? 0) > 0}>
                              <span class={styles.unitKills}>
                                <CrosshairIcon size={10} />
                                {killDeathCounts().kills.get(unit().id)}
                              </span>
                            </Show>
                          </button>
                        </>
                      );
                    }}
                  </For>
                </Show>
              </>
            );
          }}
        </For>
        </Show>
      </div>
      <Show when={selectedProfileUnit()}>
        {(unit) => (
          <Portal>
            <PlayerProfileCard
              unit={unit()}
              kills={killDeathCounts().kills.get(unit().id) ?? 0}
              deaths={killDeathCounts().deaths.get(unit().id) ?? 0}
              markerCount={props.markerCounts?.()?.get(unit().id) ?? 0}
              isBlacklisted={props.blacklist?.()?.has(unit().id) ?? false}
              isFollowed={engine.followTarget() === unit().id}
              isAdmin={props.isAdmin?.() ?? false}
              showKillCount={showKillCount()}
              onClose={() => setSelectedUnit(null)}
              onToggleFollow={toggleFollow}
              onToggleBlacklist={props.onToggleBlacklist}
            />
          </Portal>
        )}
      </Show>
    </>
  );
}
