import type { JSX } from "solid-js";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { ApiClient, type ApiKeyRecord, type ApiKeyTool } from "../../data/apiClient";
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
  const [showInactive, setShowInactive] = createSignal(false);
  const [secret, setSecret] = createSignal<string | null>(null);
  const [revoking, setRevoking] = createSignal<ApiKeyRecord | null>(null);
  const [busy, setBusy] = createSignal(false);

  const [list, { refetch }] = createResource(async () => {
    try {
      return await api.getApiKeys();
    } catch (err) {
      props.notify("error", props.describeError(err));
      return undefined;
    }
  });

  const keys = createMemo(() => list()?.keys ?? []);
  const active = createMemo(() => keys().filter((k) => k.status === "active"));
  const shown = createMemo(() => (showInactive() ? keys() : active()));
  const offeredTools = createMemo(() => (list()?.tools ?? []).filter((tool) => toolAllowed(role(), tool)));
  const configKeys = createMemo(() => list()?.configKeys ?? { admin: 0, viewer: 0 });

  function chooseRole(next: string): void {
    setRole(next);
    const allowed = new Set(offeredTools().map((tool) => tool.name));
    setTools((prev) => prev.filter((tool) => allowed.has(tool)));
  }

  function toggleTool(tool: string): void {
    setTools((prev) => (prev.includes(tool) ? prev.filter((n) => n !== tool) : [...prev, tool]));
  }

  async function create(): Promise<void> {
    const keyName = name().trim();
    if (!keyName || busy()) return;
    setBusy(true);
    try {
      const created = await api.createApiKey({
        name: keyName,
        role: role(),
        tools: tools(),
        expiresAt: expiresAt(days(), Date.now()),
      });
      setSecret(created.secret);
      setName("");
      setTools([]);
      props.notify("success", t("admin_keys_toast_created", { name: created.key.name }));
      await refetch();
    } catch (err) {
      props.notify("error", props.describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(key: ApiKeyRecord): Promise<void> {
    setRevoking(null);
    try {
      await api.revokeApiKey(key.id);
      props.notify("success", t("admin_keys_toast_revoked", { name: key.name }));
      await refetch();
    } catch (err) {
      props.notify("error", props.describeError(err));
    }
  }

  function copySecret(value: string): void {
    navigator.clipboard?.writeText(value);
    props.notify("success", t("admin_toast_copied"));
  }

  return (
    <div class={styles.panel}>
      <div class={styles.panelHeader}>
        <div>
          <div class={styles.panelTitleRow}>
            <div class={styles.panelTitle}>{t("admin_nav_api_keys")}</div>
            <div class={styles.countPill}>{active().length}</div>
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
          <button class={styles.addBtn} onClick={() => void create()} disabled={!name().trim() || busy()} type="button">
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

        <Show when={secret()}>
          {(value) => (
            <div class={panel.secret} role="alert">
              <div class={panel.secretText}>
                <div class={panel.secretTitle}>{t("admin_keys_secret_title")}</div>
                <div class={panel.note}>{t("admin_keys_secret_body")}</div>
                <code class={panel.secretValue}>{value()}</code>
              </div>
              <div class={panel.secretActions}>
                <button class={styles.bulkSubmit} onClick={() => copySecret(value())} type="button">
                  <CopyIcon size={12} /> {t("admin_keys_copy")}
                </button>
                <button class={styles.bulkCancel} onClick={() => setSecret(null)} type="button">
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
          <Show when={shown().length > 0} fallback={<div class={styles.noMatches}>{t("admin_keys_empty")}</div>}>
            <For each={shown()}>
              {(key) => <KeyRow key={key} onRevoke={() => setRevoking(key)} />}
            </For>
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
