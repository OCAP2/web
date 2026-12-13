import { createContext, useContext, createSignal, onMount, onCleanup } from "solid-js";
import type { JSX } from "solid-js";
import type { Accessor } from "solid-js";
import { ApiClient } from "../data/apiClient";
import type { CustomizeConfig } from "../data/apiClient";

interface CustomizeState {
  config: Accessor<CustomizeConfig>;
  ready: Accessor<boolean>;
}

const CustomizeContext = createContext<CustomizeState>();

/**
 * Provider that fetches /api/v1/customize on mount and shares the config app-wide.
 */
export function CustomizeProvider(props: {
  children: JSX.Element;
}): JSX.Element {
  const [config, setConfig] = createSignal<CustomizeConfig>({});
  const [ready, setReady] = createSignal(false);
  let appliedProps: string[] = [];
  const originalTitle = document.title;
  let titleOverridden = false;
  let mounted = true;

  onMount(async () => {
    try {
      const api = new ApiClient();
      const data = await api.getCustomize();
      if (!mounted) return;
      if (!data.enabled) {
        // disableKillCount is a privacy toggle and hideMapFilters is a layout
        // preference — neither is a branding option, so honor them even when
        // customize itself is not enabled.
        const fallback: CustomizeConfig = {};
        if (data.disableKillCount) fallback.disableKillCount = true;
        if (data.hideMapFilters) fallback.hideMapFilters = true;
        if (Object.keys(fallback).length > 0) setConfig(fallback);
        setReady(true);
        return;
      }
      setConfig(data);
      setReady(true);

      if (data.pageTitle) {
        document.title = data.pageTitle;
        titleOverridden = true;
      }

      // Apply CSS variable overrides to :root
      if (data.cssOverrides) {
        const style = document.documentElement.style;
        for (const [prop, value] of Object.entries(data.cssOverrides)) {
          if (prop.startsWith("--")) {
            style.setProperty(prop, value);
            appliedProps.push(prop);
          }
        }
      }
    } catch (err) {
      console.error("Failed to fetch customize config:", err);
    }
  });

  onCleanup(() => {
    mounted = false;
    const style = document.documentElement.style;
    for (const prop of appliedProps) {
      style.removeProperty(prop);
    }
    appliedProps = [];
    if (titleOverridden) {
      document.title = originalTitle;
      titleOverridden = false;
    }
  });

  return (
    <CustomizeContext.Provider value={{ config, ready }}>
      {props.children}
    </CustomizeContext.Provider>
  );
}

function useCustomizeContext(): CustomizeState {
  const ctx = useContext(CustomizeContext);
  if (!ctx) {
    throw new Error("useCustomize must be used within a CustomizeProvider");
  }
  return ctx;
}

/**
 * Hook to access customize settings from any component within the CustomizeProvider.
 */
export function useCustomize(): Accessor<CustomizeConfig> {
  return useCustomizeContext().config;
}

/**
 * Reports whether /api/v1/customize has resolved successfully. Privacy gates
 * stay closed while this is false (loading or failed).
 */
export function useCustomizeReady(): Accessor<boolean> {
  return useCustomizeContext().ready;
}
