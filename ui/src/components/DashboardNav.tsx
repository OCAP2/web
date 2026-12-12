import type { JSX } from "solid-js";
import { A, useLocation } from "@solidjs/router";
import { useI18n } from "../hooks/useLocale";
import { basePath } from "../data/basePath";
import styles from "./DashboardNav.module.css";

/** Primary navigation shared by the mission roster, player roster and statistics pages. */
export function DashboardNav(): JSX.Element {
  const { t } = useI18n();
  const location = useLocation();
  const current = () => {
    const path = location.pathname.replace(/\/$/, "") || "/";
    const prefix = basePath.replace(/\/$/, "");
    return prefix && (path === prefix || path.startsWith(`${prefix}/`))
      ? path.slice(prefix.length) || "/"
      : path;
  };

  return (
    <nav class={styles.nav} aria-label={t("dashboard_navigation")} data-testid="dashboard-nav">
      <A href="/" end aria-current={current() === "/" ? "page" : undefined}>{t("dashboard_missions")}</A>
      <A href="/players" aria-current={current().startsWith("/players") ? "page" : undefined}>{t("dashboard_players")}</A>
      <A href="/statistics" aria-current={current() === "/statistics" ? "page" : undefined}>{t("dashboard_statistics")}</A>
    </nav>
  );
}
