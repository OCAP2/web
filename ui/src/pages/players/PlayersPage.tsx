import { batch, createEffect, createSignal, For, Match, Show, Switch, on, onCleanup, onMount } from "solid-js";
import type { JSX } from "solid-js";
import { A, useLocation, useNavigate, useSearchParams } from "@solidjs/router";
import { ApiClient, ApiError } from "../../data/apiClient";
import { playerKey } from "../../data/players";
import type { PlayerLeaderboardEntry, PlayerLeaderboardSort, PlayerMission, PlayerProfile, PlayerRef, PlayerSummary, PlayersSummary, Side } from "../../data/types";
import { useI18n } from "../../hooks/useLocale";
import { useCustomize, useCustomizeReady } from "../../hooks/useCustomize";
import { SIDE_COLORS_UI, SIDE_LABELS } from "../../config/sideColors";
import { SearchIcon } from "../../components/Icons";
import { formatDistance } from "../recording-playback/movement";
import { useDashboardUploadRevision } from "../recording-selector/DashboardLayout";
import styles from "./PlayersPage.module.css";

/** Wait for typing to pause before searching on the server. */
export const PLAYER_SEARCH_DEBOUNCE_MS = 250;
/** Players listed at once. */
const PLAYER_RESULTS = 50;
const LEADERBOARD_PAGE_SIZE = 50;
type LeaderboardSort = PlayerLeaderboardSort;
type LeaderboardPlayer = PlayerLeaderboardEntry;
const KILL_DERIVED_SORTS: LeaderboardSort[] = ["kills", "deaths", "teamKills", "vehicleKills", "killRate", "kd", "killsPerMission"];

const profileTabs = [
  { id: "player-activity", label: "player_activity" },
  { id: "player-maker", label: "player_mission_maker" },
  { id: "player-medical", label: "player_medical" },
  { id: "player-other", label: "player_other_stats" },
] as const;
type ProfileTab = (typeof profileTabs)[number]["id"];

type ProfileState =
  | { status: "loading" }
  | { status: "ready"; profile: PlayerProfile }
  | { status: "missing" }
  | { status: "failed" };

/** The colour of a side, or a neutral one for anything else. */
function sideColor(side: string): string {
  return SIDE_COLORS_UI[side as Side] ?? "var(--text-dim)";
}

/** The faction name of a side, or the side id itself. */
function sideLabel(side: string): string {
  return SIDE_LABELS[side as Side] ?? side;
}

function displayPlayerName(name: string, unavailable: string): string {
  const cleaned = name.replace(/\b\d{17}\b|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "").trim();
  return cleaned || unavailable;
}

/** Kills per death, counting no deaths as one. */
export function killDeathRatio(kills: number, deaths: number): string {
  return (kills / Math.max(deaths, 1)).toFixed(2);
}

/** Return the latest twelve calendar months in chronological order, including quiet months. */
export function buildActivityMonths(recordings: Pick<PlayerMission, "date">[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const { date } of recordings) {
    const month = date?.slice(0, 7);
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? "")) counts.set(month!, (counts.get(month!) ?? 0) + 1);
  }
  const months = Array.from(counts.keys()).sort();
  const latest = months[months.length - 1];
  if (!latest) return [];
  const [year, month] = latest.split("-").map(Number);
  return Array.from({ length: 12 }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - (11 - index), 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    return [key, counts.get(key) ?? 0];
  });
}

/**
 * Tracks the last request made for each key. Starting one returns whether it
 * is still the last for its key, so the answer to an earlier request, which
 * can arrive after a later one's, is dropped.
 */
function lastRequests(): (key: string) => () => boolean {
  const last = new Map<string, number>();
  let made = 0;
  return (key) => {
    const request = ++made;
    last.set(key, request);
    return () => last.get(key) === request;
  };
}

/**
 * Player search and profiles across every indexed recording. The selected
 * player lives in the `uid` query parameter, or `name` for a player recorded
 * without a Steam UID, so a profile can be linked.
 */
export function PlayersPage(): JSX.Element {
  const { t } = useI18n();
  const customize = useCustomize();
  const customizeReady = useCustomizeReady();
  const hideKillCount = () => !customizeReady() || customize().disableKillCount === true;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const api = new ApiClient();

  const [search, setSearch] = createSignal("");
  const [query, setQuery] = createSignal("");
  const uploadRevision = useDashboardUploadRevision();
  // Results and profiles are kept per query and per player, so a response
  // that arrives after the user moved on only fills its own entry. Each entry
  // takes the answer to the last request made for it: going back to a player
  // asks again, and the earlier answer can arrive last.
  const [results, setResults] = createSignal<Record<string, PlayerSummary[]>>({});
  const [profiles, setProfiles] = createSignal<Record<string, ProfileState>>({});
  const searchRequest = lastRequests();
  const profileRequest = lastRequests();
  const [worldNames, setWorldNames] = createSignal(new Map<string, string>());
  const [playerSummary, setPlayerSummary] = createSignal<PlayersSummary>();
  const [recordingTags, setRecordingTags] = createSignal<string[]>([]);
  const [selectedTags, setSelectedTags] = createSignal<string[]>([]);
  const [leaderboard, setLeaderboard] = createSignal<LeaderboardPlayer[]>([]);
  const [leaderboardTotal, setLeaderboardTotal] = createSignal(0);
  const [leaderboardRecordings, setLeaderboardRecordings] = createSignal<number>();
  const [leaderboardIndexedRecordings, setLeaderboardIndexedRecordings] = createSignal<number>();
  // The cursors that lead to the shown page; empty on the first one.
  const [leaderboardCursors, setLeaderboardCursors] = createSignal<string[]>([], {
    equals: (a, b) => a.length === b.length && a[a.length - 1] === b[b.length - 1],
  });
  const [leaderboardNext, setLeaderboardNext] = createSignal<string>();
  const [leaderboardSort, setLeaderboardSort] = createSignal<LeaderboardSort>("kills");
  const [leaderboardDir, setLeaderboardDir] = createSignal<"asc" | "desc">("desc");
  const [leaderboardLoading, setLeaderboardLoading] = createSignal(true);
  const [leaderboardFailed, setLeaderboardFailed] = createSignal(false);

  const param = (value: string | string[] | undefined): string | undefined => (typeof value === "string" ? value : undefined);
  const selected = (): PlayerRef => ({ uid: param(params.uid), name: param(params.name) });
  const selectedKey = () => playerKey(selected());
  const players = () => results()[query()];
  const profile = () => profiles()[selectedKey()];
  const readyProfile = () => {
    const state = profile();
    return state?.status === "ready" ? state.profile : undefined;
  };

  const effectiveLeaderboardSort = (): LeaderboardSort =>
    hideKillCount() && KILL_DERIVED_SORTS.includes(leaderboardSort()) ? "missions" : leaderboardSort();

  onMount(() => {
    void api.getWorlds().catch(() => []).then((worlds) => {
      setWorldNames(new Map(worlds.map((w) => [w.name, w.displayName])));
    });
  });

  createEffect(on(uploadRevision, () => {
    let active = true;
    void api.getPlayersSummary().then((summary) => {
      if (active) setPlayerSummary(summary);
    }).catch(() => undefined);
    void api.getRecordingsSummary().then((summary) => {
      if (active) setRecordingTags(summary.tags);
    }).catch(() => {
      if (active) setRecordingTags([]);
    });
    onCleanup(() => { active = false; });
  }));

  createEffect(on([query, uploadRevision], ([q, rev], prev) => {
    if (prev && prev[1] !== rev) setResults({});
    const current = searchRequest(q);
    void api.searchPlayers(q, PLAYER_RESULTS).catch(() => []).then((found) => {
      if (current()) setResults((r) => ({ ...r, [q]: found }));
    });
  }));

  let leaderboardRequest = 0;
  createEffect(on([query, selectedTags, leaderboardCursors, effectiveLeaderboardSort, leaderboardDir, uploadRevision], ([, , cursors]) => {
    const request = ++leaderboardRequest;
    setLeaderboardLoading(true);
    setLeaderboardFailed(false);
    void api.getPlayerLeaderboard({
      query: query(),
      tags: selectedTags(),
      sort: effectiveLeaderboardSort(),
      dir: leaderboardDir(),
      limit: LEADERBOARD_PAGE_SIZE,
      after: cursors[cursors.length - 1],
    }).then((result) => {
      if (request !== leaderboardRequest) return;
      setLeaderboard(result.players);
      setLeaderboardTotal(result.total);
      setLeaderboardRecordings(result.recordings);
      setLeaderboardIndexedRecordings(result.indexedRecordings);
      setLeaderboardNext(result.nextCursor);
      if (result.players.length === 0) setLeaderboardCursors(cursors.slice(0, -1));
    }).catch(() => {
      if (request !== leaderboardRequest) return;
      setLeaderboard([]);
      setLeaderboardTotal(0);
      setLeaderboardRecordings(undefined);
      setLeaderboardIndexedRecordings(undefined);
      setLeaderboardNext(undefined);
      setLeaderboardFailed(true);
    }).finally(() => {
      if (request === leaderboardRequest) setLeaderboardLoading(false);
    });
  }));

  createEffect(on([selectedKey, uploadRevision], ([key, rev], prev) => {
    if (prev && prev[1] !== rev) setProfiles({});
    if (!key) return;
    const current = profileRequest(key);
    setProfiles((p) => ({ ...p, [key]: { status: "loading" } }));
    void api.getPlayerProfile(selected()).then(
      (loaded): ProfileState => ({ status: "ready", profile: loaded }),
      (err): ProfileState => ({ status: err instanceof ApiError && err.status === 404 ? "missing" : "failed" }),
    ).then((state) => {
      if (current()) setProfiles((p) => ({ ...p, [key]: state }));
    });
  }));

  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const updateSearch = (value: string) => {
    setSearch(value);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => batch(() => {
      setLeaderboardCursors([]);
      setQuery(value.trim());
    }), PLAYER_SEARCH_DEBOUNCE_MS);
  };
  onCleanup(() => clearTimeout(searchTimer));

  const selectPlayer = (player: PlayerSummary) => {
    setParams({ uid: player.uid, name: player.uid ? undefined : player.name });
  };

  const toggleTag = (tag: string) => batch(() => {
    setLeaderboardCursors([]);
    setSelectedTags((current) => current.includes(tag) ? current.filter((value) => value !== tag) : [...current, tag]);
  });

  const sortBy = (sort: LeaderboardSort) => batch(() => {
    setLeaderboardCursors([]);
    if (effectiveLeaderboardSort() === sort) {
      setLeaderboardDir((direction) => direction === "asc" ? "desc" : "asc");
      return;
    }
    setLeaderboardSort(sort);
    setLeaderboardDir(sort === "name" ? "asc" : "desc");
  });

  const openRecording = (mission: Pick<PlayerMission, "operationId" | "filename" | "missionName" | "worldName" | "missionDuration">) => {
    navigate(`/recording/${encodeURIComponent(mission.operationId)}/${encodeURIComponent(mission.filename)}`, {
      state: {
        missionName: mission.missionName,
        worldName: mission.worldName,
        missionDuration: mission.missionDuration,
      },
    });
  };

  const worldName = (name: string) => worldNames().get(name) ?? name;

  return (
    <div class={styles.page} data-testid="players-page">
      <div class={styles.body}>
        <aside class={styles.listPane}>
          <Show when={playerSummary()}>
            {(summary) => (
              <div class={styles.indexSummary} aria-label={t("player_index_summary")}>
                <div><strong>{summary().players.toLocaleString()}</strong><span>{t("player_unique")}</span></div>
                <div><strong>{summary().recordings.toLocaleString()}</strong><span>{t("player_indexed_recordings")}</span></div>
                <div><strong>{summary().participations.toLocaleString()}</strong><span>{t("player_participations")}</span></div>
                <Show when={!hideKillCount()}><div><strong>{summary().kills.toLocaleString()} / {summary().deaths.toLocaleString()}</strong><span>{t("player_kills_deaths")}</span></div></Show>
              </div>
            )}
          </Show>
          <div class={styles.searchWrap}>
            <span class={styles.searchIcon}><SearchIcon /></span>
            <input
              class={styles.searchInput}
              data-testid="players-search"
              type="text"
              placeholder={t("players_search_placeholder")}
              value={search()}
              onInput={(e) => updateSearch(e.currentTarget.value)}
            />
          </div>
          <Show when={!query()}>
            <div class={styles.listTitle}>{t("players_top")}</div>
          </Show>
          <Show when={players()} fallback={<div class={styles.hint}>{t("loading")}</div>}>
            {(found) => (
              <Show when={found().length > 0} fallback={<div class={styles.hint}>{t("players_none")}</div>}>
                <ul class={styles.list}>
                  <For each={found()}>
                    {(player) => (
                      <li>
                        <button
                          class={styles.listItem}
                          classList={{ [styles.listItemActive]: playerKey(player) === selectedKey() }}
                          data-testid={`player-${displayPlayerName(player.name, "unknown")}`}
                          onClick={() => selectPlayer(player)}
                        >
                          <span class={styles.listName}>{displayPlayerName(player.name, t("statistics_unavailable"))}</span>
                          <span class={styles.listMeta}>
                            {t("players_missions_count", { count: player.missions })}{!hideKillCount() ? ` · ${player.kills}/${player.deaths}` : ""}
                          </span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Show>
        </aside>

        <main class={styles.profilePane}>
          <Switch fallback={<PlayerRoster
            players={leaderboard()}
            total={leaderboardTotal()}
            recordings={leaderboardRecordings()}
            indexedRecordings={leaderboardIndexedRecordings()}
            page={leaderboardCursors().length}
            next={leaderboardNext()}
            loading={leaderboardLoading()}
            failed={leaderboardFailed()}
            tags={recordingTags()}
            selectedTags={selectedTags()}
            sort={effectiveLeaderboardSort()}
            direction={leaderboardDir()}
            onSelect={selectPlayer}
            onSort={sortBy}
            onToggleTag={toggleTag}
            onPrevious={() => setLeaderboardCursors((cursors) => cursors.slice(0, -1))}
            onNext={(cursor) => setLeaderboardCursors((cursors) => [...cursors, cursor])}
            hideKillCount={hideKillCount()}
          />}>
            <Match when={profile()?.status === "loading"}>
              <div class={styles.hint}>{t("loading")}</div>
            </Match>
            <Match when={profile()?.status === "missing"}>
              <div class={styles.hint} data-testid="player-missing">{t("player_not_found")}</div>
            </Match>
            <Match when={profile()?.status === "failed"}>
              <div class={styles.hint} data-testid="player-failed">{t("player_load_failed")}</div>
            </Match>
            <Match when={readyProfile()}>
              {(p) => <ProfileView profile={p()} worldName={worldName} onOpen={openRecording} hideKillCount={hideKillCount()} />}
            </Match>
          </Switch>
        </main>
      </div>
    </div>
  );
}

function PlayerRoster(props: {
  players: LeaderboardPlayer[];
  total: number;
  recordings?: number;
  indexedRecordings?: number;
  page: number;
  next?: string;
  loading: boolean;
  failed: boolean;
  tags: string[];
  selectedTags: string[];
  sort: LeaderboardSort;
  direction: "asc" | "desc";
  onSelect: (player: PlayerSummary) => void;
  onSort: (sort: LeaderboardSort) => void;
  onToggleTag: (tag: string) => void;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
  hideKillCount: boolean;
}): JSX.Element {
  const { t, locale } = useI18n();
  const number = (value?: number, digits = 0) => value == null
    ? t("player_metric_unavailable")
    : new Intl.NumberFormat(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  const percentage = (value?: number) => value == null ? t("player_metric_unavailable") : number(value, 1) + "%";
  const heading = (label: string, key: LeaderboardSort) => {
    const active = () => props.sort === key;
    const ascending = () => props.direction === "asc";
    const nextAscending = () => active() ? !ascending() : key === "name";
    return (
      <th scope="col" class={key === "name" ? undefined : styles.num} aria-sort={active() ? ascending() ? "ascending" : "descending" : undefined}>
        <button
          type="button"
          class={styles.sortButton}
          title={t(nextAscending() ? "player_sort_ascending" : "player_sort_descending")}
          onClick={() => props.onSort(key)}
        >
          {label}<span aria-hidden="true">{active() ? ascending() ? " ↑" : " ↓" : ""}</span>
        </button>
      </th>
    );
  };
  const start = () => props.total === 0 ? 0 : props.page * LEADERBOARD_PAGE_SIZE + 1;
  const end = () => Math.min((props.page + 1) * LEADERBOARD_PAGE_SIZE, props.total);
  return (
    <div class={styles.leaderboard} data-testid="player-leaderboard" aria-busy={props.loading}>
      <div class={styles.leaderboardHeader}>
        <h1>{t("player_leaderboard")}</h1>
        <span class={styles.leaderboardCount}>{number(props.total)} {t("players")}</span>
      </div>
      <Show when={props.tags.length > 0}>
        <fieldset class={styles.tagFilters}>
          <legend>{t("player_tag_filter")}</legend>
          <For each={props.tags}>{(tag) => (
            <label class={styles.tagOption}>
              <input
                type="checkbox"
                data-testid={"player-tag-" + tag}
                checked={props.selectedTags.includes(tag)}
                onChange={() => props.onToggleTag(tag)}
              />
              <span>{tag}</span>
            </label>
          )}</For>
        </fieldset>
      </Show>
      <Show when={props.recordings != null && props.indexedRecordings != null && props.indexedRecordings < props.recordings}>
        <p class={styles.coverageNote}>
          {t("statistics_index_coverage", {
            indexed: number(props.indexedRecordings),
            total: number(props.recordings),
          })}
        </p>
      </Show>
      <Show when={props.failed}><p role="alert" class={styles.emptyNote}>{t("player_load_failed")}</p></Show>
      <Show when={!props.failed && !props.loading && props.players.length === 0}>
        <p class={styles.emptyNote}>{t("players_none")}</p>
      </Show>
      <Show when={props.players.length > 0}>
        <div class={styles.tableScroll}>
          <table class={styles.table}>
            <thead>
              <tr>
                {heading(t("statistics_mission_player"), "name")}
                {heading(t("player_missions"), "missions")}
                {heading(t("statistics_shots"), "shots")}
                {heading(t("statistics_hits"), "hits")}
                {heading(t("player_accuracy"), "accuracy")}
                <Show when={!props.hideKillCount}>{heading(t("profile_kills"), "kills")}</Show>
                <Show when={!props.hideKillCount}>{heading(t("player_kill_rate"), "killRate")}</Show>
                <Show when={!props.hideKillCount}>{heading(t("profile_deaths"), "deaths")}</Show>
                <Show when={!props.hideKillCount}>{heading(t("player_kd"), "kd")}</Show>
                {heading(t("statistics_team_hits"), "teamHits")}
                <Show when={!props.hideKillCount}>{heading(t("player_team_kills"), "teamKills")}</Show>
                <Show when={!props.hideKillCount}>{heading(t("player_vehicle_kills"), "vehicleKills")}</Show>
                <Show when={!props.hideKillCount}>{heading(t("player_kills_per_mission"), "killsPerMission")}</Show>
              </tr>
            </thead>
            <tbody>
              <For each={props.players}>
                {(player) => (
                  <tr data-testid={"leaderboard-player-" + displayPlayerName(player.name, "unknown")}>
                    <th scope="row">
                      <button type="button" class={styles.openButton} onClick={() => props.onSelect(player)}>{displayPlayerName(player.name, t("statistics_unavailable"))}</button>
                    </th>
                    <td class={styles.num}>{number(player.missions)}</td>
                    <td class={styles.num}>{number(player.combat?.shots)}</td>
                    <td class={styles.num}>{number(player.combat?.hits)}</td>
                    <td class={styles.num}>{percentage(player.accuracy)}</td>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{number(player.kills)}</td></Show>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{percentage(player.killRate)}</td></Show>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{number(player.deaths)}</td></Show>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{number(player.kd, 2)}</td></Show>
                    <td class={styles.num}>{number(player.combat?.teamHits)}</td>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{number(player.teamKills)}</td></Show>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{number(player.vehicleKills)}</td></Show>
                    <Show when={!props.hideKillCount}><td class={styles.num}>{number(player.killsPerMission, 2)}</td></Show>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
      <div class={styles.pagination} aria-label={t("player_leaderboard")}>
        <button type="button" class={styles.pageButton} disabled={props.page === 0 || props.loading} onClick={() => props.onPrevious()}>
          {t("player_previous_page")}
        </button>
        <span aria-live="polite">{t("player_page_summary", { start: start(), end: end(), total: number(props.total) })}</span>
        <button type="button" class={styles.pageButton} disabled={!props.next || props.loading} onClick={() => props.onNext(props.next!)}>
          {t("player_next_page")}
        </button>
      </div>
    </div>
  );
}

function ProfileView(props: {
  profile: PlayerProfile;
  worldName: (name: string) => string;
  onOpen: (mission: Pick<PlayerMission, "operationId" | "filename" | "missionName" | "worldName" | "missionDuration">) => void;
  hideKillCount: boolean;
}): JSX.Element {
  const { t, locale } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = () => profileTabs.find((tab) => `#${tab.id}` === location.hash)?.id ?? profileTabs[0].id;
  let tabList: HTMLDivElement | undefined;
  createEffect(on(activeTab, () => {
    const pane = tabList?.closest("main");
    if (pane) pane.scrollTop = 0;
  }));
  const selectTab = (tab: ProfileTab) => {
    if (tab !== activeTab()) {
      navigate(`${location.pathname}${location.search}#${tab}`, { resolve: false, scroll: false });
    }
  };
  const handleTabKey = (event: KeyboardEvent, index: number) => {
    const count = profileTabs.length;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = (index + count - 1) % count; break;
      case "ArrowRight": next = (index + 1) % count; break;
      case "Home": next = 0; break;
      case "End": next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    selectTab(profileTabs[next].id);
    tabList?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  const recordings = () => props.profile.recordings;
  const authored = () => props.profile.authoredRecordings ?? [];
  const medicalMissions = () => recordings().filter((mission) => mission.medical && mission.medical.samples > 0);
  const medicalSamples = () => medicalMissions().reduce((sum, mission) => sum + mission.medical!.samples, 0);
  const incapacitations = () => medicalMissions().reduce((sum, mission) => sum + mission.medical!.incapacitations, 0);
  const combatMissions = () => recordings().filter((mission) => mission.combat !== undefined);
  const shotMissions = () => combatMissions().filter((mission) => mission.combat?.shots !== undefined);
  const combatTotals = () => {
    const combatCount = combatMissions().length;
    const shotCount = shotMissions().length;
    return [
      ...(!props.hideKillCount ? [
        { label: t("profile_kills"), value: totals().kills, count: recordings().length },
        { label: t("profile_deaths"), value: totals().deaths, count: recordings().length },
        { label: t("player_vehicle_kills"), value: totals().vehicleKills, count: recordings().length },
        { label: t("player_team_kills"), value: totals().teamKills, count: recordings().length },
      ] : []),
      { label: t("statistics_shots"), value: shotMissions().reduce((sum, mission) => sum + (mission.combat?.shots ?? 0), 0), count: shotCount },
      { label: t("statistics_hits"), value: combatMissions().reduce((sum, mission) => sum + (mission.combat?.hits ?? 0), 0), count: combatCount },
      { label: t("statistics_team_hits"), value: combatMissions().reduce((sum, mission) => sum + (mission.combat?.teamHits ?? 0), 0), count: combatCount },
    ];
  };
  const totals = () => recordings().reduce((sum, mission) => ({
    duration: sum.duration + Math.max(0, mission.missionDuration || 0),
    kills: sum.kills + mission.kills,
    deaths: sum.deaths + mission.deaths,
    vehicleKills: sum.vehicleKills + mission.vehicleKills,
    teamKills: sum.teamKills + mission.teamKills,
  }), { duration: 0, kills: 0, deaths: 0, vehicleKills: 0, teamKills: 0 });
  const average = (value: number, count: number) => new Intl.NumberFormat(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(count ? value / count : 0);
  const orderedCounts = (values: Map<string, number>) => Array.from(values.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const countsFor = (key: "role" | "worldName") => {
    const counts = new Map<string, number>();
    for (const mission of recordings()) {
      const value = mission[key]?.trim();
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return orderedCounts(counts);
  };
  const activityByMonth = () => buildActivityMonths(recordings());
  const monthFormatter = () => new Intl.DateTimeFormat(locale(), { month: "short", timeZone: "UTC" });
  const showMonthYear = () => new Set(activityByMonth().map(([month]) => month.slice(0, 4))).size > 1;
  const monthLabel = (month: string) => {
    const [year, number] = month.split("-").map(Number);
    const label = monthFormatter().format(new Date(Date.UTC(year, number - 1, 1)));
    return showMonthYear() ? `${label} ${year}` : label;
  };
  const sides = () => orderedCounts(new Map(Object.entries(props.profile.sides)));
  const recordingMinutes = Math.round(totals().duration / 60);
  const formatHours = (minutes: number) => {
    const hours = Math.floor(minutes / 60);
    return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
  };
  const observedTime = () => recordings().map((mission) => mission.participation?.playTimeSeconds).filter((value): value is number => value != null);
  const observedDistance = () => recordings().map((mission) => mission.participation?.distanceTraveledMeters).filter((value): value is number => value != null);
  const commanderMissions = () => recordings().filter((mission) => mission.participation?.commander != null);
  const measuredDistance = (meters: number) => `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 0 }).format(meters)} m`;
  const authoredDuration = () => authored().reduce((sum, mission) => sum + Math.max(0, mission.missionDuration || 0), 0);
  const stats = () => [
    { label: t("player_missions"), value: String(props.profile.missions) },
      ...(!props.hideKillCount ? [{ label: t("player_kd"), value: killDeathRatio(props.profile.kills, props.profile.deaths) }] : []),
    { label: t("player_recording_time"), value: formatHours(recordingMinutes), note: t("player_recording_time_note") },
    ...(observedTime().length ? [{ label: t("statistics_play_time"), value: formatHours(Math.round(observedTime().reduce((sum, seconds) => sum + seconds, 0) / 60)) }] : []),
    ...(observedDistance().length ? [{ label: t("statistics_distance_traveled"), value: measuredDistance(observedDistance().reduce((sum, meters) => sum + meters, 0)) }] : []),
    ...(commanderMissions().length ? [{ label: t("statistics_mission_commanders"), value: String(commanderMissions().filter((mission) => mission.participation?.commander).length) }] : []),
  ];

  return (
    <div class={styles.profile} data-testid="player-profile">
      <div class={styles.profileHeader}>
        <h2 class={styles.profileName}>{displayPlayerName(props.profile.name, t("statistics_unavailable"))}</h2>
        <Show when={props.profile.aliases.length > 0}>
          <div class={styles.profileAliases} data-testid="player-aliases">
            {t("player_other_names")}: {props.profile.aliases.map((alias) => displayPlayerName(alias, t("statistics_unavailable"))).join(", ")}
          </div>
        </Show>
        <div class={styles.profileDates}>{t("player_first_played")} {props.profile.firstPlayed} · {t("player_last_played")} {props.profile.lastPlayed}</div>
      </div>

      <div class={styles.stats}>
        <For each={stats()}>
          {(stat) => (
            <div class={styles.stat}>
              <span class={styles.statValue}>{stat.value}</span>
              <span class={styles.statLabel}>{stat.label}</span>
              <Show when={stat.note}><span class={styles.statNote}>{stat.note}</span></Show>
            </div>
          )}
        </For>
      </div>

      <div ref={tabList} class={styles.profileNav} role="tablist" aria-label={t("player_profile_sections")}>
        <For each={profileTabs}>
          {(tab, index) => (
            <button
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-controls={`panel-${tab.id}`}
              aria-selected={activeTab() === tab.id}
              tabIndex={activeTab() === tab.id ? 0 : -1}
              onClick={() => selectTab(tab.id)}
              onKeyDown={(event) => handleTabKey(event, index())}
            >
              {t(tab.label)}
            </button>
          )}
        </For>
      </div>

      <ProfilePanel tab="player-activity" active={activeTab()}>
        <div class={styles.sectionHeading}><h3>{t("player_activity")}</h3><span>{t("players_missions_count", { count: props.profile.missions })}</span></div>
        <div class={styles.activitySummary}>
          <div class={styles.chartCard}>
            <h4>{t("player_activity_by_month")}</h4>
            <Show when={activityByMonth().length > 0} fallback={<p class={styles.emptyNote}>{t("player_activity_unavailable")}</p>}>
              <div class={styles.monthChart} role="list" aria-label={t("player_activity_by_month")}>
                <For each={activityByMonth()}>
                  {([month, count]) => (
                    <div class={styles.monthColumn} role="listitem" aria-label={`${month}: ${t("players_missions_count", { count })}`}>
                      <span class={styles.monthValue}>{count}</span>
                      <span class={styles.monthBar} style={{ height: `${Math.max(8, count / Math.max(...activityByMonth().map((entry) => entry[1])) * 92)}%` }} />
                      <span class={styles.monthLabel}>{monthLabel(month)}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <div class={styles.chartCard}>
            <h4>{t("player_most_played_maps")}</h4>
            <CountBars entries={countsFor("worldName").slice(0, 5).map(([name, count]) => [props.worldName(name), count])} empty={t("player_no_breakdown")} />
          </div>
          <div class={styles.chartCard}>
            <h4>{t("player_common_roles")}</h4>
            <CountBars entries={countsFor("role").slice(0, 5)} empty={t("player_no_breakdown")} />
          </div>
        </div>
        <Show when={sides().length > 0}>
          <div class={styles.sides} aria-label={t("player_sides")}>
            <For each={sides()}>
              {([side, count]) => (
                <span class={styles.side} style={{ color: sideColor(side), "border-color": sideColor(side) }}>{sideLabel(side)} · {count}</span>
              )}
            </For>
          </div>
        </Show>
        <div class={styles.sectionTitle}>{t("player_recordings")}</div>
        <div class={styles.tableScroll}>
          <table class={styles.table}>
            <thead><tr><th>{t("date")}</th><th>{t("recording")}</th><th>{t("map")}</th><th>{t("player_side")}</th><th>{t("player_role")}</th><Show when={!props.hideKillCount}><th class={styles.num}>{t("profile_kills")}</th><th class={styles.num}>{t("profile_deaths")}</th></Show></tr></thead>
            <tbody><For each={recordings()}>{(mission) => <RecordingRow mission={mission} worldName={props.worldName} onOpen={props.onOpen} hideKillCount={props.hideKillCount} />}</For></tbody>
          </table>
        </div>
      </ProfilePanel>

      <ProfilePanel tab="player-maker" active={activeTab()}>
        <div class={styles.sectionHeading}><h3>{t("player_mission_maker")}</h3><span>{t("player_exact_credit")}</span></div>
        <Show when={authored().length > 0} fallback={<p class={styles.emptyNote}>{t("player_maker_unavailable")}</p>}>
          <div class={styles.stats}>
            <div class={styles.stat}><span class={styles.statValue}>{authored().length}</span><span class={styles.statLabel}>{t("player_authored_missions")}</span></div>
            <div class={styles.stat}><span class={styles.statValue}>{formatHours(Math.round(authoredDuration() / 60))}</span><span class={styles.statLabel}>{t("player_authored_recording_time")}</span><span class={styles.statNote}>{t("player_recording_time_note")}</span></div>
            <div class={styles.stat}><span class={styles.statValue}>{average(authored().reduce((sum, mission) => sum + mission.playerCount, 0), authored().length)}</span><span class={styles.statLabel}>{t("player_average_players")}</span></div>
            <div class={styles.stat}><span class={styles.statValue}>{average(authoredDuration() / 60, authored().length)}m</span><span class={styles.statLabel}>{t("player_average_mission_length")}</span></div>
          </div>
          <ul class={styles.makerList}>
            <For each={authored()}>
              {(mission) => (
                <li>
                  <span class={styles.mono}>{mission.date}</span>
                  <span>{mission.missionName}</span>
                  <span>{props.worldName(mission.worldName)}</span>
                  <span>{t("player_mission_players", { count: mission.playerCount })}</span>
                  <button type="button" class={styles.openButton} title={t("player_open_recording")} onClick={() => props.onOpen(mission)}>{t("player_open_recording")}</button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </ProfilePanel>

      <ProfilePanel tab="player-medical" active={activeTab()}>
        <div class={styles.sectionHeading}><h3>{t("player_medical")}</h3><span>{t("players_missions_count", { count: medicalMissions().length })} / {t("players_missions_count", { count: recordings().length })}</span></div>
        <p class={styles.emptyNote}>{t("player_medical_note")}</p>
        <Show when={medicalMissions().length > 0} fallback={<p class={styles.emptyNote}>{t("player_medical_unavailable")}</p>}>
          <div class={styles.stats}>
            <div class={styles.stat}><span class={styles.statValue}>{medicalSamples().toLocaleString()}</span><span class={styles.statLabel}>{t("player_medical_samples")}</span></div>
            <div class={styles.stat}><span class={styles.statValue}>{incapacitations().toLocaleString()}</span><span class={styles.statLabel}>{t("player_medical_incapacitations")}</span><span class={styles.statNote}>{t("player_average_per_measured_mission", { value: average(incapacitations(), medicalMissions().length), count: medicalMissions().length })}</span></div>
          </div>
        </Show>
      </ProfilePanel>

      <ProfilePanel tab="player-other" active={activeTab()}>
        <div class={styles.sectionHeading}><h3>{t("player_other_stats")}</h3><span>{t("players_missions_count", { count: recordings().length })}</span></div>
        <div class={styles.tableScroll}>
          <table class={styles.table}>
            <thead><tr><th>{t("player_stat")}</th><th class={styles.num}>{t("player_total")}</th><th class={styles.num}>{t("player_average")}</th></tr></thead>
            <tbody>
              <For each={combatTotals()}>
                {(stat) => (
                  <tr>
                    <th scope="row">{stat.label}</th>
                    <td class={styles.num}>{stat.count ? stat.value.toLocaleString(locale()) : "—"}</td>
                    <td class={styles.num}>{stat.count ? average(stat.value, stat.count) : "—"}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <Show when={combatMissions().length}>
          <div class={styles.sectionHeading}><h3>{t("player_combat_by_mission")}</h3></div>
          <div class={styles.tableScroll}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th scope="col">{t("recording")}</th>
                  <th scope="col" class={styles.num}>{t("statistics_shots")}</th>
                  <th scope="col" class={styles.num}>{t("statistics_hits")}</th>
                  <th scope="col" class={styles.num}>{t("statistics_team_hits")}</th>
                  <Show when={!props.hideKillCount}><th scope="col" class={styles.num}>{t("player_longest_kill")}</th></Show>
                </tr>
              </thead>
              <tbody>
                <For each={combatMissions()}>
                  {(mission) => (
                    <tr>
                      <th scope="row">
                        <A class={styles.recordingLink} href={`/statistics?mission=${encodeURIComponent(mission.operationId)}`}>
                          {mission.missionName}
                        </A>
                      </th>
                      <td class={styles.num}>{mission.combat?.shots?.toLocaleString(locale()) ?? "—"}</td>
                      <td class={styles.num}>{mission.combat?.hits.toLocaleString(locale()) ?? "—"}</td>
                      <td class={styles.num}>{mission.combat?.teamHits.toLocaleString(locale()) ?? "—"}</td>
                      <Show when={!props.hideKillCount}><td class={styles.num}>{mission.combat?.longestKillDistance != null ? formatDistance(mission.combat.longestKillDistance) : "—"}</td></Show>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <p class={styles.emptyNote}>{t("player_combat_coverage_note")}</p>
        </Show>
      </ProfilePanel>
    </div>
  );
}

function ProfilePanel(props: { tab: ProfileTab; active: ProfileTab; children: JSX.Element }): JSX.Element {
  const selected = () => props.tab === props.active;
  return (
    <section
      role="tabpanel"
      id={`panel-${props.tab}`}
      aria-labelledby={`tab-${props.tab}`}
      class={styles.profileSection}
      tabIndex={0}
      hidden={!selected()}
    >
      <Show when={selected()}>{props.children}</Show>
    </section>
  );
}

function CountBars(props: { entries: [string, number][]; empty: string }): JSX.Element {
  const maximum = () => Math.max(1, ...props.entries.map(([, count]) => count));
  return (
    <Show when={props.entries.length} fallback={<p class={styles.emptyNote}>{props.empty}</p>}>
      <ul class={styles.countBars}>
        <For each={props.entries}>
          {([name, count]) => (
            <li>
              <span class={styles.countName}>{name}</span>
              <span class={styles.countTrack}>
                <span class={styles.countFill} style={{ width: `${count / maximum() * 100}%` }} />
              </span>
              <span class={styles.countValue}>{count}</span>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

function RecordingRow(props: { mission: PlayerMission; worldName: (name: string) => string; onOpen: (mission: Pick<PlayerMission, "operationId" | "missionName" | "filename" | "worldName" | "missionDuration">) => void; hideKillCount: boolean }): JSX.Element {
  const { t } = useI18n();
  return (
      <tr class={styles.row} data-testid={`player-recording-${props.mission.operationId}`} title={t("player_open_recording")} onClick={() => props.onOpen(props.mission)}>
      <td class={styles.mono}>{props.mission.date}</td>
      <td><A class={styles.recordingLink} href={`/recording/${encodeURIComponent(props.mission.operationId)}/${encodeURIComponent(props.mission.filename)}`} state={{ missionName: props.mission.missionName, worldName: props.mission.worldName, missionDuration: props.mission.missionDuration }} onClick={(event) => event.stopPropagation()}>{props.mission.missionName}</A></td>
      <td>{props.worldName(props.mission.worldName)}</td>
      <td style={{ color: sideColor(props.mission.side) }}>{props.mission.side ? sideLabel(props.mission.side) : ""}</td>
      <td>{props.mission.role}</td>
      <Show when={!props.hideKillCount}><td class={styles.num}>{props.mission.kills}</td><td class={styles.num}>{props.mission.deaths}</td></Show>
    </tr>
  );
}
