import type { JSX } from "solid-js";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { ApiClient, type AuditEntry } from "../../data/apiClient";
import { useI18n } from "../../hooks/useLocale";
import { RefreshCwIcon } from "../../components/Icons";
import { formatWhen, type AdminPanelProps } from "./ApiKeysPanel";
import styles from "./AdminPage.module.css";
import panel from "./AdminApiPanels.module.css";

const api = new ApiClient();

/** The number of audit entries on a page. */
export const AUDIT_PAGE_SIZE = 50;

/** AuditLogPanel pages through the audit log, newest first. */
export function AuditLogPanel(props: AdminPanelProps): JSX.Element {
  const { t } = useI18n();
  const [subject, setSubject] = createSignal("");
  const [action, setAction] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const [offset, setOffset] = createSignal(0);

  const query = createMemo(() => ({
    subject: subject().trim(),
    action: action().trim(),
    failed: failed(),
    limit: AUDIT_PAGE_SIZE,
    offset: offset(),
  }));

  const [page, { refetch }] = createResource(query, async (q) => {
    try {
      return { value: await api.getAuditLog(q) };
    } catch (err) {
      const error = props.describeError(err);
      props.notify("error", error);
      return { error };
    }
  });

  const entries = createMemo(() => page.latest?.value?.entries ?? []);
  const total = createMemo(() => page.latest?.value?.total ?? 0);

  function filter(set: (value: string) => void, value: string): void {
    set(value);
    setOffset(0);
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
        <button class={styles.bulkCancel} onClick={() => void refetch()} type="button" title={t("admin_audit_refresh")}>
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
            onChange={(e) => {
              setFailed(e.currentTarget.checked);
              setOffset(0);
            }}
          />
          <span>{t("admin_audit_failed_only")}</span>
        </label>
      </div>

      <div class={styles.rowList}>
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
            disabled={offset() === 0}
            onClick={() => setOffset((o) => Math.max(0, o - AUDIT_PAGE_SIZE))}
            type="button"
          >
            {t("admin_audit_prev")}
          </button>
          <span class={panel.meta}>
            {t("admin_audit_page", {
              from: offset() + 1,
              to: Math.min(offset() + AUDIT_PAGE_SIZE, total()),
              total: total(),
            })}
          </span>
          <button
            class={styles.bulkCancel}
            disabled={offset() + AUDIT_PAGE_SIZE >= total()}
            onClick={() => setOffset((o) => o + AUDIT_PAGE_SIZE)}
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
