import type { JSX } from "solid-js";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { ApiClient, getAuthToken, type ApiKeyRecord, type ApiKeyTool } from "../../data/apiClient";
import {
  createdKeys,
  creatingKey,
  dismissKeySecret,
  forgetRejectedSession,
  issueKey,
  newKeySecret,
} from "../../data/newKeySecret";
import { useI18n } from "../../hooks/useLocale";
import { CopyIcon, LockIcon, PlusIcon, TrashIcon } from "../../components/Icons";
import { ConfirmDialog } from "./ConfirmDialog";
import styles from "./AdminPage.module.css";
import panel from "./AdminApiPanels.module.css";

const api = new ApiClient();

/** The expiry choices, in days; 0 never expires. */
export const EXPIRY_DAYS = [0, 30, 90, 365];

const DAY_MS = 24 * 60 * 60 * 1000;

export type Notify = (kind: "success" | "warn" | "error", message: string) => void;

export interface AdminPanelProps {
  notify: Notify;
  describeError: (err: unknown) => string;
}

/** formatWhen shows an RFC 3339 time in the reader's locale. */
export function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** toolAllowed reports whether a key of role may be limited to tool. */
export function toolAllowed(role: string, tool: ApiKeyTool): boolean {
  return role === "admin" || tool.access !== "admin";
}

/** expiresAt turns an expiry choice into the RFC 3339 time to send. */
export function expiresAt(days: number, now: number): string {
  return days > 0 ? new Date(now + days * DAY_MS).toISOString() : "";
}

/** ApiKeysPanel lists, creates and revokes the managed API keys. */
export function ApiKeysPanel(props: AdminPanelProps): JSX.Element {
  const { t } = useI18n();
  const [name, setName] = createSignal("");
  const [role, setRole] = createSignal("viewer");
  const [days, setDays] = createSignal(0);
  const [tools, setTools] = createSignal<string[]>([]);
  const [toolsOpen, setToolsOpen] = createSignal(false);
  const [unrestricted, setUnrestricted] = createSignal(false);
  const [showInactive, setShowInactive] = createSignal(false);
  const [revoking, setRevoking] = createSignal<ApiKeyRecord | null>(null);
  const [lostKey, setLostKey] = createSignal("");
  const [copyFailed, setCopyFailed] = createSignal(false);

  // A request the server refuses for the session ends the session's
  // one-time secret: the key it shows must not outlive the admin's access.
  const [list, { refetch }] = createResource(createdKeys, async () => {
    const session = getAuthToken();
    try {
      return { value: await api.getApiKeys() };
    } catch (err) {
      forgetRejectedSession(err, session);
      const error = props.describeError(err);
      props.notify("error", error);
      return { error };
    }
  });

  const keys = createMemo(() => list()?.value?.keys ?? []);
  const active = createMemo(() => keys().filter((k) => k.status === "active"));
  const shown = createMemo(() => (showInactive() ? keys() : active()));
  const offeredTools = createMemo(() => (list()?.value?.tools ?? []).filter((tool) => toolAllowed(role(), tool)));
  const configKeys = createMemo(() => list()?.value?.configKeys ?? { admin: 0, viewer: 0 });

  function chooseRole(next: string): void {
    setRole(next);
    setUnrestricted(false);
    const allowed = new Set(offeredTools().map((tool) => tool.name));
    const prev = tools();
    const kept = prev.filter((tool) => allowed.has(tool));
    setTools(kept);
    if (prev.length > 0 && kept.length === 0) {
      setToolsOpen(true);
    }
  }

  function toggleTool(tool: string): void {
    setUnrestricted(false);
    setTools((prev) => (prev.includes(tool) ? prev.filter((n) => n !== tool) : [...prev, tool]));
  }

  // One secret is held at a time: another key would replace it unread.
  const canCreate = (): boolean =>
    name().trim() !== "" && !creatingKey() && newKeySecret() === null && (unrestricted() || tools().length > 0);

  async function create(): Promise<void> {
    if (!canCreate()) return;
    try {
      const created = await issueKey(() =>
        api.createApiKey({
          name: name().trim(),
          role: role(),
          tools: tools(),
          expiresAt: expiresAt(days(), Date.now()),
        }),
      );
      if (!created.retained) {
        const warning = t("admin_keys_secret_lost", { name: created.key.name, prefix: created.key.prefix });
        setLostKey(warning);
        props.notify("error", warning);
        return;
      }
      setName("");
      setTools([]);
      setUnrestricted(false);
      props.notify("success", t("admin_keys_toast_created", { name: created.key.name }));
    } catch (err) {
      props.notify("error", props.describeError(err));
    }
  }

  async function revoke(key: ApiKeyRecord): Promise<void> {
    setRevoking(null);
    const session = getAuthToken();
    try {
      await api.revokeApiKey(key.id);
      props.notify("success", t("admin_keys_toast_revoked", { name: key.name }));
      await refetch();
    } catch (err) {
      forgetRejectedSession(err, session);
      props.notify("error", props.describeError(err));
    }
  }

  async function copySecret(value: string): Promise<void> {
    try {
      // Without a clipboard API, as over plain HTTP, this throws too.
      await navigator.clipboard.writeText(value);
      setCopyFailed(false);
      props.notify("success", t("admin_toast_copied"));
    } catch {
      setCopyFailed(true);
      props.notify("warn", t("admin_keys_copy_failed"));
    }
  }

  function dismissSecret(): void {
    setCopyFailed(false);
    dismissKeySecret();
  }

  return (
    <div class={styles.panel}>
      <div class={styles.panelHeader}>
        <div>
          <div class={styles.panelTitleRow}>
            <div class={styles.panelTitle}>{t("admin_nav_api_keys")}</div>
            <Show when={list()?.value}><div class={styles.countPill}>{active().length}</div></Show>
          </div>
          <div class={styles.panelSubtitle}>{t("admin_keys_subtitle")}</div>
          <Show when={configKeys().admin + configKeys().viewer > 0}>
            <div class={panel.note}>
              {t("admin_keys_config_note", { admin: configKeys().admin, viewer: configKeys().viewer })}
            </div>
          </Show>
        </div>
      </div>

      <div class={styles.addBar}>
        <div class={panel.formRow}>
          <label class={panel.field}>
            <span class={panel.label}>{t("admin_keys_name")}</span>
            <input
              class={panel.input}
              value={name()}
              maxLength={64}
              onInput={(e) => setName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
              placeholder={t("admin_keys_name_placeholder")}
            />
          </label>
          <label class={panel.field}>
            <span class={panel.label}>{t("admin_keys_role")}</span>
            <select class={panel.select} value={role()} onChange={(e) => chooseRole(e.currentTarget.value)}>
              <option value="viewer">{t("admin_keys_role_viewer")}</option>
              <option value="admin">{t("admin_keys_role_admin")}</option>
            </select>
          </label>
          <label class={panel.field}>
            <span class={panel.label}>{t("admin_keys_expires")}</span>
            <select class={panel.select} value={days()} onChange={(e) => setDays(Number(e.currentTarget.value))}>
              <For each={EXPIRY_DAYS}>
                {(d) => (
                  <option value={d}>{d === 0 ? t("admin_keys_never") : t("admin_keys_days", { count: d })}</option>
                )}
              </For>
            </select>
          </label>
          <button class={styles.addBtn} onClick={() => void create()} disabled={!canCreate()} type="button">
            <PlusIcon size={14} />
            <span>{t("admin_keys_create")}</span>
          </button>
        </div>

        <Show when={offeredTools().length > 0}>
          <button
            class={`${styles.bulkToggle} ${toolsOpen() ? styles.bulkToggleActive : ""}`}
            onClick={() => setToolsOpen((open) => !open)}
            type="button"
          >
            <span>
              {t("admin_keys_tools")}
              {tools().length > 0 ? ` (${tools().length})` : ""}
            </span>
          </button>
          <Show when={toolsOpen()}>
            <div class={panel.tools}>
              <div class={panel.note}>{t("admin_keys_tools_hint")}</div>
              <div class={panel.toolGrid}>
                <For each={offeredTools()}>
                  {(tool) => (
                    <label class={panel.tool} title={tool.title}>
                      <input
                        type="checkbox"
                        checked={tools().includes(tool.name)}
                        onChange={() => toggleTool(tool.name)}
                      />
                      <span>{tool.name}</span>
                    </label>
                  )}
                </For>
              </div>
            </div>
          </Show>
        </Show>

        <label class={panel.check}>
          <input
            type="checkbox"
            checked={unrestricted()}
            onChange={(e) => {
              setUnrestricted(e.currentTarget.checked);
              if (e.currentTarget.checked) setTools([]);
            }}
          />
          <span>{t("admin_keys_allow_all")}</span>
        </label>

        <Show when={lostKey()}><div role="alert" class={panel.note}>{lostKey()}</div></Show>
        <Show when={newKeySecret()}>
          {(value) => (
            <div class={panel.secret} role="alert">
              <div class={panel.secretText}>
                <div class={panel.secretTitle}>{t("admin_keys_secret_title")}</div>
                <div class={panel.note}>{t("admin_keys_secret_body")}</div>
                <Show when={copyFailed()} fallback={<code class={panel.secretValue}>{value()}</code>}>
                  <div class={panel.note}>{t("admin_keys_copy_failed")}</div>
                  <input
                    class={`${panel.input} ${panel.secretInput}`}
                    value={value()}
                    readOnly
                    aria-label={t("admin_keys_secret_title")}
                    ref={(el) => queueMicrotask(() => el.select())}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                </Show>
              </div>
              <div class={panel.secretActions}>
                <button class={styles.bulkSubmit} onClick={() => void copySecret(value())} type="button">
                  <CopyIcon size={12} /> {t("admin_keys_copy")}
                </button>
                <button class={styles.bulkCancel} onClick={dismissSecret} type="button">
                  {t("admin_keys_done")}
                </button>
              </div>
            </div>
          )}
        </Show>
      </div>

      <div class={styles.toolbar}>
        <label class={panel.check}>
          <input
            type="checkbox"
            checked={showInactive()}
            onChange={(e) => setShowInactive(e.currentTarget.checked)}
          />
          <span>{t("admin_keys_show_inactive")}</span>
        </label>
      </div>

      <div class={styles.rowList}>
        <Show when={!list.loading}>
          <Show when={list()?.error} keyed>
            {(error) => (
              <div role="alert" class={styles.noMatches}>
                {error} <button type="button" class={styles.bulkCancel} onClick={() => void refetch()}>{t("retry")}</button>
              </div>
            )}
          </Show>
          <Show when={list()?.value}>
            <Show when={shown().length > 0} fallback={<div class={styles.noMatches}>{t("admin_keys_empty")}</div>}>
              <For each={shown()}>
                {(key) => <KeyRow key={key} onRevoke={() => setRevoking(key)} />}
              </For>
            </Show>
          </Show>
        </Show>
      </div>

      <Show when={revoking()} keyed>
        {(key) => (
          <ConfirmDialog
            title={t("admin_keys_confirm_title")}
            body={
              <>
                <span class={styles.dialogBodyEmphasis}>{key.name}</span> {t("admin_keys_confirm_body")}
              </>
            }
            confirmLabel={t("admin_keys_confirm")}
            cancelLabel={t("admin_confirm_cancel")}
            onCancel={() => setRevoking(null)}
            onConfirm={() => void revoke(key)}
          />
        )}
      </Show>
    </div>
  );
}

function KeyRow(props: { key: ApiKeyRecord; onRevoke: () => void }): JSX.Element {
  const { t } = useI18n();
  const statusClass = (): string => {
    switch (props.key.status) {
      case "active":
        return panel.statusActive;
      case "expired":
        return panel.statusExpired;
      default:
        return panel.statusRevoked;
    }
  };
  const meta = (): string => {
    const parts = [t("admin_keys_created", { date: formatWhen(props.key.createdAt), by: props.key.createdBy })];
    parts.push(props.key.lastUsedAt
      ? t("admin_keys_last_used", { date: formatWhen(props.key.lastUsedAt) })
      : t("admin_keys_never_used"));
    if (props.key.expiresAt) parts.push(t("admin_keys_expires_on", { date: formatWhen(props.key.expiresAt) }));
    return parts.join(" · ");
  };
  return (
    <div class={panel.keyRow}>
      <div class={panel.keyIcon}>
        <LockIcon size={14} />
      </div>
      <div class={styles.rowMain}>
        <div class={styles.rowName}>
          <span class={styles.rowNameText}>{props.key.name}</span>
          <span class={`${panel.status} ${statusClass()}`}>
            {t(`admin_keys_status_${props.key.status}`)}
          </span>
          <span class={styles.idChip}>{props.key.role}</span>
          <span class={styles.idChip}>{props.key.prefix}…</span>
        </div>
        <div class={panel.meta}>{meta()}</div>
        <div class={panel.meta}>
          {props.key.tools.length > 0 ? props.key.tools.join(", ") : t("admin_keys_all_tools")}
        </div>
      </div>
      <Show when={props.key.status === "active"} fallback={<span />}>
        <button class={styles.removeBtn} onClick={props.onRevoke} type="button" title={t("admin_keys_revoke")}>
          <TrashIcon size={13} />
        </button>
      </Show>
    </div>
  );
}
