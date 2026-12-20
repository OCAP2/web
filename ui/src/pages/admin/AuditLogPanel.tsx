import type { JSX } from "solid-js";
import { batch, createMemo, createResource, createSignal, For, Show } from "solid-js";
import { ApiClient, type AuditEntry } from "../../data/apiClient";
import { useI18n } from "../../hooks/useLocale";
import { RefreshCwIcon } from "../../components/Icons";
import { formatWhen, type AdminPanelProps } from "./ApiKeysPanel";
import styles from "./AdminPage.module.css";
import panel from "./AdminApiPanels.module.css";

const api = new ApiClient();

/** The number of audit entries on a page. */
export const AUDIT_PAGE_SIZE = 50;

/** An older page: the entries before `beforeId`, out of the newest page's total. */
interface AuditCursor {
  beforeId: number;
  total: number;
}

/** AuditLogPanel pages through the audit log, newest first. */
export function AuditLogPanel(props: AdminPanelProps): JSX.Element {
  const { t } = useI18n();
  const [subject, setSubject] = createSignal("");
  const [action, setAction] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  // The cursors that lead to the shown page; empty on the newest one.
  const [cursors, setCursors] = createSignal<AuditCursor[]>([]);

  const query = createMemo(() => ({
    subject: subject().trim(),
    action: action().trim(),
    failed: failed(),
    cursors: cursors(),
  }));

  const [page, { refetch }] = createResource(query, async ({ cursors: path, ...filters }) => {
    const cursor = path[path.length - 1] as AuditCursor | undefined;
    try {
      const value = await api.getAuditLog({ ...filters, limit: AUDIT_PAGE_SIZE, beforeId: cursor?.beforeId });
      return { value, start: path.length * AUDIT_PAGE_SIZE, total: cursor?.total ?? value.total };
    } catch (err) {
      const error = props.describeError(err);
      props.notify("error", error);
      return { error };
    }
  });

  const entries = createMemo(() => page.latest?.value?.entries ?? []);
  const total = createMemo(() => page.latest?.total ?? 0);
  const start = createMemo(() => page.latest?.start ?? 0);
  const older = createMemo(() => page.latest?.value?.nextBeforeId);

  function filter<T>(set: (value: T) => void, value: T): void {
    batch(() => {
      set(value);
      setCursors([]);
    });
  }

  return (
    <div class={styles.panel}>
      <div class={styles.panelHeader}>
        <div>
          <div class={styles.panelTitleRow}>
            <div class={styles.panelTitle}>{t("admin_nav_audit")}</div>
            <Show when={page()?.value}><div class={styles.countPill}>{total()}</div></Show>
          </div>
          <div class={styles.panelSubtitle}>{t("admin_audit_subtitle")}</div>
        </div>
        <button class={styles.bulkCancel} onClick={() => setCursors([])} type="button" title={t("admin_audit_refresh")}>
          <RefreshCwIcon size={12} /> {t("admin_audit_refresh")}
        </button>
      </div>

      <div class={styles.toolbar}>
        <input
          class={panel.input}
          value={subject()}
          onInput={(e) => filter(setSubject, e.currentTarget.value)}
          placeholder={t("admin_audit_subject_placeholder")}
        />
        <input
          class={panel.input}
          value={action()}
          onInput={(e) => filter(setAction, e.currentTarget.value)}
          placeholder={t("admin_audit_action_placeholder")}
        />
        <label class={panel.check}>
          <input
            type="checkbox"
            checked={failed()}
            onChange={(e) => filter(setFailed, e.currentTarget.checked)}
          />
          <span>{t("admin_audit_failed_only")}</span>
        </label>
      </div>

      <div class={`${styles.rowList} ${panel.tableScroll}`}>
        <Show when={page()?.error} keyed>
          {(error) => (
            <div role="alert" class={styles.noMatches}>
              {error} <button type="button" class={styles.bulkCancel} onClick={() => void refetch()}>{t("retry")}</button>
            </div>
          )}
        </Show>
        <Show when={page()?.value}>
          <Show when={entries().length > 0} fallback={<div class={styles.noMatches}>{t("admin_audit_empty")}</div>}>
            <table class={panel.table}>
              <thead>
                <tr>
                  <th>{t("admin_audit_col_time")}</th>
                  <th>{t("admin_audit_col_who")}</th>
                  <th>{t("admin_audit_col_action")}</th>
                  <th>{t("admin_audit_col_result")}</th>
                </tr>
              </thead>
              <tbody>
                <For each={entries()}>{(entry) => <AuditRow entry={entry} />}</For>
              </tbody>
            </table>
          </Show>
        </Show>
      </div>

      <Show when={total() > 0}>
        <div class={panel.pager}>
          <button
            class={styles.bulkCancel}
            disabled={page.loading || start() === 0}
            onClick={() => setCursors((path) => path.slice(0, -1))}
            type="button"
          >
            {t("admin_audit_prev")}
          </button>
          <span class={panel.meta}>
            <Show when={entries().length > 0}>
              {t("admin_audit_page", { from: start() + 1, to: start() + entries().length, total: total() })}
            </Show>
          </span>
          <button
            class={styles.bulkCancel}
            disabled={page.loading || !older()}
            onClick={() => setCursors((path) => [...path, { beforeId: older()!, total: total() }])}
            type="button"
          >
            {t("admin_audit_next")}
          </button>
        </div>
      </Show>
    </div>
  );
}

function AuditRow(props: { entry: AuditEntry }): JSX.Element {
  const args = (): string => {
    const value = props.entry.arguments;
    return value && Object.keys(value).length > 0 ? JSON.stringify(value) : "";
  };
  return (
    <tr>
      <td class={panel.nowrap}>{formatWhen(props.entry.at)}</td>
      <td>
        <div>{props.entry.subject}</div>
        <div class={panel.meta}>
          {props.entry.role}
          {props.entry.clientIp ? ` · ${props.entry.clientIp}` : ""}
        </div>
      </td>
      <td>
        <div class={panel.mono}>{props.entry.action}</div>
        <Show when={args()}>
          <div class={`${panel.meta} ${panel.args}`} title={args()}>
            {args()}
          </div>
        </Show>
      </td>
      <td class={panel.nowrap}>
        <span class={`${panel.status} ${props.entry.ok ? panel.statusActive : panel.statusRevoked}`}>
          {props.entry.status}
          {props.entry.errorCode ? ` ${props.entry.errorCode}` : ""}
        </span>
        <div class={panel.meta}>{props.entry.durationMs} ms</div>
      </td>
    </tr>
  );
}
