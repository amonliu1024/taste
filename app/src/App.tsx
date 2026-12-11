import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "./api";
import CanvasView from "./CanvasView";
import ConfirmPopover from "./ConfirmPopover";
import { CloseIcon, EmptyItemIcon, FrontIcon, HtmlIcon, MoveIcon, PlusIcon, RestoreIcon, SearchIcon, TrashIcon, TrayIcon, WebsiteIcon } from "./Icons";
import { CroppedImage, displaySize } from "./media";
import SelectMenu from "./SelectMenu";
import { thumbHashToDataURL } from "./thumbhash";
import type { AssetRecord, FormRecord, ItemRecord, TrashRecord, WebsiteResult } from "./types";

const prefetchedPreviewUrls = new Set<string>();

function prefetchPreview(url: string): void {
  if (prefetchedPreviewUrls.has(url)) return;
  prefetchedPreviewUrls.add(url);
  void fetch(url, { priority: "low" } as RequestInit).catch(() => {
    prefetchedPreviewUrls.delete(url);
  });
}

type Drawer = "staging" | "trash" | null;

// 拖动预览正方形的边长，和 CSS --drag-tile-size 保持一致（响应式 clamp）。
function dragTileSize(): number {
  const vw = window.innerWidth;
  return Math.max(168, Math.min(232, vw * 0.16));
}
interface GroupPress {
  sourceId: string;
  startX: number;
  startY: number;
  timer: number | null;
  active: boolean;
  original: ItemRecord[];
  latestIds: string[];
  originTop: number;
  originLeft: number;
  masonryTop: number;
  masonryLeft: number;
  tile: number;
}

export default function App() {
  const [items, setItems] = useState<ItemRecord[]>([]);
  const [forms, setForms] = useState<FormRecord[] | null>(null);
  const [query, setQuery] = useState("");
  const [form, setForm] = useState<string | null>(null);
  const [websitesOnly, setWebsitesOnly] = useState(false);
  // 网站是独立视图：素材墙只放图片与 HTML，网站视图只放网站，搜索结果也按当前视图划分。
  const visibleItems = useMemo(() => items.filter((item) => websitesOnly ? Boolean(item.url) : !item.url && (!form || item.tags.includes(form))), [items, form, websitesOnly]);
  const [selected, setSelected] = useState<ItemRecord | null>(null);
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const libraryLoading = loading || forms === null;
  const [toast, setToast] = useState<{ text: string; kind: "error" | "success" } | null>(null);
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [dragPosition, setDragPosition] = useState<{ id: string; top: number; left: number } | null>(null);
  const groupPressRef = useRef<GroupPress | null>(null);
  const suppressGestureClickRef = useRef(false);
  const suppressGestureFrameRef = useRef<number | null>(null);
  const libraryScrollRef = useRef(0);
  const pendingScrollRestoreRef = useRef<number | null>(null);
  const cardElementsRef = useRef(new Map<string, HTMLElement>());
  const previousCardRectsRef = useRef(new Map<string, DOMRect>());
  const cardAnimationsRef = useRef(new Map<string, Animation>());
  const loadGenerationRef = useRef(0);
  const formsGenerationRef = useRef(0);
  const errorTimerRef = useRef<number | null>(null);
  const itemOrderKey = items.map((item) => item.id).join("\0");

  const cancelCardAnimations = useCallback(() => {
    cardAnimationsRef.current.forEach((animation) => animation.cancel());
    cardAnimationsRef.current.clear();
  }, []);

  const refreshCardRectBaseline = useCallback(() => {
    cancelCardAnimations();
    const nextRects = new Map<string, DOMRect>();
    cardElementsRef.current.forEach((element, id) => nextRects.set(id, element.getBoundingClientRect()));
    previousCardRectsRef.current = nextRects;
  }, [cancelCardAnimations]);

  const showToast = useCallback((text: string, kind: "error" | "success") => {
    if (errorTimerRef.current !== null) window.clearTimeout(errorTimerRef.current);
    setToast({ text, kind });
    errorTimerRef.current = window.setTimeout(() => {
      setToast(null);
      errorTimerRef.current = null;
    }, 4200);
  }, []);
  const showError = useCallback((message: string) => showToast(message, "error"), [showToast]);
  const showSuccess = useCallback((message: string) => showToast(message, "success"), [showToast]);

  const load = useCallback(async (search = query, minimumMs = 0) => {
    const generation = ++loadGenerationRef.current;
    const startedAt = Date.now();
    try {
      const next = await api.items(search);
      if (generation === loadGenerationRef.current) setItems(next);
    } catch (reason) {
      if (generation === loadGenerationRef.current) showError(reason instanceof Error ? reason.message : "无法读取内容库。 ");
    } finally {
      const remaining = minimumMs - (Date.now() - startedAt);
      if (remaining > 0) await new Promise((resolve) => window.setTimeout(resolve, remaining));
      if (generation === loadGenerationRef.current) setLoading(false);
    }
  }, [query, showError]);

  const loadForms = useCallback(async () => {
    const generation = ++formsGenerationRef.current;
    try {
      const next = await api.forms();
      if (generation === formsGenerationRef.current) setForms(next);
    } catch (reason) {
      if (generation !== formsGenerationRef.current) return;
      setForms((current) => current ?? []);
      showError(reason instanceof Error ? reason.message : "无法读取形态目录。");
    }
  }, [showError]);

  useEffect(() => { void loadForms(); }, [loadForms]);

  useEffect(() => {
    if (!query) {
      void load(query);
      return;
    }
    const timer = window.setTimeout(() => load(query), 180);
    return () => window.clearTimeout(timer);
  }, [load, query]);

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        if (importOpen) setImportOpen(false);
        else if (drawer) setDrawer(null);
      }
      if (event.key === "/" && !selected && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault();
        document.querySelector<HTMLInputElement>("#library-search")?.focus();
      }
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [drawer, importOpen, selected]);

  useEffect(() => {
    if (!drawer) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".library-drawer, .top-actions, [data-radix-popper-content-wrapper], .confirm-popover")) return;
      // An open Radix layer disables pointer events outside it, so its dismiss click arrives
      // targeted at <html>. Let the layer close first; the next outside click closes the drawer.
      if (document.querySelector("[data-radix-popper-content-wrapper]")) return;
      setDrawer(null);
    };
    // Observe the original target before Radix replaces the collapsed trigger icon on pointerdown.
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [drawer]);

  useEffect(() => {
    const consumeGestureClick = (event: MouseEvent) => {
      if (!suppressGestureClickRef.current) return;
      suppressGestureClickRef.current = false;
      if (suppressGestureFrameRef.current !== null) window.cancelAnimationFrame(suppressGestureFrameRef.current);
      suppressGestureFrameRef.current = null;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener("click", consumeGestureClick, true);
    return () => document.removeEventListener("click", consumeGestureClick, true);
  }, []);

  useLayoutEffect(() => {
    if (selected || pendingScrollRestoreRef.current !== null) return;
    cancelCardAnimations();
    const nextRects = new Map<string, DOMRect>();
    cardElementsRef.current.forEach((element, id) => {
      const next = element.getBoundingClientRect();
      nextRects.set(id, next);
      const previous = previousCardRectsRef.current.get(id);
      if (!previous || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      // The dragged card follows the pointer directly; only the cards it passes animate aside.
      if (groupPressRef.current?.active && groupPressRef.current.sourceId === id) return;
      const x = previous.left - next.left;
      const y = previous.top - next.top;
      if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
      const isReordering = groupPressRef.current?.active === true;
      const animation = element.animate(
        [{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }],
        isReordering
          ? { duration: 90, easing: "ease-out" }
          : { duration: 220, easing: "cubic-bezier(0.16, 1, 0.3, 1)" }
      );
      cardAnimationsRef.current.set(id, animation);
      const forget = () => {
        if (cardAnimationsRef.current.get(id) === animation) cardAnimationsRef.current.delete(id);
      };
      animation.onfinish = forget;
      animation.oncancel = forget;
    });
    previousCardRectsRef.current = nextRects;
  }, [cancelCardAnimations, draggedItemId, itemOrderKey, selected]);

  useLayoutEffect(() => {
    if (selected || libraryLoading || pendingScrollRestoreRef.current === null) return;
    const scrollTop = pendingScrollRestoreRef.current;
    const frame = window.requestAnimationFrame(() => {
      pendingScrollRestoreRef.current = null;
      window.scrollTo(0, scrollTop);
      refreshCardRectBaseline();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [libraryLoading, refreshCardRectBaseline, selected]);

  async function frontItem(itemId: string) {
    const previous = items;
    const item = items.find((candidate) => candidate.id === itemId);
    if (!item) return;
    // A refresh started before the reorder can still contain the old order.
    loadGenerationRef.current += 1;
    cancelCardAnimations();
    setItems([item, ...items.filter((candidate) => candidate.id !== itemId)]);
    try {
      const ordered = await api.frontItem(itemId);
      if (query) void load(query);
      else setItems(ordered);
    } catch (reason) {
      setItems(previous);
      showError(reason instanceof Error ? reason.message : "置顶失败。 ");
    }
  }

  const finishGroupPress = useCallback((outcome: "commit" | "cancel") => {
    const press = groupPressRef.current;
    if (!press) return;
    if (press.timer !== null) window.clearTimeout(press.timer);
    groupPressRef.current = null;
    document.body.classList.remove("is-reordering-groups");
    setDraggedItemId(null);
    setDragPosition(null);
    if (!press.active) return;
    if (outcome === "cancel") {
      suppressGestureClickRef.current = false;
      cancelCardAnimations();
      setItems(press.original);
      return;
    }
    suppressGestureClickRef.current = true;
    if (suppressGestureFrameRef.current !== null) window.cancelAnimationFrame(suppressGestureFrameRef.current);
    suppressGestureFrameRef.current = window.requestAnimationFrame(() => {
      suppressGestureClickRef.current = false;
      suppressGestureFrameRef.current = null;
    });
    // 乐观更新：立刻按拖动期间算出的顺序渲染，避免松手后先“弹回原位”再飞向新位置。
    const optimistic = press.latestIds
      .map((id) => press.original.find((item) => item.id === id))
      .filter((item): item is ItemRecord => Boolean(item));
    setItems(optimistic);
    void api.reorderItems(press.latestIds).then((ordered) => setItems(ordered)).catch((reason) => {
      cancelCardAnimations();
      setItems(press.original);
      showError(reason instanceof Error ? reason.message : "排序失败。 ");
    });
  }, [cancelCardAnimations, showError]);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const press = groupPressRef.current;
      if (!press) return;
      // 长按激活前不拦截移动：真人按住时手会抖、也可能提前拖动，超过阈值就取消会让拖动永远启动不了。
      if (!press.active) return;
      event.preventDefault();
      setDragPosition({
        id: press.sourceId,
        top: event.clientY - press.masonryTop - press.tile / 2,
        left: event.clientX - press.masonryLeft - press.tile / 2,
      });
      setItems((current) => {
        // 以卡片的几何中心比较位置（统一用 masonry 坐标）：
        // 被拖动卡片的中心就是当前光标，所以光标在哪，正方形就被“塞”进哪个槽位，
        // 自然能放到第一行之上和两侧空白处。
        const draggedCx = event.clientX - press.masonryLeft;
        const draggedCy = event.clientY - press.masonryTop;
        const next = current.map((item) => {
          const element = cardElementsRef.current.get(item.id);
          if (item.id === press.sourceId) {
            return { item, cx: draggedCx, cy: draggedCy };
          }
          const cx = (element?.offsetLeft ?? 0) + (element?.offsetWidth ?? 0) / 2;
          const cy = (element?.offsetTop ?? 0) + (element?.offsetHeight ?? 0) / 2;
          return { item, cx, cy };
        }).sort((a, b) => {
          const cyDelta = Math.round(a.cy) - Math.round(b.cy);
          return cyDelta || Math.round(a.cx) - Math.round(b.cx);
        }).map(({ item }) => item);
        const nextIds = next.map((item) => item.id);
        if (nextIds.every((id, index) => id === current[index]?.id)) return current;
        cancelCardAnimations();
        press.latestIds = nextIds;
        return next;
      });
    };
    const up = () => finishGroupPress("commit");
    const cancel = () => finishGroupPress("cancel");
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [cancelCardAnimations, finishGroupPress]);

  function beginGroupPress(event: ReactPointerEvent<HTMLElement>, itemId: string) {
    if (query || form || websitesOnly || event.button !== 0 || (event.target as HTMLElement).closest(".card-order-actions")) return;
    // Keep the order stable from pointer-down through the drag's optimistic update.
    loadGenerationRef.current += 1;
    const masonryEl = document.querySelector<HTMLElement>(".masonry");
    const masonryRect = masonryEl?.getBoundingClientRect();
    const press: GroupPress = {
      sourceId: itemId,
      startX: event.clientX,
      startY: event.clientY,
      timer: null,
      active: false,
      original: items,
      latestIds: items.map((item) => item.id),
      originTop: event.currentTarget.offsetTop,
      originLeft: event.currentTarget.offsetLeft,
      masonryTop: masonryRect?.top ?? 0,
      masonryLeft: masonryRect?.left ?? 0,
      tile: dragTileSize(),
    };
    press.timer = window.setTimeout(() => {
      if (groupPressRef.current !== press) return;
      press.active = true;
      press.timer = null;
      // 变形为以光标为中心的正方形预览（masonry 坐标系）。
      const top = press.startY - press.masonryTop - press.tile / 2;
      const left = press.startX - press.masonryLeft - press.tile / 2;
      setDraggedItemId(itemId);
      setDragPosition({ id: itemId, top, left });
      document.body.classList.add("is-reordering-groups");
    }, 320);
    groupPressRef.current = press;
  }

  function openItem(item: ItemRecord) {
    enterDetail(item);
  }

  function enterDetail(item: ItemRecord) {
    libraryScrollRef.current = window.scrollY;
    setSelected(item);
  }

  function leaveDetail(withTransition = false) {
    pendingScrollRestoreRef.current = libraryScrollRef.current;
    if (withTransition) setLoading(true);
    setSelected(null);
    void load(query, withTransition ? 240 : 0);
    void loadForms();
  }

  const updateDetail = useCallback((item: ItemRecord) => {
    setSelected((current) => current?.id === item.id ? item : current);
    if (!query) setItems((current) => current.map((entry) => entry.id === item.id ? item : entry));
  }, [query]);
  const refreshItems = useCallback(() => { void load(); }, [load]);

  function toggleDrawer(kind: Exclude<Drawer, null>) {
    if (drawer !== kind) libraryScrollRef.current = window.scrollY;
    setDrawer(drawer === kind ? null : kind);
  }

  useEffect(() => () => {
    finishGroupPress("cancel");
    cancelCardAnimations();
    loadGenerationRef.current += 1;
    formsGenerationRef.current += 1;
    if (errorTimerRef.current !== null) window.clearTimeout(errorTimerRef.current);
    if (suppressGestureFrameRef.current !== null) window.cancelAnimationFrame(suppressGestureFrameRef.current);
  }, [cancelCardAnimations, finishGroupPress]);

  return (
    <>
      <div className="app-shell" hidden={selected !== null}>
        <header className="topbar">
          <a className="wordmark" href={import.meta.env.BASE_URL} aria-label="Taste 首页"><img src={import.meta.env.BASE_URL + "taste-mark.svg?v=2"} alt="" /></a>
          <div className="search-wrap">
            <SearchIcon />
            <input id="library-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={websitesOnly ? "搜索网站标题、备注或网址" : "搜索标题、备注或标签"} autoComplete="off" />
            {query && <button className="clear-search" onClick={() => setQuery("")} aria-label="清空搜索"><CloseIcon /></button>}
          </div>
          <div className="top-actions">
            <button className="icon-button" onClick={() => setImportOpen(true)} aria-label="新建内容组"><PlusIcon /></button>
            <button className={`icon-button ${drawer === "staging" ? "is-active" : ""}`} onClick={() => toggleDrawer("staging")} aria-label="暂存区"><TrayIcon /></button>
            <button className={`icon-button danger-icon ${drawer === "trash" ? "is-active" : ""}`} onClick={() => toggleDrawer("trash")} aria-label="废纸篓"><TrashIcon /></button>
          </div>
        </header>

        <main className="library-main">
          {!libraryLoading && <FormIndex items={items} forms={forms ?? []} active={form} onSelect={(next) => { setWebsitesOnly(false); setForm(next); }} websitesOnly={websitesOnly} onToggleWebsites={() => { setForm(null); setWebsitesOnly(!websitesOnly); }} />}
          {libraryLoading ? (
            <LibrarySkeleton />
          ) : visibleItems.length === 0 ? (
            <div className="quiet-state">
              <span>{query || form || websitesOnly ? "没有匹配的内容" : "内容库还是空的"}</span>
              {!query && !form && !websitesOnly && <button onClick={() => setImportOpen(true)}>新建第一个内容组</button>}
            </div>
          ) : (
            <MasonryWall
              items={visibleItems}
              draggedItemId={draggedItemId}
              dragPosition={dragPosition}
              onOpen={openItem}
              onFront={frontItem}
              onPress={beginGroupPress}
              onLayoutSettled={refreshCardRectBaseline}
              register={(itemId, element) => { if (element) cardElementsRef.current.set(itemId, element); else cardElementsRef.current.delete(itemId); }}
            />
          )}
        </main>

        {!selected && drawer && <LibraryDrawer kind={drawer} items={items} onClose={() => setDrawer(null)} onChanged={refreshItems} onOpen={setSelected} onError={showError} />}
        {!selected && importOpen && <ImportDialog onClose={() => setImportOpen(false)} onImported={({ item, warning }) => {
          setImportOpen(false);
          refreshItems();
          enterDetail(item);
          if (warning) showError(`已保存网址。${warning}`);
        }} onError={showError} />}
      </div>
      {selected && (
        <CanvasView
          item={selected}
          allItems={items}
          onBack={leaveDetail}
          onChange={updateDetail}
          onLibraryChange={refreshItems}
          onError={showError}
          onSuccess={showSuccess}
        />
      )}
      {toast && <div className={`toast ${toast.kind === "success" ? "is-success" : ""}`} role={toast.kind === "error" ? "alert" : "status"}>{toast.text}</div>}
    </>
  );
}

// 瀑布流上方的一行文字目录：形态清单由服务端维护（taste form add/remove），
// 计数基于当前搜索结果在本地计算，只列出有内容的形态，与搜索叠加生效；「全部」常驻，搜索只命中网站时显示 0。
// 形态只统计素材墙（不含网站）；最右侧「网站」是独立视图，进入后左侧只保留「全部」作为返回入口。
function FormIndex({ items, forms, active, onSelect, websitesOnly, onToggleWebsites }: {
  items: ItemRecord[];
  forms: FormRecord[];
  active: string | null;
  onSelect: (form: string | null) => void;
  websitesOnly: boolean;
  onToggleWebsites: () => void;
}) {
  const wallItems = items.filter((item) => !item.url);
  const counts = forms.map((entry) => ({ name: entry.name, count: wallItems.filter((item) => item.tags.includes(entry.name)).length })).filter((entry) => entry.count > 0);
  const all = { name: null, label: "全部", count: wallItems.length };
  const entries = websitesOnly ? [all] : [all, ...counts.map((entry) => ({ ...entry, label: entry.name }))];
  const websiteCount = items.length - wallItems.length;
  return (
    <nav className="form-index" aria-label="按形态浏览">
      {entries.map((entry) => (
        <button
          key={entry.label}
          className={!websitesOnly && active === entry.name ? "is-active" : ""}
          aria-pressed={!websitesOnly && active === entry.name}
          onClick={() => onSelect(websitesOnly || active === entry.name ? null : entry.name)}
        >
          <span>{entry.label}</span><sup>{entry.count}</sup>
        </button>
      ))}
      <div className="website-filter">
        <button className={websitesOnly ? "is-active" : ""} type="button" aria-pressed={websitesOnly} onClick={onToggleWebsites}>
          <span>网站</span><sup>{websiteCount}</sup>
        </button>
      </div>
    </nav>
  );
}

function LibrarySkeleton() {
  return (
    <div className="masonry skeleton-wall" aria-label="正在整理内容墙" aria-busy="true">
      {[248, 340, 220, 304, 264, 376, 232, 320, 280, 356, 244, 296, 332, 224, 368].map((height, index) => (
        <span key={`${height}-${index}`} className="skeleton-card" style={{ height }} />
      ))}
    </div>
  );
}

function MasonryWall({ items, draggedItemId, dragPosition, onOpen, onFront, onPress, onLayoutSettled, register }: {
  items: ItemRecord[];
  draggedItemId: string | null;
  dragPosition: { id: string; top: number; left: number } | null;
  onOpen: (item: ItemRecord) => void;
  onFront: (itemId: string) => void;
  onPress: (event: ReactPointerEvent<HTMLElement>, itemId: string) => void;
  onLayoutSettled: () => void;
  register: (itemId: string, element: HTMLElement | null) => void;
}) {
  const wallRef = useRef<HTMLDivElement>(null);
  const [wallWidth, setWallWidth] = useState(0);

  useLayoutEffect(() => {
    const wall = wallRef.current;
    if (!wall) return;
    const update = () => {
      if (wall.clientWidth > 0) setWallWidth(wall.clientWidth);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(wall);
    return () => observer.disconnect();
  }, []);

  const { height, placements } = useMemo(() => {
    if (!wallWidth) return { height: 0, placements: new Map<string, CSSProperties>() };
    const compact = wallWidth <= 756;
    const gap = compact ? 8 : 16;
    const minimumWidth = compact ? 140 : 280;
    const maximumColumns = compact ? 2 : 5;
    const columnCount = Math.max(1, Math.min(maximumColumns, Math.floor((wallWidth + gap) / (minimumWidth + gap))));
    const columnWidth = (wallWidth - gap * (columnCount - 1)) / columnCount;
    const bottoms = Array.from({ length: columnCount }, () => 0);
    const nextPlacements = new Map<string, CSSProperties>();

    for (const item of items) {
      const column = bottoms.reduce((best, value, index) => value < bottoms[best] ? index : best, 0);
      const cover = item.assets[0];
      const coverSize = cover ? displaySize(cover) : null;
      const naturalWidth = coverSize?.width ?? cover?.canvasWidth ?? 0;
      const naturalHeight = coverSize?.height ?? cover?.canvasHeight ?? 0;
      const cardHeight = cover && naturalWidth > 0 && naturalHeight > 0
        ? Math.round(columnWidth * naturalHeight / naturalWidth)
        : 208;
      nextPlacements.set(item.id, {
        width: columnWidth,
        height: cardHeight,
        left: column * (columnWidth + gap),
        top: bottoms[column],
      });
      bottoms[column] += cardHeight + gap;
    }

    return { height: Math.max(0, ...bottoms) - gap, placements: nextPlacements };
  }, [items, wallWidth]);

  useLayoutEffect(() => {
    if (wallWidth) onLayoutSettled();
  }, [onLayoutSettled, wallWidth]);

  return (
    <div ref={wallRef} className="masonry" style={{ height }} aria-label="内容库">
      {items.map((item, index) => (
        <LibraryCard
          key={item.id}
          item={item}
          priority={index < 12}
          style={placements.get(item.id)}
          isDragging={draggedItemId === item.id}
          dragPosition={draggedItemId === item.id ? dragPosition : null}
          onOpen={() => onOpen(item)}
          onFront={() => onFront(item.id)}
          onPress={(event) => onPress(event, item.id)}
          register={(element) => register(item.id, element)}
        />
      ))}
    </div>
  );
}

function LibraryCard({ item, priority, style, isDragging, dragPosition, onOpen, onFront, onPress, register }: {
  item: ItemRecord;
  priority: boolean;
  style?: CSSProperties;
  isDragging: boolean;
  dragPosition: { id: string; top: number; left: number } | null;
  onOpen: () => void;
  onFront: () => void;
  onPress: (event: ReactPointerEvent<HTMLElement>) => void;
  register: (element: HTMLElement | null) => void;
}) {
  const cover = item.assets[0];
  const domain = item.url ? new URL(item.url).hostname : null;
  const [suppressHover, setSuppressHover] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const placeholderUrl = useMemo(() => thumbHashToDataURL(cover?.thumbhash), [cover?.thumbhash]);
  const cardStyle = isDragging && dragPosition
    ? { top: dragPosition.top, left: dragPosition.left }
    : style;
  const openStyle: CSSProperties | undefined = placeholderUrl
    ? { backgroundImage: `url(${placeholderUrl})` }
    : undefined;

  useEffect(() => () => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
  }, []);

  function schedulePrefetch() {
    if (!cover || (cover.kind === "html" && !cover.hasPreview)) return;
    if (!cover.previewUrl || cover.previewUrl === cover.thumbUrl) return;
    if (prefetchedPreviewUrls.has(cover.previewUrl)) return;
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      prefetchPreview(cover.previewUrl);
    }, 120);
  }

  function cancelPrefetch() {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }

  return (
    <article
      ref={register}
      style={cardStyle}
      data-library-item-id={item.id}
      className={`library-card ${cover ? "" : "is-empty"} ${isDragging ? "is-dragging" : ""} ${suppressHover ? "suppress-hover" : ""}`}
      onPointerDown={onPress}
      onPointerEnter={schedulePrefetch}
      onPointerLeave={() => { cancelPrefetch(); setSuppressHover(false); }}
      onDragStart={(event) => event.preventDefault()}
    >
      <button className="library-card-open" style={openStyle} onClick={onOpen} aria-label={item.title}>
        {!cover ? (
          <span className="empty-card"><PlusIcon />{!item.url && <span>{item.title}</span>}</span>
        ) : cover.kind === "html" && !cover.hasPreview
          ? <span className="html-placeholder">HTML</span>
          : (
            <CroppedImage
              asset={cover}
              fit="block"
              src={cover.thumbUrl}
              alt=""
              loading={priority ? "eager" : "lazy"}
              fetchPriority={priority ? "high" : "auto"}
              decoding="async"
              draggable={false}
            />
          )}
      </button>
      <span className="card-order-actions">
        <button onClick={(event) => { event.currentTarget.blur(); setSuppressHover(true); onFront(); }} aria-label={`将${item.title}移到最前`} title="移到最前"><FrontIcon /></button>
      </span>
      {cover?.kind === "html" && cover.htmlUrl && (
        <a
          className={item.url ? "html-badge beside-website" : "html-badge"}
          href={cover.htmlUrl}
          target="_blank"
          rel="noreferrer"
          draggable={false}
          aria-label={`在新标签页打开${item.title}的 HTML 素材`}
          title="在新标签页打开 HTML"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        ><HtmlIcon /></a>
      )}
      {item.url && (
        <a
          className="website-badge"
          href={item.url}
          target="_blank"
          rel="noreferrer"
          draggable={false}
          aria-label={`在新标签页打开原站 ${domain}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        ><WebsiteIcon /></a>
      )}
      {(domain || item.tags.length > 0) && (
        <span className="card-caption">
          {domain && <span className="card-domain" title={domain}>{domain}</span>}
          {item.tags.slice(0, 3).map((tag) => <span key={tag}>{tag}</span>)}
        </span>
      )}
    </article>
  );
}

function ImportDialog({ onClose, onImported, onError }: { onClose: () => void; onImported: (result: WebsiteResult) => void; onError: (message: string) => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const isWebsite = Boolean(url.trim());

  async function submit() {
    setBusy(true);
    try {
      const parsedTags = tags.split(",").map((tag) => tag.trim()).filter(Boolean);
      if (isWebsite) onImported(await api.addLink(url, title, note, parsedTags));
      else {
        const item = files.length > 0 ? await api.upload(files, title, note, parsedTags) : await api.createItem(title, note, parsedTags);
        onImported({ item });
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : "创建失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => !busy && event.target === event.currentTarget && onClose()}>
      <section className="import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title"
        onKeyDown={(event) => { if (busy && event.key === "Escape") event.preventDefault(); }}>
        <div className="dialog-head"><h2 id="import-title">新建内容组</h2><button className="icon-button" disabled={busy} onClick={onClose} aria-label="关闭新建内容组"><CloseIcon /></button></div>
        {!isWebsite && <label className="drop-area">
          <PlusIcon />
          <strong>{files.length ? `${files.length} 个素材` : "添加图片或单体 HTML（可选）"}</strong>
          <span>可以先建立内容组，素材稍后再加</span>
          <input type="file" disabled={busy} accept="image/*,.html,.htm" multiple onChange={(event) => setFiles([...(event.target.files ?? [])])} />
        </label>}
        {files.length === 0 && <>
          <label className="field-label" htmlFor="import-url">网址</label>
          <input id="import-url" type="url" value={url} disabled={busy} autoComplete="off" onChange={(event) => setUrl(event.target.value)} placeholder="粘贴网址以收藏网站" />
        </>}
        <label className="field-label" htmlFor="import-group-title">标题</label>
        <input id="import-group-title" value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} placeholder={isWebsite ? "未填写时使用网页标题" : "未填写时使用首个素材名称"} />
        <label className="field-label" htmlFor="import-note">备注</label>
        <textarea id="import-note" value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} placeholder="可稍后补充" />
        <label className="field-label" htmlFor="import-tags">标签</label>
        <input id="import-tags" value={tags} disabled={busy} onChange={(event) => setTags(event.target.value)} placeholder="多个标签用逗号分隔" />
        <button className="primary-button" disabled={busy} onClick={submit}>{busy ? (isWebsite ? "正在截取首屏…" : "正在创建…") : (isWebsite ? "收藏网站" : "创建内容组")}</button>
      </section>
    </div>
  );
}

function LibraryDrawer({ kind, items, onClose, onChanged, onOpen, onError }: {
  kind: Exclude<Drawer, null>;
  items: ItemRecord[];
  onClose: () => void;
  onChanged: () => void;
  onOpen: (item: ItemRecord) => void;
  onError: (message: string) => void;
}) {
  const [staged, setStaged] = useState<AssetRecord[]>([]);
  const [trash, setTrash] = useState<TrashRecord>({ items: [], assets: [] });
  const [busy, setBusy] = useState(false);

  const loadDrawer = useCallback(async () => {
    try {
      if (kind === "staging") setStaged(await api.staged());
      else setTrash(await api.trash());
    } catch (error) {
      onError(error instanceof Error ? error.message : "抽屉读取失败。 ");
    }
  }, [kind, onError]);

  useEffect(() => { loadDrawer(); }, [loadDrawer]);
  const trashCount = useMemo(() => trash.assets.length + trash.items.reduce((sum, item) => sum + item.assets.length, 0), [trash]);

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      await loadDrawer();
      onChanged();
    } catch (error) {
      onError(error instanceof Error ? error.message : "操作失败。 ");
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="library-drawer" aria-label={kind === "staging" ? "暂存区" : "废纸篓"}>
      <div className="drawer-head">
        <div><h2>{kind === "staging" ? "暂存区" : "废纸篓"}</h2><span>{kind === "staging" ? `${staged.length} 个待整理素材` : `${trashCount} 个素材`}</span></div>
        <button className="icon-button" onClick={onClose} aria-label={`关闭${kind === "staging" ? "暂存区" : "废纸篓"}`}><CloseIcon /></button>
      </div>
      {kind === "staging" ? (
        <div className="drawer-list">
          {staged.length === 0 && <div className="drawer-empty">没有暂存素材</div>}
          {staged.map((asset) => (
            <div className="drawer-row is-staged" key={asset.id}>
              {asset.kind === "html" && !asset.hasPreview ? <span className="drawer-placeholder">HTML</span> : <img src={asset.thumbUrl} alt="" loading="lazy" decoding="async" />}
              <div><span>{asset.name}</span></div>
              <div className="drawer-row-actions">
                <button disabled={busy} onClick={() => act(() => api.createFromStaged([asset.id]))} title="建立内容组" aria-label="建立内容组"><EmptyItemIcon /></button>
                {items.length > 0 && <SelectMenu ariaLabel="加入内容组" placeholder="加入内容组…" compact expandable collapsedIcon={<MoveIcon />} options={items.map((item) => ({ value: item.id, label: item.title }))} onSelect={(itemId) => act(() => api.moveAsset(asset.id, itemId))} />}
                <ConfirmPopover message="将这个暂存素材移到废纸篓？" onConfirm={() => act(() => api.trashAsset(asset.id))} trigger={<button className="danger-icon" disabled={busy} title="移到废纸篓" aria-label="将暂存素材移到废纸篓"><TrashIcon /></button>} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="drawer-list">
            {trash.items.length === 0 && trash.assets.length === 0 && <div className="drawer-empty">废纸篓是空的</div>}
            {trash.items.map((item) => {
              const cover = item.assets.find((asset) => asset.id === item.coverAssetId) ?? item.assets[0];
              return <div className="drawer-row" key={item.id}>{cover && (cover.kind === "html" && !cover.hasPreview ? <span className="drawer-placeholder">HTML</span> : <img src={cover.thumbUrl} alt="" loading="lazy" decoding="async" />)}<div><span>{item.title}</span><button disabled={busy} onClick={() => act(async () => { const restored = await api.restoreItem(item.id); onOpen(restored); })}><RestoreIcon />恢复</button></div></div>;
            })}
            {trash.assets.map((asset) => <div className="drawer-row" key={asset.id}>{asset.kind === "html" && !asset.hasPreview ? <span className="drawer-placeholder">HTML</span> : <img src={asset.thumbUrl} alt="" loading="lazy" decoding="async" />}<div><span>{asset.name}</span><button disabled={busy} onClick={() => act(() => api.restoreAsset(asset.id))}><RestoreIcon />恢复</button></div></div>)}
          </div>
          {(trashCount > 0 || trash.items.length > 0) && <ConfirmPopover message={`将永久删除 ${trashCount} 个素材和 ${trash.items.length} 个内容组。Taste 无法恢复。`} confirmLabel="永久清空" onConfirm={() => act(() => api.emptyTrash())} trigger={<button className="empty-trash" disabled={busy}>永久清空废纸篓</button>} />}
        </>
      )}
    </aside>
  );
}
