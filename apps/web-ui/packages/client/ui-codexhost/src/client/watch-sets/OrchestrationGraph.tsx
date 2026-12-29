import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { Slider, UiIcon, type UiIconData } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  Add01Icon,
  MinusSignIcon,
  FitToScreenIcon,
  PlayIcon,
  PauseIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  HierarchyIcon,
  AiBrain01Icon,
} from "@hugeicons/core-free-icons";
import { SubsessionIdentityIcon } from "../summary-island/SubsessionIdentityIcon.tsx";
import type { ViewProps } from "./OrchestrationPanel.tsx";
import { memberDotState } from "./delegation-board.ts";
import {
  connections,
  drawConnections,
  layoutGraph,
  cardHeight,
  type Point,
} from "./orchestration-layout.ts";
import css from "./OrchestrationPanel.module.css";

function control(icon: UiIconData, label: string, action: () => void, disabled = false) {
  return (
    <button
      type="button"
      className={css.tool}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={action}
    >
      <UiIcon icon={icon} size={15} />
    </button>
  );
}

export function OrchestrationGraph({
  data,
  t,
  onOpen,
  cursor,
  seek,
}: ViewProps & { cursor: string | undefined; seek: (key: string | undefined) => void }) {
  const [playing, play] = useState(false);
  const [focus, highlight] = useState<string>();
  const [zoom, scale] = useState<number>();
  const [offsets, move] = useState(new Map<string, Point>());
  const [space, measure] = useState({ width: 720, height: 240 });
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const events = data.activity.filter((item) => item.kind !== "status");
  const step = events.findIndex((e) => e.key === cursor);
  const current = events[step];
  const layout = layoutGraph(data, events, offsets, space.width < 560);
  const edges = connections(data, events, step);
  const fit = Math.max(0.74, Math.min(1, space.width / layout.width, space.height / layout.height));
  const ratio = zoom ?? fit;
  const next = events[step + 1]?.key;
  useEffect(() => {
    if (!playing) return;
    if (step < 0 || !next) {
      play(false);
      return;
    }
    const timer = setTimeout(() => seek(next), 1200);
    return () => clearTimeout(timer);
  }, [playing, next, step, seek]);
  useLayoutEffect(() => {
    const el = viewport.current!;
    const observer = new ResizeObserver(() =>
      measure({ width: el.clientWidth, height: el.clientHeight }),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = canvas.current!;
    const paint = () => drawConnections(el, layout, edges, focus);
    paint();
    const theme = new MutationObserver(paint);
    theme.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "data-ds-dark-theme", "style"],
    });
    return () => theme.disconnect();
  }, [layout, edges, focus]);

  const drag = useRef<{ key?: string; start: Point; offset: Point; pointer: number } | null>(null);
  const moved = useRef(false);
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !e.isPrimary) return;
    const el = e.currentTarget;
    const node = (e.target as Element).closest<HTMLElement>("[data-node]");
    const key = node?.dataset.node;
    const offset = key
      ? (offsets.get(key) ?? { x: 0, y: 0 })
      : { x: el.scrollLeft, y: el.scrollTop };
    drag.current = {
      ...(key ? { key } : {}),
      start: { x: e.clientX, y: e.clientY },
      offset,
      pointer: e.pointerId,
    };
    moved.current = false;
    (node ?? el).setPointerCapture(e.pointerId);
  }
  function update(e: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== e.pointerId) return;
    const dx = e.clientX - gesture.start.x,
      dy = e.clientY - gesture.start.y;
    if (!moved.current && Math.hypot(dx, dy) < 4) return;
    moved.current = true;
    const { offset, key } = gesture;
    if (key)
      move(new Map(offsets).set(key, { x: offset.x + dx / ratio, y: offset.y + dy / ratio }));
    else e.currentTarget.scrollTo(offset.x - dx, offset.y - dy);
  }
  function jump(index: number) {
    play(false);
    seek(events[index]?.key);
  }
  function reset() {
    scale(undefined);
    move(new Map());
    viewport.current?.scrollTo(0, 0);
  }
  const caption = current
    ? [
        t(`event.${current.kind}`),
        data.people.get(current.from)?.title,
        data.people.get(current.to)?.title,
        current.text,
      ].join(" · ")
    : t("graph.hint");
  return (
    <div aria-label={t("graph.hint")} role="group">
      <div
        className={css.viewport}
        style={{ "--graph-height": layout.height + "px" } as CSSProperties}
        ref={viewport}
        onPointerDown={begin}
        onPointerMove={update}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        <div
          className={css.bounds}
          style={{ width: layout.width * ratio, height: layout.height * ratio }}
        >
          <div
            className={css.stage}
            style={{
              width: layout.width,
              height: layout.height,
              transform: "scale(" + ratio + ")",
            }}
          >
            <canvas ref={canvas} aria-hidden="true" />
            {[...data.people.values()].map((p) => {
              const point = layout.points.get(p.key)!;
              const main = p === data.root;
              const label =
                main && p.state === "unknown" ? t("graph.idle") : t(`member.state.${p.state}`);
              const identity = p.identity;
              const detail =
                identity.roleSnapshot?.name || identity.harnessName || identity.harnessId;
              const active = current && (current.from === p.key || current.to === p.key);
              return (
                <button
                  key={p.key}
                  type="button"
                  className={css.node}
                  data-node={p.key}
                  data-main={main}
                  data-state={memberDotState(p.state)}
                  data-active={active || focus === p.key}
                  style={{
                    left: point.x,
                    top: point.y,
                    width: layout.cardWidth,
                    height: cardHeight,
                  }}
                  title={[p.title, detail, label].filter(Boolean).join(" · ")}
                  aria-disabled={main}
                  onPointerEnter={(e) => {
                    if (e.pointerType === "mouse") highlight(p.key);
                  }}
                  onPointerLeave={() => highlight(undefined)}
                  onFocus={() => highlight(p.key)}
                  onBlur={() => highlight(undefined)}
                  onClick={(e) => {
                    if (!main && (!moved.current || e.detail === 0)) onOpen(p);
                  }}
                >
                  <span className={css.avatar}>
                    {main ? (
                      <UiIcon icon={HierarchyIcon} size={19} />
                    ) : (
                      <SubsessionIdentityIcon
                        threadId={p.id as SessionId}
                        identity={identity}
                        compact
                        singleHarnessSize={18}
                        fallback={<UiIcon icon={AiBrain01Icon} size={18} />}
                      />
                    )}
                  </span>
                  <span className={css.nodeText}>
                    <strong>{p.title}</strong>
                    <span className={css.detail}>
                      <span className={css.state}>{label}</span>
                      {detail && <span className={css.executor}>{detail}</span>}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className={css.controls} data-replaying={!!current}>
        {events.length > 1 && (
          <>
            {control(
              ArrowLeft01Icon,
              t("graph.prev"),
              () => jump(step < 0 ? events.length - 2 : step - 1),
              step === 0,
            )}
            {control(
              playing ? PauseIcon : PlayIcon,
              t(playing ? "graph.pause" : "graph.play"),
              () => {
                if (!playing && (!current || !next)) seek(events[0]?.key);
                play(!playing);
              },
            )}
            {control(ArrowRight01Icon, t("graph.next"), () => jump(step + 1), !current || !next)}
            <Slider
              className={css.replay ?? ""}
              ariaLabel={t("graph.replay")}
              min={1}
              max={events.length}
              value={current ? step + 1 : events.length}
              formatValue={(value) => value + "/" + events.length}
              onChange={(value) => jump(value - 1)}
            />
            <button
              type="button"
              className={css.live}
              data-live={!current}
              onClick={() => jump(-1)}
            >
              {t("graph.live")}
            </button>
          </>
        )}
        <div className={css.legend}>
          {(["delegate", "message", "result", "watch"] as const).map(
            (kind) =>
              edges.some((edge) => edge.kind === kind) && (
                <span key={kind} data-kind={kind}>
                  {t(`event.${kind}`)}
                </span>
              ),
          )}
        </div>
        <div className={css.zoom}>
          {control(
            MinusSignIcon,
            t("graph.out"),
            () => scale(Math.max(0.5, ratio - 0.15)),
            ratio <= 0.5,
          )}
          {control(FitToScreenIcon, t("graph.reset"), reset)}
          {control(Add01Icon, t("graph.in"), () => scale(Math.min(2, ratio + 0.15)), ratio >= 2)}
        </div>
      </div>
      {current && (
        <div className={css.caption} title={caption}>
          <span>{t("graph.current")}</span>
          {caption}
        </div>
      )}
    </div>
  );
}
