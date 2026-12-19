import type { JSX } from "solid-js";
import { AlertTriangleIcon } from "../../components/Icons";
import styles from "./AdminPage.module.css";

/** A modal that asks before a destructive admin action. */
export function ConfirmDialog(props: {
  title: string;
  body: JSX.Element;
  confirmLabel: string;
  cancelLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}): JSX.Element {
  return (
    <div class={styles.dialogBackdrop} onClick={props.onCancel} role="dialog" aria-modal="true">
      <div class={styles.dialog} onClick={(e) => e.stopPropagation()}>
        <div class={styles.dialogHeader}>
          <div class={`${styles.dialogHeaderIcon} ${styles.dialogHeaderIconDanger}`}>
            <AlertTriangleIcon size={16} />
          </div>
          <div class={styles.dialogTitle}>{props.title}</div>
        </div>
        <div class={styles.dialogBody}>{props.body}</div>
        <div class={styles.dialogActions}>
          <button class={styles.dialogCancel} onClick={props.onCancel} type="button">
            {props.cancelLabel}
          </button>
          <button class={styles.dialogConfirm} onClick={props.onConfirm} type="button">
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
