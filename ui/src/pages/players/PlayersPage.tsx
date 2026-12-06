import { createEffect, createSignal, For, Match, Show, Switch, on, onCleanup, onMount } from "solid-js";
import type { JSX } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { ApiClient, ApiError } from "../../data/apiClient";
import { playerKey } from "../../data/players";
import type { PlayerMission, PlayerProfile, PlayerRef, PlayerSummary, Side } from "../../data/types";
import { useI18n } from "../../hooks/useLocale";
import { SIDE_COLORS_UI, SIDE_LABELS } from "../../config/sideColors";
import { ArrowLeftIcon, SearchIcon, UsersIcon } from "../../components/Icons";
import styles from "./PlayersPage.module.css";

/** Wait for typing to pause before searching on the server. */
export const PLAYER_SEARCH_DEBOUNCE_MS = 250;
/** Players listed at once. */
const PLAYER_RESULTS = 50;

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

/** Kills per death, counting no deaths as one. */
export function killDeathRatio(kills: number, deaths: number): string {
  return (kills / Math.max(deaths, 1)).toFixed(2);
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
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const api = new ApiClient();

  const [search, setSearch] = createSignal("");
  const [query, setQuery] = createSignal("");
  // Results and profiles are kept per query and per player, so a response
  // that arrives after the user moved on only fills its own entry. Each entry
  // takes the answer to the last request made for it: going back to a player
  // asks again, and the earlier answer can arrive last.
  const [results, setResults] = createSignal<Record<string, PlayerSummary[]>>({});
  const [profiles, setProfiles] = createSignal<Record<string, ProfileState>>({});
  const searchRequest = lastRequests();
  const profileRequest = lastRequests();
  const [worldNames, setWorldNames] = createSignal(new Map<string, string>());

  const param = (value: string | string[] | undefined): string | undefined => (typeof value === "string" ? value : undefined);
  const selected = (): PlayerRef => ({ uid: param(params.uid), name: param(params.name) });
  const selectedKey = () => playerKey(selected());
  const players = () => results()[query()];
  const profile = () => profiles()[selectedKey()];
  const readyProfile = () => {
    const state = profile();
    return state?.status === "ready" ? state.profile : undefined;
  };

  onMount(() => {
    void api.getWorlds().catch(() => []).then((worlds) => {
      setWorldNames(new Map(worlds.map((w) => [w.name, w.displayName])));
    });
  });

  createEffect(on(query, (q) => {
    const current = searchRequest(q);
    void api.searchPlayers(q, PLAYER_RESULTS).catch(() => []).then((found) => {
      if (current()) setResults((r) => ({ ...r, [q]: found }));
    });
  }));

  createEffect(on(selectedKey, (key) => {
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
    searchTimer = setTimeout(() => setQuery(value.trim()), PLAYER_SEARCH_DEBOUNCE_MS);
  };
  onCleanup(() => clearTimeout(searchTimer));

  const openRecording = (mission: PlayerMission) => {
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
      <header class={styles.header}>
        <button class={styles.backBtn} onClick={() => navigate("/")} title={t("back_to_recordings")} data-testid="players-back">
          <ArrowLeftIcon size={16} />
        </button>
        <UsersIcon />
        <h1 class={styles.title}>{t("players_title")}</h1>
      </header>

      <div class={styles.body}>
        <aside class={styles.listPane}>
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
                          data-testid={`player-${player.uid ?? player.name}`}
                          onClick={() => setParams({ uid: player.uid, name: player.uid ? undefined : player.name })}
                        >
                          <span class={styles.listName}>{player.name}</span>
                          <span class={styles.listMeta}>
                            {t("players_missions_count", { count: player.missions })} · {player.kills}/{player.deaths}
                            <Show when={!player.uid}>
                              <span class={styles.listTag}>{t("player_no_steam_id")}</span>
                            </Show>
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
          <Switch fallback={<div class={styles.hint}>{t("players_select_hint")}</div>}>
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
              {(p) => <ProfileView profile={p()} worldName={worldName} onOpen={openRecording} />}
            </Match>
          </Switch>
        </main>
      </div>
    </div>
  );
}

function ProfileView(props: {
  profile: PlayerProfile;
  worldName: (name: string) => string;
  onOpen: (mission: PlayerMission) => void;
}): JSX.Element {
  const { t } = useI18n();
  const sides = () => Object.entries(props.profile.sides).sort((a, b) => b[1] - a[1]);
  const stats = () => [
    { label: t("player_missions"), value: String(props.profile.missions) },
    { label: t("profile_kills"), value: String(props.profile.kills) },
    { label: t("profile_deaths"), value: String(props.profile.deaths) },
    { label: t("player_kd"), value: killDeathRatio(props.profile.kills, props.profile.deaths) },
    { label: t("player_vehicle_kills"), value: String(props.profile.vehicleKills) },
    { label: t("player_team_kills"), value: String(props.profile.teamKills) },
  ];

  return (
    <div class={styles.profile} data-testid="player-profile">
      <div class={styles.profileHeader}>
        <h2 class={styles.profileName}>{props.profile.name}</h2>
        <div class={styles.profileIdentity} data-testid="player-identity">
          <Show when={props.profile.uid} fallback={t("player_matched_by_name")}>
            {(uid) => (
              <>
                {t("player_steam_id")} <span class={styles.uid}>{uid()}</span>
              </>
            )}
          </Show>
        </div>
        <Show when={props.profile.aliases.length > 0}>
          <div class={styles.profileIdentity} data-testid="player-aliases">
            {t("player_other_names")}: {props.profile.aliases.join(", ")}
          </div>
        </Show>
        <div class={styles.profileDates}>
          {t("player_first_played")} {props.profile.firstPlayed} · {t("player_last_played")} {props.profile.lastPlayed}
        </div>
      </div>

      <div class={styles.stats}>
        <For each={stats()}>
          {(stat) => (
            <div class={styles.stat}>
              <span class={styles.statValue}>{stat.value}</span>
              <span class={styles.statLabel}>{stat.label}</span>
            </div>
          )}
        </For>
      </div>

      <Show when={sides().length > 0}>
        <div class={styles.sectionTitle}>{t("player_sides")}</div>
        <div class={styles.sides}>
          <For each={sides()}>
            {([side, count]) => (
              <span class={styles.side} style={{ color: sideColor(side), "border-color": sideColor(side) }}>
                {sideLabel(side)} · {count}
              </span>
            )}
          </For>
        </div>
      </Show>

      <div class={styles.sectionTitle}>{t("player_recordings")}</div>
      <table class={styles.table}>
        <thead>
          <tr>
            <th>{t("date")}</th>
            <th>{t("recording")}</th>
            <th>{t("map")}</th>
            <th>{t("player_side")}</th>
            <th>{t("player_role")}</th>
            <th class={styles.num}>{t("profile_kills")}</th>
            <th class={styles.num}>{t("profile_deaths")}</th>
          </tr>
        </thead>
        <tbody>
          <For each={props.profile.recordings}>
            {(mission) => (
              <tr
                class={styles.row}
                data-testid={`player-recording-${mission.operationId}`}
                title={t("player_open_recording")}
                onClick={() => props.onOpen(mission)}
              >
                <td class={styles.mono}>{mission.date}</td>
                <td>{mission.missionName}</td>
                <td>{props.worldName(mission.worldName)}</td>
                <td style={{ color: sideColor(mission.side) }}>{mission.side ? sideLabel(mission.side) : ""}</td>
                <td>{mission.role}</td>
                <td class={styles.num}>{mission.kills}</td>
                <td class={styles.num}>{mission.deaths}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}
