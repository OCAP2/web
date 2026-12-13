import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from "solid-js";
import type { JSX } from "solid-js";
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { ApiClient, ApiError } from "../../data/apiClient";
import { playerPath } from "../../data/players";
import type { ArchiveStatistics, MissionStatistics, PlayerMission, StatisticsAsset, StatisticsCount, StatisticsWeapon, WorldInfo } from "../../data/types";
import { useI18n } from "../../hooks/useLocale";
import { useCustomize, useCustomizeReady } from "../../hooks/useCustomize";
import type { useI18n as useI18nHook } from "../../hooks/useLocale";
import { ArrowLeftIcon } from "../../components/Icons";
import { formatDuration as formatRecordedDuration } from "../recording-selector/helpers";
import { useDashboardUploadRevision } from "../recording-selector/DashboardLayout";
import styles from "./StatisticsPage.module.css";

type LoadState = "loading" | "ready" | "missing" | "failed";
type Translate = ReturnType<typeof useI18nHook>["t"];

const uidPattern = /^(?:\d{17}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const embeddedUidPattern = /\b\d{17}\b|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){2}[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** A build of month buckets suitable for a chronological archive activity chart. */
export function buildStatisticsTimeline(months: StatisticsCount[], limit = 12): StatisticsCount[] {
  const counts = new Map<string, number>();
  for (const { name, count } of months) {
    const key = name.slice(0, 7);
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) counts.set(key, (counts.get(key) ?? 0) + count);
  }
  const keys = [...counts.keys()].sort();
  const latest = keys[keys.length - 1];
  if (!latest || limit <= 0) return [];
  const [year, month] = latest.split("-").map(Number);
  return Array.from({ length: limit }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - (limit - index - 1), 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    return { name: key, count: counts.get(key) ?? 0 };
  });
}

function safeDisplayName(value: string, unknown: string): string {
  const cleaned = value.replace(embeddedUidPattern, "—").trim();
  return cleaned === "—" || uidPattern.test(value.trim()) ? unknown : cleaned;
}

function missionReplayPath(mission: Pick<MissionStatistics, "operationId" | "filename">): string {
  return `/recording/${encodeURIComponent(mission.operationId)}/${encodeURIComponent(mission.filename)}`;
}

export function StatisticsPage(): JSX.Element {
  const { t, locale } = useI18n();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const uploadRevision = useDashboardUploadRevision();
  const api = new ApiClient();
  const [archive, setArchive] = createSignal<ArchiveStatistics>();
  const [archiveState, setArchiveState] = createSignal<LoadState>("loading");
  const [mission, setMission] = createSignal<MissionStatistics>();
  const [missionState, setMissionState] = createSignal<LoadState>("loading");
  const [worlds, setWorlds] = createSignal<Map<string, string>>(new Map());

  const missionId = () => typeof params.mission === "string" ? params.mission : undefined;
  const formatNumber = (value: number, digits = 0) => new Intl.NumberFormat(locale(), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
  const formatDuration = (seconds: number) => {
    const totalMinutes = Math.max(0, Math.round(seconds / 60));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours ? `${formatNumber(hours)}h ${formatNumber(minutes)}m` : `${formatNumber(minutes)}m`;
  };
  const formatDistance = (distance?: number) => distance == null ? "—" : `${formatNumber(distance)} m`;
  const worldName = (name: string) => worlds().get(name) ?? name;

  createEffect(on([missionId, uploadRevision], ([id]) => {
    if (id) return;
    let active = true;
    setArchive(undefined);
    setArchiveState("loading");
    void api.getArchiveStatistics().then((data) => {
      if (!active) return;
      setArchive(data);
      setArchiveState("ready");
    }).catch(() => {
      if (active) setArchiveState("failed");
    });
    onCleanup(() => { active = false; });
  }));

  onMount(() => {
    let active = true;
    void api.getWorlds().then((entries: WorldInfo[]) => {
      if (active) setWorlds(new Map(entries.map(({ name, displayName }) => [name, displayName])));
    }).catch(() => undefined);
    onCleanup(() => { active = false; });
  });

  createEffect(on([missionId, uploadRevision], ([id]) => {
    if (!id) {
      setMission(undefined);
      setMissionState("ready");
      return;
    }
    let active = true;
    setMission(undefined);
    setMissionState("loading");
    void api.getMissionStatistics(id).then((data) => {
      if (!active) return;
      setMission(data);
      setMissionState("ready");
    }).catch((error: unknown) => {
      if (!active) return;
      setMissionState(error instanceof ApiError && error.status === 404 ? "missing" : "failed");
    });
    onCleanup(() => { active = false; });
  }));

  createEffect(on([mission, () => params.view], ([data, view]) => {
    if (!data || data.playbackReady === false) return;
    if (view === "events") {
      navigate(`${missionReplayPath(data)}?tab=events`, { replace: true });
    } else if (view === "weapons") {
      const frame = requestAnimationFrame(() => document.getElementById("mission-weapons-title")?.scrollIntoView?.());
      onCleanup(() => cancelAnimationFrame(frame));
    }
  }));

  return (
    <div class={styles.page} data-testid="statistics-page">
      <main class={styles.main}>
        <Show when={missionId()} fallback={
          <Switch>
            <Match when={archiveState() === "loading"}><StatusMessage message={t("statistics_loading")} /></Match>
            <Match when={archiveState() === "failed"}><StatusMessage message={t("statistics_failed")} /></Match>
            <Match when={!archive() || archiveState() === "missing"}><StatusMessage message={t("statistics_empty")} /></Match>
            <Match when={archive()}>{(data) => <ArchiveReport
              archive={data()}
              locale={locale()}
              formatNumber={formatNumber}
              formatDuration={formatDuration}
              formatDistance={formatDistance}
              worldName={worldName}
              t={t}
            />}</Match>
          </Switch>
        }>
          <Switch>
            <Match when={missionState() === "loading"}><StatusMessage message={t("statistics_loading")} /></Match>
            <Match when={missionState() === "missing"}><StatusMessage message={t("statistics_mission_not_found")} /></Match>
            <Match when={missionState() === "failed"}><StatusMessage message={t("statistics_mission_load_failed")} /></Match>
            <Match when={mission()?.playbackReady === false}>
              <div class={styles.content} data-testid="mission-statistics-unavailable">
                <A href="/statistics" class={styles.backLink}><ArrowLeftIcon />{t("archive_statistics_title")}</A>
                <StatusMessage message={t("statistics_playback_unavailable")} />
              </div>
            </Match>
            <Match when={mission()}>{(data) => <MissionReport
              mission={data()}
              locale={locale()}
              formatNumber={formatNumber}
              formatDuration={formatDuration}
              formatDistance={formatDistance}
              worldName={worldName}
              t={t}
            />}</Match>
          </Switch>
        </Show>
      </main>
    </div>
  );
}

interface TranslationProps {
  t: Translate;
}

function StatusMessage(props: { message: string }): JSX.Element {
  return <div class={styles.status} role="status">{props.message}</div>;
}

interface ArchiveReportProps extends TranslationProps {
  archive: ArchiveStatistics;
  locale: string;
  formatNumber: (value: number, digits?: number) => string;
  formatDuration: (seconds: number) => string;
  formatDistance: (distance?: number) => string;
  worldName: (name: string) => string;
}

function ArchiveReport(props: ArchiveReportProps): JSX.Element {
  const { t } = props;
  const recordings = () => props.archive.recordings;
  const perRecording = (value: number, count: number) => props.formatNumber(count ? value / count : 0, 1);
  const playerAverage = (value: number) => props.archive.playerRecordings
    ? t("statistics_average_per_player_recording", { value: perRecording(value, props.archive.playerRecordings) })
    : t("statistics_unavailable");
  const rosterCountKnown = () => props.archive.appearances > 0 || recordings() === 0 || props.archive.indexedRecordings === recordings();
  const timeline = () => buildStatisticsTimeline(props.archive.months);
  const maximum = () => Math.max(1, ...timeline().map(({ count }) => count));
  const months = () => new Set(timeline().map(({ name }) => name.slice(0, 4))).size > 1;
  const monthLabel = (key: string) => {
    const [year, month] = key.split("-").map(Number);
    const label = new Intl.DateTimeFormat(props.locale, { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
    return months() ? `${label} ${year}` : label;
  };
  const rankings = (items: StatisticsCount[], isMap = false) => [...items]
    .filter(({ name }) => !uidPattern.test(name.trim()))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .map((item) => ({ ...item, name: isMap ? props.worldName(item.name) : safeDisplayName(item.name, t("statistics_unavailable")) }));

  return (
    <div class={styles.content} data-testid="archive-statistics">
      <div class={styles.pageHeading}>
        <h1>{t("archive_statistics_title")}</h1>
        <p>{t("archive_statistics_summary")}</p>
      </div>
      <section aria-labelledby="archive-overview-title" class={styles.overview}>
        <div class={styles.sectionHeading}>
          <h2 id="archive-overview-title">{t("statistics_summary")}</h2>
          <span>{props.archive.indexedRecordings == null
            ? `${props.formatNumber(props.archive.recordings)} ${t("statistics_recordings")}`
            : t("statistics_index_coverage", {
              indexed: props.formatNumber(props.archive.indexedRecordings),
              total: props.formatNumber(props.archive.recordings),
            })}
          </span>
        </div>
        <div class={styles.kpis}>
          <Kpi label={t("statistics_recordings")} value={props.formatNumber(props.archive.recordings)} />
          <Kpi label={t("statistics_players")} value={rosterCountKnown() ? props.formatNumber(props.archive.players) : "—"} />
          <Kpi label={t("statistics_appearances")} value={rosterCountKnown() ? props.formatNumber(props.archive.appearances) : "—"} note={playerAverage(props.archive.appearances)} />
          <Kpi label={t("statistics_duration")} value={props.formatDuration(props.archive.durationSeconds)} note={recordings() ? t("statistics_average_duration", { value: props.formatDuration(props.archive.durationSeconds / recordings()) }) : t("statistics_unavailable")} />
        </div>
      </section>

      <section class={styles.section} aria-labelledby="archive-activity-title">
        <SectionHeading id="archive-activity-title" label={t("statistics_monthly_activity")} />
        <Show when={timeline().length > 0} fallback={<p class={styles.empty}>{t("statistics_unavailable")}</p>}>
          <div class={styles.timeline} role="list" aria-label={t("statistics_monthly_activity")}>
            <For each={timeline()}>
              {(month) => (
                <div class={styles.month} role="listitem" aria-label={`${monthLabel(month.name)}: ${month.count} ${t("statistics_count")}`}>
                  <span class={styles.monthCount}>{props.formatNumber(month.count)}</span>
                  <span class={styles.monthTrack}><span class={styles.monthBar} style={{ height: `${Math.max(4, month.count / maximum() * 100)}%` }} /></span>
                  <span class={styles.monthLabel}>{monthLabel(month.name)}</span>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>

      <section class={styles.section} aria-labelledby="archive-combat-title">
        <SectionHeading id="archive-combat-title" label={t("statistics_combat")} />
        <p class={styles.note}>{t("statistics_event_note")}</p>
        <div class={styles.kpis}>
          <Kpi label={t("statistics_combat_recordings")} value={props.formatNumber(props.archive.combatRecordings)} />
          <Kpi label={t("statistics_shots")} value={props.archive.shotRecordings > 0 ? props.formatNumber(props.archive.shots) : "—"} note={props.archive.shotRecordings > 0 ? t("statistics_average_per_recording", { value: perRecording(props.archive.shots, props.archive.shotRecordings) }) : t("statistics_unavailable")} />
          <Kpi label={t("statistics_hits")} value={props.archive.combatRecordings ? props.formatNumber(props.archive.hits) : "—"} note={props.archive.combatRecordings ? t("statistics_average_per_recording", { value: perRecording(props.archive.hits, props.archive.combatRecordings) }) : t("statistics_unavailable")} />
          <Kpi label={t("statistics_kills")} value={props.archive.appearances ? props.formatNumber(props.archive.kills) : "—"} note={playerAverage(props.archive.kills)} />
          <Kpi label={t("statistics_deaths")} value={props.archive.appearances ? props.formatNumber(props.archive.deaths) : "—"} note={playerAverage(props.archive.deaths)} />
          <Kpi label={t("statistics_team_hits")} value={props.archive.combatRecordings ? props.formatNumber(props.archive.teamHits) : "—"} />
          <Kpi label={t("statistics_team_kills")} value={props.archive.appearances ? props.formatNumber(props.archive.teamKills) : "—"} />
        </div>
      </section>

      <section class={styles.section} aria-labelledby="archive-medical-title">
        <SectionHeading id="archive-medical-title" label={t("statistics_medical")} />
        <div class={styles.kpis}>
          <Kpi label={t("statistics_medical_recordings")} value={props.formatNumber(props.archive.medicalRecordings)} />
          <Kpi label={t("statistics_incapacitations")} value={props.archive.medicalRecordings ? props.formatNumber(props.archive.incapacitations) : "—"} note={props.archive.medicalRecordings ? t("statistics_average_per_recording", { value: perRecording(props.archive.incapacitations, props.archive.medicalRecordings) }) : t("statistics_unavailable")} />
        </div>
      </section>

      <div class={styles.grid}>
        <RankedSection id="archive-maps-title" title={t("statistics_maps")} items={rankings(props.archive.maps, true)} formatNumber={props.formatNumber} t={t} />
        <RankedSection id="archive-roles-title" title={t("statistics_roles")} items={rankings(props.archive.roles)} formatNumber={props.formatNumber} t={t} />
        <RankedSection id="archive-groups-title" title={t("statistics_groups")} items={rankings(props.archive.groups)} formatNumber={props.formatNumber} t={t} />
        <RankedSection id="archive-authors-title" title={t("statistics_authors")} items={rankings(props.archive.authors)} formatNumber={props.formatNumber} t={t} />
      </div>

      <section class={styles.section} aria-labelledby="archive-weapons-title">
        <SectionHeading id="archive-weapons-title" label={t("statistics_weapons")} />
        <p class={styles.note}>{t("statistics_distance_note")}</p>
        <WeaponTable weapons={props.archive.weapons} formatNumber={props.formatNumber} formatDistance={props.formatDistance} t={t} />
      </section>

      <section class={styles.section} aria-labelledby="archive-assets-title">
        <SectionHeading id="archive-assets-title" label={t("statistics_assets")} />
        <AssetTable assets={props.archive.assets} formatNumber={props.formatNumber} t={t} />
      </section>
    </div>
  );
}

function Kpi(props: { label: string; value: string; note?: string }): JSX.Element {
  return <div class={styles.kpi}><span class={styles.kpiValue}>{props.value}</span><span class={styles.kpiLabel}>{props.label}</span><Show when={props.note}><span class={styles.kpiNote}>{props.note}</span></Show></div>;
}

function SectionHeading(props: { id: string; label: string }): JSX.Element {
  return <div class={styles.sectionHeading}><h2 id={props.id}>{props.label}</h2></div>;
}

const RANK_PREVIEW = 10;
const RANK_PAGE_SIZE = 50;

function RankedSection(props: { id: string; title: string; items: StatisticsCount[]; formatNumber: (value: number) => string; t: Translate }): JSX.Element {
  const [expanded, setExpanded] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const [offset, setOffset] = createSignal(0);
  const maximum = () => props.items[0]?.count || 1;
  const matching = () => {
    const term = search().trim().toLocaleLowerCase();
    return term ? props.items.filter(({ name }) => name.toLocaleLowerCase().includes(term)) : props.items;
  };
  const visible = () => expanded()
    ? matching().slice(offset(), offset() + RANK_PAGE_SIZE)
    : props.items.slice(0, RANK_PREVIEW);

  const toggle = () => {
    setExpanded((open) => !open);
    setSearch("");
    setOffset(0);
  };

  return (
    <section class={styles.section} aria-labelledby={props.id}>
      <div class={styles.sectionHeading}>
        <h2 id={props.id}>{props.title}</h2>
        <Show when={props.items.length > RANK_PREVIEW}>
          <button type="button" class={styles.rankButton} aria-expanded={expanded()} onClick={toggle}>
            {expanded() ? props.t("statistics_show_top") : props.t("statistics_show_all", { count: props.formatNumber(props.items.length) })}
          </button>
        </Show>
      </div>
      <Show when={expanded()}>
        <input
          type="search"
          class={styles.rankSearch}
          aria-label={`${props.t("statistics_search_entries")} · ${props.title}`}
          placeholder={props.t("statistics_search_entries")}
          value={search()}
          onInput={(event) => {
            setSearch(event.currentTarget.value);
            setOffset(0);
          }}
        />
      </Show>
      <Show when={visible().length > 0} fallback={<p class={styles.empty}>{props.t("statistics_unavailable")}</p>}>
        <ol class={styles.ranking} start={offset() + 1}>
          <For each={visible()}>
            {(item) => (
              <li>
                <span class={styles.rankName} title={item.name}>{item.name}</span>
                <span class={styles.rankTrack} aria-hidden="true"><span class={styles.rankBar} style={{ width: `${Math.max(2, item.count / maximum() * 100)}%` }} /></span>
                <span class={styles.rankCount}>{props.formatNumber(item.count)}</span>
              </li>
            )}
          </For>
        </ol>
      </Show>
      <Show when={expanded() && matching().length > RANK_PAGE_SIZE}>
        <div class={styles.rankPagination}>
          <button type="button" class={styles.rankButton} disabled={offset() === 0} onClick={() => setOffset(offset() - RANK_PAGE_SIZE)}>{props.t("player_previous_page")}</button>
          <span aria-live="polite">{props.t("statistics_page_entries", {
            start: props.formatNumber(offset() + 1),
            end: props.formatNumber(Math.min(matching().length, offset() + RANK_PAGE_SIZE)),
            total: props.formatNumber(matching().length),
          })}</span>
          <button type="button" class={styles.rankButton} disabled={offset() + RANK_PAGE_SIZE >= matching().length} onClick={() => setOffset(offset() + RANK_PAGE_SIZE)}>{props.t("player_next_page")}</button>
        </div>
      </Show>
    </section>
  );
}

function WeaponTable(props: { weapons: StatisticsWeapon[]; formatNumber: (value: number) => string; formatDistance: (distance?: number) => string; showPlayers?: boolean; t: Translate }): JSX.Element {
  const weapons = () => [...props.weapons].sort((a, b) => b.kills - a.kills || b.hits - a.hits || a.name.localeCompare(b.name));
  return (
    <Show when={weapons().length > 0} fallback={<p class={styles.empty}>{props.t("statistics_unavailable")}</p>}>
      <div class={styles.tableScroll}>
        <table class={styles.table}>
          <thead><tr>
            <th scope="col">{props.t("statistics_weapon")}</th>
            <th scope="col" class={styles.number}>{props.t("statistics_hits")}</th>
            <th scope="col" class={styles.number}>{props.t("statistics_kills")}</th>
            <th scope="col" class={styles.number}>{props.t("statistics_hit_distance")}</th>
            <th scope="col" class={styles.number}>{props.t("statistics_kill_distance")}</th>
            <th scope="col" class={styles.number}>{props.t("statistics_team_hits")}</th>
            <th scope="col" class={styles.number}>{props.t("statistics_team_kills")}</th>
            <Show when={props.showPlayers}><th scope="col">{props.t("statistics_players")}</th></Show>
          </tr></thead>
          <tbody><For each={weapons()}>{(weapon) => <WeaponRow weapon={weapon} formatNumber={props.formatNumber} formatDistance={props.formatDistance} showPlayers={props.showPlayers} t={props.t} />}</For></tbody>
        </table>
      </div>
    </Show>
  );
}

function WeaponRow(props: { weapon: StatisticsWeapon; formatNumber: (value: number) => string; formatDistance: (distance?: number) => string; showPlayers?: boolean; t: Translate }): JSX.Element {
  const shooters = () => props.weapon.players ?? [];
  const optionalCount = (value?: number) => value == null ? "—" : props.formatNumber(value);
  return (
    <tr>
      <th scope="row">{safeDisplayName(props.weapon.name, props.t("statistics_unavailable"))}</th>
      <td class={styles.number}>{props.formatNumber(props.weapon.hits)}</td>
      <td class={styles.number}>{props.formatNumber(props.weapon.kills)}</td>
      <td class={styles.number}>{props.formatDistance(props.weapon.averageHitDistance)}</td>
      <td class={styles.number}>{props.formatDistance(props.weapon.averageKillDistance)}</td>
      <td class={styles.number}>{optionalCount(props.weapon.teamHits)}</td>
      <td class={styles.number}>{optionalCount(props.weapon.teamKills)}</td>
      <Show when={props.showPlayers}>
        <td>
          <Show when={shooters().length > 0} fallback="—">
            <details class={styles.weaponPlayers}>
              <summary>{props.t("statistics_players")} ({props.formatNumber(shooters().length)})</summary>
              <ul>
                <For each={shooters()}>{(player) => (
                  <li>{safeDisplayName(player.name, props.t("statistics_unavailable"))} · {props.t("statistics_hits")} {props.formatNumber(player.hits)} · {props.t("statistics_kills")} {props.formatNumber(player.kills)}</li>
                )}</For>
              </ul>
            </details>
          </Show>
        </td>
      </Show>
    </tr>
  );
}

function AssetTable(props: { assets: StatisticsAsset[]; formatNumber: (value: number) => string; t: Translate }): JSX.Element {
  const assets = () => [...props.assets].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return (
    <Show when={assets().length > 0} fallback={<p class={styles.empty}>{props.t("statistics_unavailable")}</p>}>
      <div class={styles.tableScroll}>
        <table class={styles.table}>
          <thead><tr><th scope="col">{props.t("statistics_asset")}</th><th scope="col">{props.t("statistics_class")}</th><th scope="col" class={styles.number}>{props.t("statistics_count")}</th></tr></thead>
          <tbody>
            <For each={assets()}>
              {(asset) => (
                <tr>
                  <th scope="row">{safeDisplayName(asset.name, props.t("statistics_unavailable"))}</th>
                  <td class={styles.code}>{safeDisplayName(asset.className, props.t("statistics_unavailable"))}</td>
                  <td class={styles.number}>{props.formatNumber(asset.count)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}

interface MissionReportProps extends TranslationProps {
  mission: MissionStatistics;
  locale: string;
  formatNumber: (value: number, digits?: number) => string;
  formatDuration: (seconds: number) => string;
  formatDistance: (distance?: number) => string;
  worldName: (name: string) => string;
}

function MissionReport(props: MissionReportProps): JSX.Element {
  const { t } = props;
  const customize = useCustomize();
  const customizeReady = useCustomizeReady();
  const hideKillCount = () => !customizeReady() || customize().disableKillCount === true;
  const mission = () => props.mission;
  const players = () => [...mission().players].sort((a, b) => a.name.localeCompare(b.name));
  const commanders = () => players().filter((player) => player.participation?.commander);
  const totals = () => players().reduce((sum, player) => ({
    shots: sum.shots + (player.combat?.shots ?? 0),
    hits: sum.hits + (player.combat?.hits ?? 0),
    kills: sum.kills + player.kills,
    deaths: sum.deaths + player.deaths,
    teamHits: sum.teamHits + (player.combat?.teamHits ?? 0),
    teamKills: sum.teamKills + player.teamKills,
  }), { shots: 0, hits: 0, kills: 0, deaths: 0, teamHits: 0, teamKills: 0 });
  const author = () => mission().author ? safeDisplayName(mission().author!, t("statistics_unavailable")) : t("statistics_unavailable");
  const dateLabel = () => {
    const raw = mission().date;
    const date = new Date(`${raw.slice(0, 10)}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? raw : new Intl.DateTimeFormat(props.locale, { dateStyle: "medium", timeZone: "UTC" }).format(date);
  };

  return (
    <div class={styles.content} data-testid="mission-statistics">
      <A href="/statistics" class={styles.backLink}><ArrowLeftIcon />{t("archive_statistics_title")}</A>
      <section class={styles.missionHeader} aria-labelledby="mission-statistics-title">
        <div class={styles.missionTitle}>
          <div>
            <h2 id="mission-statistics-title">{safeDisplayName(mission().missionName, t("statistics_mission_report"))}</h2>
            <p>{props.worldName(mission().worldName)} <span aria-hidden="true">·</span> {dateLabel()}</p>
          </div>
          <div class={styles.replayActions}>
            <A href={missionReplayPath(mission())} state={{ missionName: mission().missionName, worldName: mission().worldName, missionDuration: mission().missionDuration }} class={styles.replayLink}>{t("statistics_open_replay")}</A>
            <A href={`${missionReplayPath(mission())}?tab=events`} state={{ missionName: mission().missionName, worldName: mission().worldName, missionDuration: mission().missionDuration }} class={styles.eventsLink}>{t("statistics_mission_events")}</A>
          </div>
        </div>
        <dl class={styles.missionMeta}>
          <Show when={mission().tag}><div><dt>{t("tag")}</dt><dd>{mission().tag}</dd></div></Show>
          <div><dt>{t("statistics_mission_author")}</dt><dd>{author()}</dd></div>
          <div><dt>{t("statistics_mission_duration")}</dt><dd>{props.formatDuration(mission().missionDuration)}</dd></div>
          <div><dt>{t("statistics_players")}</dt><dd>{mission().players.length || mission().indexReady ? props.formatNumber(mission().players.length) : "—"}</dd></div>
          <Show when={commanders().length > 0}>
            <div>
              <dt>{t("statistics_mission_commanders")}</dt>
              <dd>{commanders().map((player) => safeDisplayName(player.name, t("statistics_unavailable"))).join(", ")}</dd>
            </div>
          </Show>
        </dl>
        <Show when={mission().indexReady === false}>
          <p class={styles.note} role="status">{t("statistics_index_pending")}</p>
        </Show>
      </section>

      <section class={styles.section} aria-labelledby="mission-summary-title">
        <SectionHeading id="mission-summary-title" label={t("statistics_mission_summary")} />
        <p class={styles.note}>{t("statistics_event_note")}</p>
        <div class={styles.kpis}>
          <Kpi label={t("statistics_shots")} value={players().some((player) => player.combat?.shots != null) ? props.formatNumber(totals().shots) : "—"} />
          <Kpi label={t("statistics_hits")} value={players().some((player) => player.combat) ? props.formatNumber(totals().hits) : "—"} />
          <Kpi label={t("statistics_kills")} value={mission().players.length ? props.formatNumber(totals().kills) : "—"} />
          <Kpi label={t("statistics_deaths")} value={mission().players.length ? props.formatNumber(totals().deaths) : "—"} />
          <Kpi label={t("statistics_team_hits")} value={players().some((player) => player.combat) ? props.formatNumber(totals().teamHits) : "—"} />
          <Kpi label={t("statistics_team_kills")} value={mission().players.length ? props.formatNumber(totals().teamKills) : "—"} />
        </div>
      </section>

      <section class={styles.section} aria-labelledby="mission-weapons-title">
        <SectionHeading id="mission-weapons-title" label={t("statistics_weapons")} />
        <p class={styles.note}>{t("statistics_distance_note")}</p>
        <WeaponTable weapons={mission().weapons} formatNumber={props.formatNumber} formatDistance={props.formatDistance} showPlayers={!hideKillCount()} t={t} />
      </section>

      <section class={styles.section} aria-labelledby="mission-assets-title">
        <SectionHeading id="mission-assets-title" label={t("statistics_assets")} />
        <AssetTable assets={mission().assets} formatNumber={props.formatNumber} t={t} />
      </section>

      <section class={styles.section} aria-labelledby="mission-roster-title">
        <SectionHeading id="mission-roster-title" label={t("statistics_mission_players")} />
        <Show when={players().length > 0} fallback={<p class={styles.empty}>{t("statistics_unavailable")}</p>}>
          <div class={styles.tableScroll}>
            <table class={styles.table}>
              <thead><tr>
                <th scope="col">{t("statistics_mission_player")}</th>
                <th scope="col">{t("statistics_mission_group")}</th>
                <th scope="col">{t("player_role")}</th>
                <th scope="col">{t("player_side")}</th>
                <th scope="col" class={styles.number}>{t("statistics_play_time")}</th>
                <th scope="col" class={styles.number}>{t("statistics_distance_traveled")}</th>
                <th scope="col" class={styles.number}>{t("statistics_shots")}</th>
                <th scope="col" class={styles.number}>{t("statistics_hits")}</th>
                <Show when={!hideKillCount()}><th scope="col" class={styles.number}>{t("statistics_kills")}</th><th scope="col" class={styles.number}>{t("statistics_deaths")}</th></Show>
                <th scope="col" class={styles.number}>{t("statistics_team_hits")}</th>
                <Show when={!hideKillCount()}><th scope="col" class={styles.number}>{t("statistics_team_kills")}</th><th scope="col" class={styles.number}>{t("player_vehicle_kills")}</th></Show>
              </tr></thead>
              <tbody><For each={players()}>{(player) => <MissionPlayerRow player={player} t={t} formatNumber={props.formatNumber} formatDistance={props.formatDistance} hideKillCount={hideKillCount()} />}</For></tbody>
            </table>
          </div>
        </Show>
      </section>
    </div>
  );
}

function MissionPlayerRow(props: { player: PlayerMission; t: Translate; formatNumber: (value: number) => string; formatDistance: (distance?: number) => string; hideKillCount: boolean }): JSX.Element {
  const playerName = () => safeDisplayName(props.player.name, props.t("statistics_unavailable"));
  const playTime = () => props.player.participation?.playTimeSeconds;
  return (
    <tr>
      <th scope="row"><A href={playerPath({ uid: props.player.uid, name: props.player.name })}>{playerName()}</A></th>
      <td>{safeDisplayName(props.player.group, "—")}</td>
      <td>{safeDisplayName(props.player.role, "—")}</td>
      <td>{safeDisplayName(props.player.side, "—")}</td>
      <td class={styles.number}>{playTime() == null ? "—" : formatRecordedDuration(playTime()!)}</td>
      <td class={styles.number}>{props.formatDistance(props.player.participation?.distanceTraveledMeters)}</td>
      <td class={styles.number}>{props.player.combat?.shots == null ? "—" : props.formatNumber(props.player.combat.shots)}</td>
      <td class={styles.number}>{props.player.combat ? props.formatNumber(props.player.combat.hits) : "—"}</td>
      <Show when={!props.hideKillCount}><td class={styles.number}>{props.formatNumber(props.player.kills)}</td><td class={styles.number}>{props.formatNumber(props.player.deaths)}</td></Show>
      <td class={styles.number}>{props.player.combat ? props.formatNumber(props.player.combat.teamHits) : "—"}</td>
      <Show when={!props.hideKillCount}><td class={styles.number}>{props.formatNumber(props.player.teamKills)}</td><td class={styles.number}>{props.formatNumber(props.player.vehicleKills)}</td></Show>
    </tr>
  );
}
