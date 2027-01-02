import { onMount, onCleanup, createSignal, createMemo, createEffect, batch, untrack, Show } from "solid-js";
import type { JSX } from "solid-js";
import { useParams, useNavigate, useLocation } from "@solidjs/router";
import type { WorldConfig } from "../../data/types";
import { ApiClient } from "../../data/apiClient";
import { useAuth } from "../../hooks/useAuth";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { PlaybackEngine } from "../../playback/engine";
import { MarkerManager } from "../../playback/markerManager";
import { formatElapsedTime } from "../../playback/time";
import type { TimeMode } from "../../playback/time";
import { LeafletRenderer } from "../../renderers/leaflet/leafletRenderer";
import { CanvasLeafletRenderer } from "../../renderers/leaflet/canvasLeafletRenderer";
import type { MapRenderer } from "../../renderers/renderer.interface";
import { EngineProvider } from "../../hooks/useEngine";
import { RendererProvider } from "../../hooks/useRenderer";
import { useI18n } from "../../hooks/useLocale";
import { OcapLogoSvg } from "../recording-selector/OcapLogoSvg";
import { formatDuration } from "../recording-selector/helpers";
import loadingStyles from "../LoadingTransition.module.css";
import { MapContainer } from "./components/MapContainer";
import { TopBar } from "./components/TopBar";
import { SidePanel } from "./components/SidePanel";
import { BottomBar } from "./components/BottomBar";
import { MapControls } from "./components/MapControls";
import { Dev3DPanel } from "./components/Dev3DPanel";
import { GridSharePanel } from "./components/GridSharePanel";
import { AboutModal } from "./components/AboutModal";
import { CounterDisplay } from "./components/CounterDisplay";
import { FollowIndicator } from "./components/FollowIndicator";
import { Hint, showHint, hintMessage, hintVisible } from "./components/Hint";
import { BlacklistIndicator } from "./components/BlacklistIndicator";
import type { FocusRange } from "./components/FocusToolbar";
import {
  registerShortcuts,
  unregisterShortcuts,
  leftPanelVisible,
  activePanelTab,
  setActivePanelTab,
  setLeftPanelVisible,
  setEditingFocusForShortcuts,
  setFocusShortcutCallbacks,
  activeSide,
  setActiveSide,
} from "./shortcuts";
import { loadBookmarks } from "./bookmarks";
import {
  asDeepLinkTab,
  cancelThrottledDeepLink,
  readDeepLink,
  writeDeepLinkThrottled,
  type DeepLinkState,
  type GridShare,
} from "./deepLink";
import { loadRecording } from "./loadRecording";
import { useRenderBridge } from "./useRenderBridge";
import {
  altitude3DEnabled,
  buildingModels3DEnabled,
  engine3D,
  firelines3DEnabled,
  labels3DEnabled,
  modelYard3DEnabled,
  occludeIcons3DEnabled,
  setModelYard3DEnabled,
  sky3DEnabled,
  terrain3DEnabled,
  terrain3DExaggeration,
  terrainOnlyPicking3DEnabled,
  terrainQualityFor,
  terrainWireframe3DEnabled,
  textures3DEnabled,
  unitModels3DEnabled,
  vegetationModels3DEnabled,
} from "./viewOptions";

interface LocationState {
  missionName?: string;
  worldName?: string;
  missionDuration?: number;
}

export function RecordingPlayback(): JSX.Element {
  const params = useParams<{ id: string; name: string }>();
  const navigate = useNavigate();
  const location = useLocation<LocationState>();
  const { t } = useI18n();
  const { authenticated } = useAuth();
  const api = new ApiClient();
  const rendererParam = new URLSearchParams(window.location.search).get("renderer");
  const renderer: MapRenderer = rendererParam === "dom"
    ? new LeafletRenderer()
    : new CanvasLeafletRenderer();
  const engine = new PlaybackEngine(renderer);
  const markerManager = new MarkerManager(renderer);
  const [worldConfig, setWorldConfig] = createSignal<WorldConfig | undefined>(
    undefined,
  );
  const [missionName, setMissionName] = createSignal("");
  const [recordingId, setRecordingId] = createSignal<string | null>(null);
  const [recordingFilename, setRecordingFilename] = createSignal<string | null>(null);
  const [aboutOpen, setAboutOpen] = createSignal(false);
  const [extensionVersion, setExtensionVersion] = createSignal<string | undefined>(undefined);
  const [addonVersion, setAddonVersion] = createSignal<string | undefined>(undefined);
  const [recordingServerVersion, setRecordingServerVersion] = createSignal<string | undefined>(undefined);
  const [recordingServerCommit, setRecordingServerCommit] = createSignal<string | undefined>(undefined);
  const [loading, setLoading] = createSignal(true);
  const [blacklist, setBlacklist] = createSignal<Set<number>>(new Set());
  const [markerCounts, setMarkerCounts] = createSignal<Map<number, number>>(new Map());
  const [timeMode, setTimeMode] = createSignal<TimeMode>("elapsed");
  const [focusRange, setFocusRange] = createSignal<FocusRange | null>(null);
  const [sharedGrid, setSharedGrid] = createSignal<GridShare | null>(null);
  const playbackRange = () => sharedGrid()?.range ?? focusRange();
  const [editingFocus, setEditingFocus] = createSignal(false);
  const narrowPlayback = useMediaQuery("(max-width: 640px)");
  const [focusDraft, setFocusDraft] = createSignal<FocusRange | null>(null);
  const [showFullTimeline, setShowFullTimeline] = createSignal(false);

  const locState = () => location.state as LocationState | undefined;

  const mapName = createMemo(() => worldConfig()?.worldName ?? "");
  const duration = createMemo(() =>
    formatElapsedTime(engine.endFrame(), engine.captureDelayMs()),
  );

  const toggleBlacklist = async (playerEntityId: number) => {
    const rid = recordingId()!;

    const current = blacklist();
    const isBlacklisted = current.has(playerEntityId);

    try {
      if (isBlacklisted) {
        await api.removeMarkerBlacklist(rid, playerEntityId);
      } else {
        await api.addMarkerBlacklist(rid, playerEntityId);
      }

      const next = new Set(current);
      if (isBlacklisted) {
        next.delete(playerEntityId);
      } else {
        next.add(playerEntityId);
      }
      setBlacklist(next);
      markerManager.setBlacklist(next);
    } catch {
      // API call failed — leave state unchanged
    }
  };

  useRenderBridge(engine, renderer, markerManager, timeMode);

  // Sync 3D view tickboxes to the renderer whenever any 3D preference changes.
  createEffect(() => {
    renderer.set3DOptions?.({
      terrain: terrain3DEnabled(),
      terrainExaggeration: terrain3DExaggeration(),
      terrainQuality: terrainQualityFor(worldConfig()),
      sky: sky3DEnabled(),
      altitude: altitude3DEnabled(),
      firelines: firelines3DEnabled(),
      engine: engine3D(),
      unitModels: unitModels3DEnabled(),
      buildingModels: buildingModels3DEnabled(),
      vegetationModels: vegetationModels3DEnabled(),
      textures3D: textures3DEnabled(),
      labels: labels3DEnabled(),
      terrainWireframe: terrainWireframe3DEnabled(),
      terrainOnlyPicking: terrainOnlyPicking3DEnabled(),
      occludeIcons: occludeIcons3DEnabled(),
      modelYard: modelYard3DEnabled(),
    });
  });

  // ─── Focus editing callbacks (defined before onMount so shortcuts can reference them) ───

  const setFocusIn = () => {
    setFocusDraft((d) => ({ ...d!, inFrame: Math.min(engine.currentFrame(), d!.outFrame - 1) }));
  };

  const setFocusOut = () => {
    setFocusDraft((d) => ({ ...d!, outFrame: Math.max(engine.currentFrame(), d!.inFrame + 1) }));
  };

  const cancelFocus = () => {
    setEditingFocus(false);
    setFocusDraft(null);
  };

  // Whether playback is held in the focus range (not editing, not full timeline)
  const focusConstrained = () =>
    !editingFocus() && !showFullTimeline() && !!playbackRange();

  // Moves playback to any frame, for a shared link or a chat message. A frame
  // outside the saved focus implies FULL mode, restored before seeking so the
  // focus effect cannot move playback back into the range.
  const seekAnywhere = (frame: number) => {
    const range = playbackRange();
    if (range && focusConstrained() && (frame < range.inFrame || frame > range.outFrame)) {
      setShowFullTimeline(true);
    }
    engine.seekTo(frame);
  };

  onMount(() => {
    registerShortcuts(engine);
    setFocusShortcutCallbacks({
      onSetIn: setFocusIn,
      onSetOut: setFocusOut,
      onCancel: cancelFocus,
    });

    const id = decodeURIComponent(params.id);
    void (async () => {
      let rec;
      try {
        rec = await api.getRecording(id);
      } catch {
        showHint(t("recording_not_found"));
        setLoading(false);
        return;
      }
      try {
        const result = await loadRecording(
          api, engine, markerManager, rec,
          (world) => setWorldConfig(world),
        );
        setWorldConfig(result.worldConfig);
        setMissionName(result.missionName);
        setRecordingId(result.recordingId);
        setRecordingFilename(result.recordingFilename);
        setExtensionVersion(result.extensionVersion);
        setAddonVersion(result.addonVersion);
        setRecordingServerVersion(result.serverVersion);
        setRecordingServerCommit(result.serverCommit);

        // Initialize focus range from recording metadata
        if (rec.focusStart != null && rec.focusEnd != null) {
          setFocusRange({ inFrame: rec.focusStart, outFrame: rec.focusEnd });
          engine.seekTo(rec.focusStart);
        }

        // Bookmarks are keyed on the recording file, so they follow the
        // recording rather than the URL it was opened from.
        loadBookmarks(result.recordingFilename ?? params.name ?? null);

        // A shared link is restored after the recording is in place, and after
        // any focus range has already seeked, so the link wins over the default
        // start position rather than racing it.
        // readDeepLink has already dropped anything that is not a real tab or
        // side, so nothing here needs a cast.
        const link = readDeepLink();
        if (link.tab) setActivePanelTab(link.tab);
        if (link.side) setActiveSide(link.side);
        const grid = link.grid;
        if (grid && grid.cell.x < result.worldConfig.worldSize && grid.cell.y < result.worldConfig.worldSize && (!grid.range || grid.range.inFrame <= engine.endFrame())) {
          const share = grid.range
            ? { ...grid, range: { inFrame: grid.range.inFrame, outFrame: Math.min(grid.range.outFrame, engine.endFrame()) } }
            : grid;
          batch(() => {
            setSharedGrid(share);
            engine.unfollowEntity();
            renderer.setLayerVisible("grid", true);
            renderer.setSelectedGrid(share.cell, true);
            seekAnywhere(link.frame ?? share.range?.inFrame ?? engine.currentFrame());
          });
        } else {
          if (link.frame !== undefined) seekAnywhere(link.frame);
          if (link.unit !== undefined && engine.entityManager.getEntity(link.unit)) {
            engine.followEntity(link.unit);
          }
        }

        // Fetch marker blacklist (non-fatal)
        try {
          const ids = await api.getMarkerBlacklist(result.recordingId);
          const blSet = new Set(ids);
          setBlacklist(blSet);
          markerManager.setBlacklist(blSet);
          setMarkerCounts(markerManager.getMarkerCountsByPlayer());
        } catch {
          // Blacklist unavailable — not critical
        }
      } catch (err) {
        console.error("Failed to load recording:", err);
        showHint(t("load_failed"));
      } finally {
        setLoading(false);
      }
    })();
  });

  const stylesReady = createMemo(() => renderer.mapStyles().length > 0);
  let url3DApplied = false;
  let urlStyleApplied = false;
  createEffect(() => {
    const camera = sharedGrid()?.camera;
    if (camera && stylesReady() && renderer.supports3D?.()) {
      untrack(() => renderer.restoreGridCamera?.(camera));
    }
    const styles = renderer.mapStyles();
    if (styles.length > 0 && renderer.supports3D?.()) {
      const search = new URLSearchParams(window.location.search);
      const preset = search.get("preset3d");
      const styleParam = search.get("style");
      const yardParam = search.get("yard");
      if (!urlStyleApplied && styleParam) {
        const idx = styles.findIndex(
          (s) => s.available && s.label.toLowerCase().includes(styleParam.toLowerCase()),
        );
        if (idx >= 0) {
          urlStyleApplied = true;
          untrack(() => renderer.setMapStyle(idx));
        }
      }
      if (!url3DApplied && (preset || yardParam === "1")) {
        url3DApplied = true;
        untrack(() => {
          if (yardParam === "1") {
            setModelYard3DEnabled(true);
          }
          if (!renderer.is3DMode?.()) {
            renderer.set3DMode?.(true);
          }
        });
      }
    }
  });

  const currentDeepLinkState = (): DeepLinkState => {
    const followed = engine.followTarget();
    return {
      frame: engine.currentFrame(),
      unit: followed === null || sharedGrid() ? undefined : followed,
      tab: asDeepLinkTab(activePanelTab()),
      side: activeSide(),
      grid: sharedGrid() ?? undefined,
    };
  };

  // Keep the URL describing what is on screen, so a copied address is a working
  // link without anyone pressing anything. replaceState, so scrubbing does not
  // fill the back button, and throttled, because the playhead is a
  // requestAnimationFrame signal and browsers rate limit replaceState hard
  // enough to throw.
  createEffect(() => {
    if (loading()) return;
    writeDeepLinkThrottled(currentDeepLinkState());
  });

  onCleanup(() => {
    unregisterShortcuts();
    // Stop the throttle before the page goes: a queued write firing after
    // navigation would rewrite the URL of wherever the viewer landed next.
    cancelThrottledDeepLink();
    loadBookmarks(null);
    markerManager.clear();
    engine.dispose();
    renderer.dispose();
    document.documentElement.style.removeProperty("--pb-bottom-height");
  });

  // Sync editing state to shortcuts module + adjust bottom bar height
  createEffect(() => {
    const editing = editingFocus();
    setEditingFocusForShortcuts(editing);
    const compact = narrowPlayback();
    document.documentElement.style.setProperty(
      "--pb-bottom-height",
      editing ? (compact ? "184px" : "130px") : (compact ? "148px" : "94px"),
    );
  });

  // Clamp playback to focus range when constrained (not editing, not full timeline)
  createEffect(() => {
    if (!focusConstrained()) return;
    const frame = engine.currentFrame();
    const range = playbackRange()!;
    if (frame >= range.outFrame && engine.isPlaying()) {
      engine.pause();
    }
    const clamped = Math.max(range.inFrame, Math.min(range.outFrame, frame));
    if (clamped !== frame) {
      engine.seekTo(clamped);
    }
  });

  // ─── Focus editing actions (start / save / clear) ───

  const startFocusEdit = () => {
    setEditingFocus(true);
    const current = focusRange();
    setFocusDraft(current ? { ...current } : { inFrame: 0, outFrame: engine.endFrame() });
  };

  const saveFocus = async () => {
    const draft = focusDraft()!;
    const rid = recordingId()!;
    try {
      await api.editRecording(rid, { focusStart: draft.inFrame, focusEnd: draft.outFrame });
      setFocusRange({ ...draft });
    } catch (e) {
      console.error("Failed to save focus range:", e);
      return;
    }
    setEditingFocus(false);
    setFocusDraft(null);
  };

  const clearFocus = async () => {
    const rid = recordingId()!;
    try {
      await api.editRecording(rid, { focusStart: null, focusEnd: null });
      setFocusRange(null);
    } catch (e) {
      console.error("Failed to clear focus range:", e);
      return;
    }
    setEditingFocus(false);
    setFocusDraft(null);
  };

  return (
    <EngineProvider engine={engine}>
      <RendererProvider renderer={renderer}>
        <MapContainer renderer={renderer} worldConfig={worldConfig()} />
        <TopBar
          missionName={missionName}
          mapName={mapName}
          duration={duration}
          recordingId={recordingId}
          recordingFilename={recordingFilename}
          worldConfig={worldConfig}
          timeMode={timeMode}
          onTimeMode={setTimeMode}
          shareState={() => {
            const state = currentDeepLinkState();
            if (state.grid) state.grid = { ...state.grid, camera: renderer.getGridCamera?.() };
            return state;
          }}
          onInfoClick={() => setAboutOpen(true)}
          onBack={() => navigate("/")}
        />
        <SidePanel
          visible={leftPanelVisible}
          onToggle={() => setLeftPanelVisible((v) => !v)}
          activeTab={activePanelTab}
          onTabChange={setActivePanelTab}
          blacklist={blacklist}
          markerCounts={markerCounts}
          isAdmin={authenticated}
          onToggleBlacklist={toggleBlacklist}
          onSeek={seekAnywhere}
        />
        <BottomBar
          panelOpen={leftPanelVisible}
          onTogglePanel={() => setLeftPanelVisible((v) => !v)}
          timeMode={timeMode}
          focusRange={playbackRange}
          editingFocus={editingFocus}
          focusDraft={focusDraft}
          onDraftChange={setFocusDraft}
          showFullTimeline={showFullTimeline}
          onToggleFullTimeline={() => setShowFullTimeline((v) => !v)}
          constrainToFocus={focusConstrained}
          isAdmin={() => authenticated() && !sharedGrid()?.range}
          onStartFocusEdit={startFocusEdit}
          onSetIn={setFocusIn}
          onSetOut={setFocusOut}
          onClearFocus={clearFocus}
          onCancelFocus={cancelFocus}
          onSaveFocus={saveFocus}
        />
        <MapControls />
        <Dev3DPanel
          worldConfig={worldConfig}
          recordingFilename={recordingFilename}
          onApplySharedLink={({ frame, grid }) => {
            batch(() => {
              if (frame !== undefined) seekAnywhere(frame);
              if (grid) {
                setSharedGrid(grid);
                engine.unfollowEntity();
                renderer.setLayerVisible("grid", true);
                renderer.setSelectedGrid(grid.cell, !grid.camera);
                if (grid.camera && renderer.supports3D?.()) {
                  renderer.restoreGridCamera?.(grid.camera);
                }
              }
            });
          }}
        />
        <GridSharePanel ready={() => !loading() && recordingId() !== null} shared={sharedGrid} onClear={() => {
          if (sharedGrid()?.range) setShowFullTimeline(true);
          setSharedGrid(null);
          renderer.setSelectedGrid(null);
        }} />
        <CounterDisplay />
        <AboutModal
          open={aboutOpen}
          onClose={() => setAboutOpen(false)}
          extensionVersion={extensionVersion}
          addonVersion={addonVersion}
          recordingServerVersion={recordingServerVersion}
          recordingServerCommit={recordingServerCommit}
        />
        <FollowIndicator />
        <Show when={authenticated() && blacklist().size > 0}>
          <BlacklistIndicator
            blacklist={blacklist}
            markerCounts={markerCounts}
          />
        </Show>
        <Hint message={hintMessage} visible={hintVisible} />
        <div
          class={loadingStyles.loadingScreen}
          data-testid="loading-screen"
          style={{
            opacity: loading() ? 1 : 0,
            "pointer-events": loading() ? "auto" : "none",
          }}
        >
          <div class={loadingStyles.loadingContent}>
            <div class={loadingStyles.loadingLogo}>
              <OcapLogoSvg size={56} />
            </div>
            <div class={loadingStyles.loadingTitle}>
              {t("loading_mission")} {locState()?.missionName ?? ""}
            </div>
            <div class={loadingStyles.loadingSubtitle}>
              {locState()?.worldName ?? ""} &middot; {formatDuration(locState()?.missionDuration ?? 0)}
            </div>
            <div class={loadingStyles.loadingBarTrack}>
              <div class={loadingStyles.loadingBarFill} />
            </div>
            <div class={loadingStyles.loadingHint}>{t("initializing_engine")}</div>
          </div>
        </div>
      </RendererProvider>
    </EngineProvider>
  );
}
