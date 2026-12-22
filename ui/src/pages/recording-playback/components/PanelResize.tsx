import { createSignal, onCleanup, onMount } from "solid-js";
import styles from "./PanelResize.module.css";

interface PanelResizeProps {
  edge: "left" | "right";
  label: string;
  minimum: number;
  onResize: (width: number | undefined) => void;
}

export function PanelResize(props: PanelResizeProps) {
  let handle!: HTMLDivElement;
  let drag: { id: number; x: number; width: number } | undefined;
  const [width, setWidth] = createSignal(props.minimum);
  const direction = props.edge === "right" ? 1 : -1;
  const measure = () => handle.parentElement!.offsetWidth;
  const resize = (value: number) => props.onResize(Math.max(props.minimum, Math.round(value)));

  onMount(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(measure()));
    observer.observe(handle.parentElement!);
    onCleanup(() => observer.disconnect());
  });

  return (
    <div
      ref={handle}
      class={styles.handle}
      style={{ [props.edge]: "0" }}
      role="separator"
      tabIndex={0}
      aria-label={props.label}
      title={props.label}
      aria-orientation="vertical"
      aria-valuenow={width()}
      aria-valuemin={Math.min(width(), props.minimum)}
      aria-valuemax={window.innerWidth}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag = { id: event.pointerId, x: event.clientX, width: measure() };
      }}
      onPointerMove={(event) => {
        if (drag && drag.id === event.pointerId) resize(drag.width + direction * (event.clientX - drag.x));
      }}
      onLostPointerCapture={() => { drag = undefined; }}
      onDblClick={() => props.onResize(undefined)}
      on:keydown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Enter"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") props.onResize(undefined);
        else resize(measure() + direction * (event.key === "ArrowRight" ? 16 : -16));
      }}
    />
  );
}
