import * as React from "react";
import {
  ScrollArea,
  ScrollAreaViewport,
  createScrollAreaController,
} from "@ui-sdk/react/scroll-area";
import { renderElement, type PartProps } from "@ui-sdk/react/primitive";
import { ArrowDownIcon } from "lucide-react";
import { Button as UiButton } from "@ui-sdk/react/button";
import { cva } from "class-variance-authority";

import { cn } from "cn";

type MessageScrollerDefaultScrollPosition = "start" | "end" | "last-anchor";
type MessageScrollerButtonDirection = "start" | "end";
type MessageScrollerScrollAlign = "start" | "center" | "end" | "nearest";
type MessageScrollerMode =
  | "following-bottom"
  | "free-scrolling"
  | "settling-jump"
  | "anchored-to-message";

interface MessageScrollerScrollOptions {
  align?: MessageScrollerScrollAlign;
  behavior?: ScrollBehavior;
  scrollMargin?: number;
}

interface MessageScrollerScrollable {
  start: boolean;
  end: boolean;
}

interface MessageScrollerVisibilityState {
  currentAnchorId: string | null;
  visibleMessageIds: string[];
}

type MessageScrollerRenderState = {
  active: boolean;
  direction: MessageScrollerButtonDirection;
  slot: string;
  variant: string;
  size: string;
};

interface MessageScrollerProviderProps {
  autoScroll?: boolean;
  children?: React.ReactNode;
  defaultScrollPosition?: MessageScrollerDefaultScrollPosition;
  scrollEdgeThreshold?: number;
  scrollMargin?: number;
  scrollPreviousItemPeek?: number;
}

const DEFAULT_SCROLL_EDGE_THRESHOLD = 8;
const DEFAULT_SCROLL_PREVIOUS_ITEM_PEEK = 64;
const DEFAULT_SCROLL_MARGIN = 0;
const AUTOSCROLLING_TIMEOUT_MS = 180;
const SNAP_EPSILON = 0.5;
const USER_SCROLL_KEYS: ReadonlySet<string> = new Set([
  "ArrowDown",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

const EMPTY_SCROLLABLE: MessageScrollerScrollable = { start: false, end: false };
const EMPTY_VISIBILITY: MessageScrollerVisibilityState = {
  currentAnchorId: null,
  visibleMessageIds: [],
};

interface SnapshotStore<T> {
  getSnapshot: () => T;
  hasListeners: () => boolean;
  setSnapshot: (next: T) => void;
  subscribe: (
    listener: () => void,
    onFirstSubscribe?: () => void,
    onZeroListeners?: () => void,
  ) => () => void;
}

function createSnapshotStore<T>(initial: T, equals: (a: T, b: T) => boolean): SnapshotStore<T> {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    hasListeners: () => listeners.size > 0,
    setSnapshot: (next) => {
      if (equals(snapshot, next)) return;
      snapshot = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener, onFirstSubscribe, onZeroListeners) => {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) onFirstSubscribe?.();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) onZeroListeners?.();
      };
    },
  };
}

function parseCssLength(value: string | undefined | null): number {
  if (value === undefined || value === null) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function scrollableItems(content: HTMLElement, spacer: HTMLElement | null): HTMLElement[] {
  return Array.from(content.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child !== spacer,
  );
}

function elementContentPadding(node: HTMLElement) {
  const style = window.getComputedStyle(node);
  return {
    end: parseCssLength(style.paddingBlockEnd || style.paddingBottom),
    start: parseCssLength(style.paddingBlockStart || style.paddingTop),
  };
}

function spacerParentPadding(spacer: HTMLElement | null): { start: number; end: number } {
  const parent = spacer?.parentElement;
  return parent === undefined || parent === null
    ? { start: 0, end: 0 }
    : elementContentPadding(parent);
}

function spacerGap(spacer: HTMLElement | null): number {
  const parent = spacer?.parentElement;
  if (parent === undefined || parent === null) return 0;
  const style = window.getComputedStyle(parent);
  const gap = style.rowGap === "normal" ? style.gap : style.rowGap;
  return parseCssLength(gap);
}

function contentTotalHeight(
  content: HTMLElement,
  spacer: HTMLElement | null,
  viewport: HTMLElement,
): number {
  const items = scrollableItems(content, spacer);
  const padding = elementContentPadding(content);
  const viewportRect = viewport.getBoundingClientRect();
  const scrollTop = viewport.scrollTop;
  let total = padding.start + padding.end;
  for (const item of items) {
    const rect = item.getBoundingClientRect();
    total = Math.max(total, rect.bottom - viewportRect.top + scrollTop + padding.end);
  }
  return total;
}

function getScrollable(
  content: HTMLElement | null,
  spacer: HTMLElement | null,
  viewport: HTMLElement | null,
  scrollEdgeThreshold: number,
): MessageScrollerScrollable {
  if (viewport === null || content === null) return EMPTY_SCROLLABLE;
  const total = contentTotalHeight(content, spacer, viewport);
  return {
    start: viewport.scrollTop > scrollEdgeThreshold,
    end: total - viewport.scrollTop - viewport.clientHeight > scrollEdgeThreshold,
  };
}

function getVisibility(
  content: HTMLElement | null,
  spacer: HTMLElement | null,
  viewport: HTMLElement | null,
  scrollMargin: number,
  scrollPreviousItemPeek: number,
  visibleMessageIds: ReadonlySet<string>,
): MessageScrollerVisibilityState {
  if (content === null || viewport === null) return EMPTY_VISIBILITY;
  const viewportRect = viewport.getBoundingClientRect();
  const anchorLine = viewportRect.top + scrollMargin + scrollPreviousItemPeek;
  const hasIntersectionObserver = typeof IntersectionObserver !== "undefined";
  const visible: string[] = [];
  let currentAnchorId: string | null = null;
  for (const item of scrollableItems(content, spacer)) {
    const id = item.dataset.messageId;
    if (id === undefined || id === "") continue;
    const isAnchor = item.dataset.scrollAnchor === "true";
    const rect = isAnchor || hasIntersectionObserver ? item.getBoundingClientRect() : null;
    if (hasIntersectionObserver) {
      if (rect !== null && rect.bottom > anchorLine && rect.top < viewportRect.bottom)
        visible.push(id);
    } else if (visibleMessageIds.has(id)) {
      visible.push(id);
    }
    if (isAnchor && rect !== null && rect.top <= anchorLine + SNAP_EPSILON) currentAnchorId = id;
  }
  return visible.length === 0 && currentAnchorId === null
    ? EMPTY_VISIBILITY
    : { currentAnchorId, visibleMessageIds: visible };
}

function elementOffset(element: HTMLElement, viewport: HTMLElement): number {
  const elementRect = element.getBoundingClientRect();
  const viewportRect = viewport.getBoundingClientRect();
  return elementRect.top - viewportRect.top + viewport.scrollTop;
}

function elementViewportTop(element: HTMLElement, viewport: HTMLElement): number {
  return element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
}

function firstAnchorFrom(items: HTMLElement[], fromIndex: number): HTMLElement | null {
  for (let index = fromIndex; index < items.length; index += 1) {
    const item = items[index];
    if (item?.dataset.scrollAnchor === "true") return item;
  }
  return null;
}

function firstUnhandledAnchor(
  items: HTMLElement[],
  handled: WeakSet<HTMLElement>,
): HTMLElement | null {
  for (const item of items) {
    if (item.dataset.scrollAnchor === "true" && !handled.has(item)) return item;
  }
  return null;
}

function hasMultipleAnchorsFrom(items: HTMLElement[], fromIndex: number): boolean {
  let count = 0;
  for (let index = fromIndex; index < items.length; index += 1) {
    if (items[index]?.dataset.scrollAnchor === "true") {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

function lastAnchor(items: HTMLElement[]): HTMLElement | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.dataset.scrollAnchor === "true") return item;
  }
  return null;
}

function firstItemInViewport(
  content: HTMLElement,
  spacer: HTMLElement | null,
  viewport: HTMLElement,
): HTMLElement | null {
  const viewportRect = viewport.getBoundingClientRect();
  for (const item of scrollableItems(content, spacer)) {
    if (item.dataset.messageId === undefined || item.dataset.messageId === "") continue;
    const rect = item.getBoundingClientRect();
    if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) return item;
  }
  return null;
}

function scrollPositionFor(
  align: MessageScrollerScrollAlign,
  element: HTMLElement,
  scrollMargin: number,
  spacer: HTMLElement | null,
  viewport: HTMLElement,
): number {
  const offset = elementOffset(element, viewport);
  const height = element.getBoundingClientRect().height;
  const padding = spacerParentPadding(spacer);
  if (align === "center") {
    const available = Math.max(0, viewport.clientHeight - padding.start - padding.end);
    return offset - padding.start - (available - height) / 2 - scrollMargin;
  }
  if (align === "end") {
    return offset - viewport.clientHeight + height + padding.end + scrollMargin;
  }
  if (align === "nearest") {
    const bottom = offset + height;
    const topBound = viewport.scrollTop + padding.start;
    const bottomBound = viewport.scrollTop + viewport.clientHeight - padding.end;
    if (offset >= topBound && bottom <= bottomBound) return viewport.scrollTop;
    return offset < topBound
      ? offset - padding.start - scrollMargin
      : bottom - viewport.clientHeight + padding.end + scrollMargin;
  }
  return offset - padding.start - scrollMargin;
}

function pendingSpacerHeight(
  content: HTMLElement,
  scrollTop: number,
  spacer: HTMLElement | null,
  viewport: HTMLElement,
): number {
  const total = contentTotalHeight(content, spacer, viewport);
  return scrollTop + viewport.clientHeight - total;
}

function assignRef<T>(ref: React.Ref<T> | undefined, node: T | null) {
  if (ref === undefined || ref === null) return;
  if ("current" in ref) {
    // SAFETY: React's ref objects carry a mutable `current`; callback refs do not.
    ref.current = node;
    return;
  }
  ref(node);
}

function commitScrollableDataAttributes(
  root: HTMLElement | null,
  viewport: HTMLElement | null,
  state: MessageScrollerScrollable,
  autoscrolling: boolean,
) {
  const scrollable = [state.start && "start", state.end && "end"].filter(Boolean).join(" ");
  for (const element of [root, viewport]) {
    if (element === null) continue;
    if (scrollable !== "") element.setAttribute("data-scrollable", scrollable);
    else element.removeAttribute("data-scrollable");
    element.toggleAttribute("data-autoscrolling", autoscrolling);
  }
}

interface ScrollerContext {
  autoScroll: boolean;
  handleContentChange: () => void;
  handleResize: () => void;
  observeVisibility: () => void;
  pendingDefaultScrollStore: SnapshotStore<boolean>;
  preserveScrollOnPrependRef: React.MutableRefObject<boolean>;
  scrollAreaController: ReturnType<typeof createScrollAreaController>;
  scrollToEnd: (options?: MessageScrollerScrollOptions) => boolean;
  scrollToMessage: (messageId: string, options?: MessageScrollerScrollOptions) => boolean;
  scrollToStart: (options?: MessageScrollerScrollOptions) => boolean;
  setContentElement: (element: HTMLElement | null) => void;
  setRootElement: (element: HTMLElement | null) => void;
  setSpacerElement: (element: HTMLElement | null) => void;
  setViewportElement: (element: HTMLElement | null) => void;
  stateStore: SnapshotStore<MessageScrollerScrollable>;
  syncAfterScroll: () => void;
  unobserveVisibility: () => void;
  userScrollIntent: () => void;
  viewportRef: React.MutableRefObject<HTMLElement | null>;
  visibilityStore: SnapshotStore<MessageScrollerVisibilityState>;
}

const MessageScrollerContext = React.createContext<ScrollerContext | null>(null);
const RegisterMessageContext = React.createContext<
  ((messageId: string, element: HTMLElement | null, previous: HTMLElement | null) => void) | null
>(null);

function useMessageScrollerContext() {
  const context = React.useContext(MessageScrollerContext);
  if (context === null)
    throw new Error("useMessageScroller must be used within a MessageScroller.");
  return context;
}

function useScroller({
  autoScroll = false,
  defaultScrollPosition = "end",
  scrollEdgeThreshold = DEFAULT_SCROLL_EDGE_THRESHOLD,
  scrollPreviousItemPeek = DEFAULT_SCROLL_PREVIOUS_ITEM_PEEK,
  scrollMargin = DEFAULT_SCROLL_MARGIN,
}: MessageScrollerProviderProps) {
  // --- refs and stores (created once) ---
  const autoscrollingRef = React.useRef(false);
  const autoscrollingTimeoutRef = React.useRef<number | null>(null);
  const streamingTurnRef = React.useRef<HTMLElement | null>(null);
  const contentRef = React.useRef<HTMLElement | null>(null);
  const defaultScrollPositionAppliedRef = React.useRef(false);
  const firstItemRef = React.useRef<HTMLElement | null>(null);
  const itemCountRef = React.useRef(0);
  const lastScrollTopRef = React.useRef(0);
  const messageElementsRef = React.useRef(new Map<string, HTMLElement>());
  const modeRef = React.useRef<MessageScrollerMode>(
    autoScroll ? "following-bottom" : "free-scrolling",
  );
  const pendingScrollFrameRef = React.useRef<number | null>(null);
  const pendingScrollToMessageRef = React.useRef<{
    messageId: string;
    options?: MessageScrollerScrollOptions;
  } | null>(null);
  const prependRestoreRef = React.useRef<{ element: HTMLElement; viewportTop: number } | null>(
    null,
  );
  const preserveScrollOnPrependRef = React.useRef(true);
  const rootRef = React.useRef<HTMLElement | null>(null);
  const spacerGapRef = React.useRef(0);
  const spacerHeightRef = React.useRef(0);
  const spacerRef = React.useRef<HTMLElement | null>(null);
  const stateFrameRef = React.useRef<number | null>(null);
  const viewportRef = React.useRef<HTMLElement | null>(null);
  const visibilityFrameRef = React.useRef<number | null>(null);
  const visibilityObserverRef = React.useRef<IntersectionObserver | null>(null);
  const visibleMessageIdsRef = React.useRef(new Set<string>());
  const handledScrollAnchorsRef = React.useRef(new WeakSet<HTMLElement>());
  const [scrollAreaController] = React.useState(() => createScrollAreaController());

  const [{ pendingDefaultScrollStore, stateStore, visibilityStore }] = React.useState(() => ({
    pendingDefaultScrollStore: createSnapshotStore(
      defaultScrollPosition === "end" || defaultScrollPosition === "last-anchor",
      (a, b) => a === b,
    ),
    stateStore: createSnapshotStore(
      { ...EMPTY_SCROLLABLE },
      (a, b) => a.start === b.start && a.end === b.end,
    ),
    visibilityStore: createSnapshotStore<MessageScrollerVisibilityState>(
      { currentAnchorId: null, visibleMessageIds: [] },
      (a, b) =>
        a.currentAnchorId !== b.currentAnchorId ||
        a.visibleMessageIds.length !== b.visibleMessageIds.length
          ? false
          : a.visibleMessageIds.every((id, index) => id === b.visibleMessageIds[index]),
    ),
  }));

  // --- render-time captures (refs are the source of truth inside callbacks) ---
  const autoScrollRef = React.useRef(autoScroll);
  const scrollEdgeThresholdRef = React.useRef(scrollEdgeThreshold);
  const scrollMarginRef = React.useRef(scrollMargin);
  const scrollPreviousItemPeekRef = React.useRef(scrollPreviousItemPeek);
  autoScrollRef.current = autoScroll;
  scrollEdgeThresholdRef.current = scrollEdgeThreshold;
  scrollMarginRef.current = scrollMargin;
  scrollPreviousItemPeekRef.current = scrollPreviousItemPeek;
  const lastDefaultScrollPositionRef = React.useRef(defaultScrollPosition);
  if (lastDefaultScrollPositionRef.current !== defaultScrollPosition) {
    lastDefaultScrollPositionRef.current = defaultScrollPosition;
    defaultScrollPositionAppliedRef.current = false;
  }

  const applyDataAttributes = React.useCallback(() => {
    commitScrollableDataAttributes(
      rootRef.current,
      viewportRef.current,
      stateStore.getSnapshot(),
      autoscrollingRef.current,
    );
  }, [stateStore]);

  const commitScrollState = React.useCallback(() => {
    const content = contentRef.current;
    const spacer = spacerRef.current;
    const viewport = viewportRef.current;
    const state = getScrollable(content, spacer, viewport, scrollEdgeThresholdRef.current);
    const scrollTop = viewport?.scrollTop ?? 0;
    const movedUp = scrollTop < lastScrollTopRef.current - SNAP_EPSILON;
    lastScrollTopRef.current = scrollTop;
    if (
      autoScrollRef.current &&
      !state.end &&
      modeRef.current !== "settling-jump" &&
      modeRef.current !== "anchored-to-message"
    ) {
      modeRef.current = "following-bottom";
    } else if (
      modeRef.current === "following-bottom" &&
      state.end &&
      movedUp &&
      !autoscrollingRef.current
    ) {
      modeRef.current = "free-scrolling";
    }
    const applied = modeRef.current === "following-bottom" ? { ...state, end: false } : state;
    commitScrollableDataAttributes(
      rootRef.current,
      viewportRef.current,
      applied,
      autoscrollingRef.current,
    );
    stateStore.setSnapshot(applied);
  }, [stateStore]);

  const scheduleStateCommit = React.useCallback(() => {
    if (stateFrameRef.current !== null) return;
    stateFrameRef.current = window.requestAnimationFrame(() => {
      stateFrameRef.current = null;
      commitScrollState();
    });
  }, [commitScrollState]);

  const scheduleVisibilitySync = React.useCallback(() => {
    if (!visibilityStore.hasListeners() || visibilityFrameRef.current !== null) return;
    visibilityFrameRef.current = window.requestAnimationFrame(() => {
      visibilityFrameRef.current = null;
      if (!visibilityStore.hasListeners()) return;
      visibilityStore.setSnapshot(
        getVisibility(
          contentRef.current,
          spacerRef.current,
          viewportRef.current,
          scrollMarginRef.current,
          scrollPreviousItemPeekRef.current,
          visibleMessageIdsRef.current,
        ),
      );
    });
  }, [visibilityStore]);

  const setSpacerHeight = React.useCallback((nextHeight: number) => {
    const spacer = spacerRef.current;
    if (spacer === null) return;
    const height = Math.max(0, Math.ceil(nextHeight));
    const spacerGapCurrent = spacerGap(spacer);
    if (spacerHeightRef.current === height) return;
    spacerHeightRef.current = height;
    spacer.hidden = height === 0;
    spacer.style.height = height > 0 ? `${height}px` : "";
    spacer.style.marginTop = height > 0 ? `${-spacerGapCurrent}px` : "";
  }, []);

  const updateAutoscrolling = React.useCallback(
    (value: boolean) => {
      if (autoscrollingTimeoutRef.current !== null) {
        window.clearTimeout(autoscrollingTimeoutRef.current);
        autoscrollingTimeoutRef.current = null;
      }
      if (autoscrollingRef.current !== value) {
        autoscrollingRef.current = value;
        commitScrollState();
      }
      if (value) {
        autoscrollingTimeoutRef.current = window.setTimeout(() => {
          autoscrollingTimeoutRef.current = null;
          autoscrollingRef.current = false;
          commitScrollState();
        }, AUTOSCROLLING_TIMEOUT_MS);
      }
    },
    [commitScrollState],
  );

  const scrollTo = React.useCallback(
    (position: number, options?: { behavior?: ScrollBehavior; autoscrolling?: boolean }) => {
      const viewport = viewportRef.current;
      if (viewport === null) return;
      const target = Math.max(0, position);
      if (Math.abs(viewport.scrollTop - target) <= SNAP_EPSILON) {
        viewport.scrollTop = target;
        commitScrollState();
        return;
      }
      if (options?.autoscrolling === true) updateAutoscrolling(true);
      viewport.scrollTo({ top: target, behavior: options?.behavior ?? "auto" });
      scheduleStateCommit();
    },
    [commitScrollState, scheduleStateCommit, updateAutoscrolling],
  );

  const scrollToStart = React.useCallback(
    (options?: { behavior?: ScrollBehavior }) => {
      if (viewportRef.current === null) return false;
      setSpacerHeight(0);
      streamingTurnRef.current = null;
      modeRef.current = "free-scrolling";
      scrollTo(0, { behavior: options?.behavior ?? "auto" });
      scheduleVisibilitySync();
      return true;
    },
    [scheduleVisibilitySync, scrollTo, setSpacerHeight],
  );

  const scrollToEnd = React.useCallback(
    (options?: { behavior?: ScrollBehavior }) => {
      const viewport = viewportRef.current;
      if (viewport === null) return false;
      setSpacerHeight(0);
      streamingTurnRef.current = null;
      modeRef.current = autoScrollRef.current ? "following-bottom" : "free-scrolling";
      updateAutoscrolling(true);
      scrollAreaController.scrollToEnd({
        behavior: options?.behavior === "smooth" ? "smooth" : "instant",
      });
      scheduleStateCommit();
      scheduleVisibilitySync();
      return true;
    },
    [
      scheduleStateCommit,
      scheduleVisibilitySync,
      scrollAreaController,
      setSpacerHeight,
      updateAutoscrolling,
    ],
  );

  const scrollToElement = React.useCallback(
    (
      element: HTMLElement,
      options?: {
        align?: MessageScrollerScrollAlign;
        behavior?: ScrollBehavior;
        scrollMargin?: number;
      },
      extra?: { keepPreviousPeek?: boolean },
    ) => {
      const content = contentRef.current;
      const viewport = viewportRef.current;
      if (content === null || viewport === null || !content.contains(element)) return false;
      const align = options?.align ?? "start";
      const behavior = options?.behavior ?? "auto";
      const scrollMarginValue = options?.scrollMargin ?? scrollMarginRef.current;
      const keepPreviousPeek = extra?.keepPreviousPeek ?? false;
      const target = scrollPositionFor(
        align,
        element,
        keepPreviousPeek
          ? scrollMarginValue + scrollPreviousItemPeekRef.current
          : scrollMarginValue,
        spacerRef.current,
        viewport,
      );
      const spacerHeight = pendingSpacerHeight(content, target, spacerRef.current, viewport);
      setSpacerHeight(spacerHeight);
      prependRestoreRef.current = { element, viewportTop: elementViewportTop(element, viewport) };
      modeRef.current = keepPreviousPeek ? "anchored-to-message" : "settling-jump";
      streamingTurnRef.current = keepPreviousPeek ? element : null;
      scrollTo(target, { behavior });
      scheduleVisibilitySync();
      return true;
    },
    [scheduleVisibilitySync, scrollTo, setSpacerHeight],
  );

  const reanchorToAnchoredMessage = React.useCallback(() => {
    const element = streamingTurnRef.current;
    if (element === null || !element.isConnected || modeRef.current !== "anchored-to-message")
      return false;
    return scrollToElement(element, { align: "start" }, { keepPreviousPeek: true });
  }, [scrollToElement]);

  const markDefaultScrollApplied = React.useCallback(() => {
    defaultScrollPositionAppliedRef.current = true;
    pendingDefaultScrollStore.setSnapshot(false);
  }, [pendingDefaultScrollStore]);

  const scrollToMessage = React.useCallback(
    (
      messageId: string,
      options?: {
        align?: MessageScrollerScrollAlign;
        behavior?: ScrollBehavior;
        scrollMargin?: number;
      },
    ) => {
      const element = messageElementsRef.current.get(messageId);
      if (element !== undefined) {
        markDefaultScrollApplied();
        const applied = scrollToElement(element, options);
        if (applied) {
          pendingScrollToMessageRef.current = null;
          return true;
        }
        pendingScrollToMessageRef.current = { messageId, options };
        return true;
      }
      if (itemCountRef.current === 0) {
        pendingScrollToMessageRef.current = { messageId, options };
        markDefaultScrollApplied();
        return true;
      }
      return false;
    },
    [markDefaultScrollApplied, scrollToElement],
  );

  const flushPendingScrollToMessage = React.useCallback(() => {
    const pending = pendingScrollToMessageRef.current;
    if (pending === null) return false;
    const element = messageElementsRef.current.get(pending.messageId);
    if (element === undefined) return false;
    const applied = scrollToElement(element, pending.options);
    if (!applied) return false;
    pendingScrollToMessageRef.current = null;
    markDefaultScrollApplied();
    return true;
  }, [markDefaultScrollApplied, scrollToElement]);

  const captureRestoreTarget = React.useCallback(() => {
    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (content === null || viewport === null) {
      prependRestoreRef.current = null;
      return;
    }
    const first = firstItemInViewport(content, spacerRef.current, viewport);
    prependRestoreRef.current =
      first === null ? null : { element: first, viewportTop: elementViewportTop(first, viewport) };
  }, []);

  const schedulePendingScrollToMessage = React.useCallback(() => {
    if (pendingScrollFrameRef.current !== null) return;
    pendingScrollFrameRef.current = window.requestAnimationFrame(() => {
      pendingScrollFrameRef.current = null;
      if (flushPendingScrollToMessage()) captureRestoreTarget();
    });
  }, [flushPendingScrollToMessage, captureRestoreTarget]);

  const applyDefaultScrollPosition = React.useCallback(() => {
    if (defaultScrollPositionAppliedRef.current || itemCountRef.current === 0) {
      return false;
    }
    let applied = false;
    if (defaultScrollPosition === "last-anchor") {
      const content = contentRef.current;
      const viewport = viewportRef.current;
      const items =
        content !== null && viewport !== null ? scrollableItems(content, spacerRef.current) : [];
      const anchor = items.length > 0 ? lastAnchor(items) : null;
      if (content === null || viewport === null || anchor === null) {
        applied = scrollToEnd({ behavior: "auto" });
      } else {
        const anchorOffset = elementOffset(anchor, viewport);
        const totalHeight = contentTotalHeight(content, spacerRef.current, viewport);
        applied =
          totalHeight - anchorOffset <= viewport.clientHeight
            ? scrollToEnd({ behavior: "auto" })
            : scrollToElement(anchor, { align: "start" }, { keepPreviousPeek: true });
      }
    } else {
      applied =
        defaultScrollPosition === "end"
          ? scrollToEnd({ behavior: "auto" })
          : scrollToStart({ behavior: "auto" });
    }
    if (applied) markDefaultScrollApplied();
    return applied;
  }, [
    defaultScrollPosition,
    scrollToEnd,
    scrollToStart,
    scrollToElement,
    markDefaultScrollApplied,
  ]);

  const restorePrependPosition = React.useCallback(() => {
    const restore = prependRestoreRef.current;
    const viewport = viewportRef.current;
    if (restore === null || viewport === null || !restore.element.isConnected) return false;
    const delta = elementViewportTop(restore.element, viewport) - restore.viewportTop;
    if (Math.abs(delta) <= SNAP_EPSILON) return false;
    viewport.scrollTop += delta;
    restore.viewportTop = elementViewportTop(restore.element, viewport);
    scheduleStateCommit();
    scheduleVisibilitySync();
    return true;
  }, [scheduleStateCommit, scheduleVisibilitySync]);

  const handleContentChange = React.useCallback(() => {
    const content = contentRef.current;
    if (content === null) return;
    const items = scrollableItems(content, spacerRef.current);
    const previousCount = itemCountRef.current;
    const previousFirst = firstItemRef.current;
    itemCountRef.current = items.length;
    firstItemRef.current = items[0] ?? null;

    if (!flushPendingScrollToMessage()) {
      if (previousCount === 0) {
        if (
          applyDefaultScrollPosition() ||
          (items.length > 0 && autoScrollRef.current && scrollToEnd({ behavior: "auto" }))
        ) {
          captureRestoreTarget();
          return;
        }
        commitScrollState();
        scheduleVisibilitySync();
        captureRestoreTarget();
        return;
      }

      const firstItemIndex = previousFirst === null ? -1 : items.indexOf(previousFirst);
      if (preserveScrollOnPrependRef.current && firstItemIndex > 0) {
        restorePrependPosition();
        captureRestoreTarget();
        return;
      }

      if (items.length > previousCount) {
        const newAnchor = firstAnchorFrom(items, previousCount);
        if (newAnchor !== null) {
          if (
            autoScrollRef.current &&
            modeRef.current === "following-bottom" &&
            hasMultipleAnchorsFrom(items, previousCount)
          ) {
            scrollToEnd({ behavior: "auto" });
            captureRestoreTarget();
            return;
          }
          scrollToElement(newAnchor, { align: "start" }, { keepPreviousPeek: true });
          handledScrollAnchorsRef.current.add(newAnchor);
          captureRestoreTarget();
          return;
        }
      }

      if (items.length === previousCount) {
        const nextAnchor = firstUnhandledAnchor(items, handledScrollAnchorsRef.current);
        if (nextAnchor !== null) {
          scrollToElement(nextAnchor, { align: "start" }, { keepPreviousPeek: true });
          handledScrollAnchorsRef.current.add(nextAnchor);
          captureRestoreTarget();
          return;
        }
      }

      if (modeRef.current === "following-bottom" && autoScrollRef.current) {
        scrollToEnd({ behavior: "auto" });
      } else {
        commitScrollState();
        scheduleVisibilitySync();
      }
    }
    captureRestoreTarget();
  }, [
    flushPendingScrollToMessage,
    applyDefaultScrollPosition,
    restorePrependPosition,
    scrollToEnd,
    scrollToElement,
    commitScrollState,
    scheduleVisibilitySync,
    captureRestoreTarget,
  ]);

  const handleResize = React.useCallback(() => {
    if (modeRef.current === "following-bottom" && autoScrollRef.current) {
      scrollToEnd({ behavior: "auto" });
      return;
    }
    const spacerHeightBefore = spacerHeightRef.current;
    if (reanchorToAnchoredMessage()) {
      if (autoScrollRef.current && spacerHeightBefore > 0 && spacerHeightRef.current === 0) {
        scrollToEnd({ behavior: "auto" });
      }
      return;
    }
    scheduleStateCommit();
    scheduleVisibilitySync();
  }, [scheduleStateCommit, scheduleVisibilitySync, reanchorToAnchoredMessage, scrollToEnd]);

  const observeVisibility = React.useCallback(() => {
    const viewport = viewportRef.current;
    if (viewport === null || !visibilityStore.hasListeners()) return;
    if (typeof IntersectionObserver === "undefined") {
      scheduleVisibilitySync();
      return;
    }
    if (visibilityObserverRef.current === null) {
      visibilityObserverRef.current = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            // SAFETY: the observer is registered for the scrollable message items, so entry.target
            // is always an HTMLElement with a dataset.
            const target = entry.target as HTMLElement;
            const id = target.dataset?.messageId;
            if (id === undefined || id === "") continue;
            if (entry.isIntersecting) visibleMessageIdsRef.current.add(id);
            else visibleMessageIdsRef.current.delete(id);
          }
          scheduleVisibilitySync();
        },
        {
          root: viewport,
          rootMargin: `${-(scrollMarginRef.current + scrollPreviousItemPeekRef.current)}px 0px 0px 0px`,
          threshold: [0, 0.01, 0.5, 1],
        },
      );
    }
    messageElementsRef.current.forEach((element) => {
      visibilityObserverRef.current?.observe(element);
    });
    scheduleVisibilitySync();
  }, [scheduleVisibilitySync, visibilityStore]);

  const unobserveVisibility = React.useCallback(() => {
    if (visibilityFrameRef.current !== null) {
      window.cancelAnimationFrame(visibilityFrameRef.current);
      visibilityFrameRef.current = null;
    }
    visibilityObserverRef.current?.disconnect();
    visibilityObserverRef.current = null;
    visibleMessageIdsRef.current.clear();
    visibilityStore.setSnapshot(EMPTY_VISIBILITY);
  }, [visibilityStore]);

  const registerMessage = React.useCallback(
    (messageId: string, element: HTMLElement | null, previousElement: HTMLElement | null) => {
      if (element !== null) {
        messageElementsRef.current.set(messageId, element);
        visibilityObserverRef.current?.observe(element);
        scheduleVisibilitySync();
        const pending = pendingScrollToMessageRef.current;
        if (pending?.messageId === messageId) schedulePendingScrollToMessage();
        return;
      }
      const current = messageElementsRef.current.get(messageId);
      if (previousElement !== null && current === previousElement) {
        messageElementsRef.current.delete(messageId);
        visibleMessageIdsRef.current.delete(messageId);
        visibilityObserverRef.current?.unobserve(previousElement);
        scheduleVisibilitySync();
      }
    },
    [scheduleVisibilitySync, schedulePendingScrollToMessage],
  );

  const userScrollIntent = React.useCallback(() => {
    if (
      modeRef.current === "following-bottom" ||
      modeRef.current === "anchored-to-message" ||
      modeRef.current === "settling-jump"
    ) {
      streamingTurnRef.current = null;
      modeRef.current = "free-scrolling";
    }
  }, []);

  const syncRootAttributes = React.useCallback(() => {
    applyDataAttributes();
  }, [applyDataAttributes]);

  const setRootElement = React.useCallback(
    (element: HTMLElement | null) => {
      rootRef.current = element;
      if (element !== null) syncRootAttributes();
    },
    [syncRootAttributes],
  );

  const setViewportElement = React.useCallback(
    (element: HTMLElement | null) => {
      viewportRef.current = element;
      if (element !== null) syncRootAttributes();
    },
    [syncRootAttributes],
  );

  const setContentElement = React.useCallback((element: HTMLElement | null) => {
    contentRef.current = element;
  }, []);

  const setSpacerElement = React.useCallback((element: HTMLElement | null) => {
    spacerRef.current = element;
    if (element === null) return;
    spacerGapRef.current = spacerGap(element);
  }, []);

  const syncAfterScroll = React.useCallback(() => {
    commitScrollState();
    scheduleVisibilitySync();
    captureRestoreTarget();
  }, [commitScrollState, scheduleVisibilitySync, captureRestoreTarget]);

  const context = React.useMemo<ScrollerContext>(
    () => ({
      autoScroll,
      handleContentChange,
      handleResize,
      observeVisibility,
      pendingDefaultScrollStore,
      preserveScrollOnPrependRef,
      scrollAreaController,
      scrollToEnd,
      scrollToMessage,
      scrollToStart,
      setContentElement,
      setRootElement,
      setSpacerElement,
      setViewportElement,
      stateStore,
      syncAfterScroll,
      unobserveVisibility,
      userScrollIntent,
      viewportRef,
      visibilityStore,
    }),
    [
      autoScroll,
      handleContentChange,
      handleResize,
      observeVisibility,
      pendingDefaultScrollStore,
      preserveScrollOnPrependRef,
      scrollAreaController,
      scrollToEnd,
      scrollToMessage,
      scrollToStart,
      setContentElement,
      setRootElement,
      setSpacerElement,
      setViewportElement,
      stateStore,
      syncAfterScroll,
      unobserveVisibility,
      userScrollIntent,
      viewportRef,
      visibilityStore,
    ],
  );

  // --- effects ---
  React.useLayoutEffect(() => {
    if (!applyDefaultScrollPosition() && itemCountRef.current === 0) {
      pendingDefaultScrollStore.setSnapshot(false);
    }
  }, [applyDefaultScrollPosition, itemCountRef, pendingDefaultScrollStore]);

  React.useEffect(
    () => () => {
      if (stateFrameRef.current !== null) {
        window.cancelAnimationFrame(stateFrameRef.current);
        stateFrameRef.current = null;
      }
      if (visibilityFrameRef.current !== null) {
        window.cancelAnimationFrame(visibilityFrameRef.current);
        visibilityFrameRef.current = null;
      }
      if (autoscrollingTimeoutRef.current !== null) {
        window.clearTimeout(autoscrollingTimeoutRef.current);
        autoscrollingTimeoutRef.current = null;
      }
      if (pendingScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingScrollFrameRef.current);
        pendingScrollFrameRef.current = null;
      }
      visibilityObserverRef.current?.disconnect();
      visibilityObserverRef.current = null;
    },
    [],
  );

  React.useLayoutEffect(() => {
    if (autoScroll && modeRef.current === "following-bottom" && itemCountRef.current > 0) {
      scrollToEnd({ behavior: "auto" });
      return;
    }
    commitScrollState();
  }, [autoScroll, commitScrollState, scrollToEnd]);

  return { context, registerMessage };
}

function usePendingScroll() {
  const { pendingDefaultScrollStore } = useMessageScrollerContext();
  return React.useSyncExternalStore(
    pendingDefaultScrollStore.subscribe,
    pendingDefaultScrollStore.getSnapshot,
    pendingDefaultScrollStore.getSnapshot,
  );
}

function useMessageScrollerScrollable() {
  const { stateStore } = useMessageScrollerContext();
  return React.useSyncExternalStore(
    stateStore.subscribe,
    stateStore.getSnapshot,
    stateStore.getSnapshot,
  );
}

function useMessageScrollerVisibility() {
  const { observeVisibility, unobserveVisibility, visibilityStore } = useMessageScrollerContext();
  const subscribe = React.useCallback(
    (onStoreChange: () => void) =>
      visibilityStore.subscribe(onStoreChange, observeVisibility, unobserveVisibility),
    [observeVisibility, unobserveVisibility, visibilityStore],
  );
  return React.useSyncExternalStore(
    subscribe,
    visibilityStore.getSnapshot,
    visibilityStore.getSnapshot,
  );
}

function useMessageScroller() {
  const { scrollToEnd, scrollToMessage, scrollToStart } = useMessageScrollerContext();
  return React.useMemo(
    () => ({ scrollToEnd, scrollToMessage, scrollToStart }),
    [scrollToEnd, scrollToMessage, scrollToStart],
  );
}

export function MessageScrollerProvider({
  autoScroll = false,
  children,
  defaultScrollPosition = "end",
  scrollEdgeThreshold = DEFAULT_SCROLL_EDGE_THRESHOLD,
  scrollMargin = DEFAULT_SCROLL_MARGIN,
  scrollPreviousItemPeek = DEFAULT_SCROLL_PREVIOUS_ITEM_PEEK,
}: MessageScrollerProviderProps) {
  const { context, registerMessage } = useScroller({
    autoScroll,
    defaultScrollPosition,
    scrollEdgeThreshold,
    scrollMargin,
    scrollPreviousItemPeek,
  });
  return (
    <MessageScrollerContext.Provider value={context}>
      <RegisterMessageContext.Provider value={registerMessage}>
        {children}
      </RegisterMessageContext.Provider>
    </MessageScrollerContext.Provider>
  );
}

export function MessageScroller({ className, ...props }: React.ComponentProps<"div">) {
  const { setRootElement } = useMessageScrollerContext();
  const pending = usePendingScroll();
  return (
    <div
      ref={setRootElement}
      data-slot="message-scroller"
      data-pending-scroll={pending ? "" : undefined}
      className={cn(
        "group/message-scroller relative flex size-full min-h-0 flex-col overflow-hidden",
        className,
      )}
      {...props}
    />
  );
}

export type MessageScrollerViewportProps = React.ComponentProps<"div"> & {
  preserveScrollOnPrepend?: boolean;
};

export function MessageScrollerViewport({
  className,
  preserveScrollOnPrepend = true,
  ref,
  role,
  tabIndex,
  children,
  "aria-label": ariaLabel,
  onKeyDown,
  onScroll,
  onTouchMove,
  onWheel,
  ...props
}: MessageScrollerViewportProps) {
  const {
    autoScroll,
    handleResize,
    preserveScrollOnPrependRef,
    scrollAreaController,
    setViewportElement,
    syncAfterScroll,
    userScrollIntent,
    viewportRef,
  } = useMessageScrollerContext();
  preserveScrollOnPrependRef.current = preserveScrollOnPrepend;
  const pending = usePendingScroll();

  const handleRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      setViewportElement(node);
      assignRef<HTMLDivElement>(ref, node);
    },
    [ref, setViewportElement],
  );

  const handleScroll = (event: React.UIEvent<HTMLDivElement>) => {
    syncAfterScroll();
    onScroll?.(event);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (USER_SCROLL_KEYS.has(event.key)) userScrollIntent();
    onKeyDown?.(event);
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    userScrollIntent();
    onWheel?.(event);
  };

  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    userScrollIntent();
    onTouchMove?.(event);
  };

  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(handleResize);
    });
    observer.observe(viewport);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [handleResize, viewportRef]);

  return (
    <ScrollArea
      controller={scrollAreaController}
      stickToEnd={autoScroll}
      className="size-full min-h-0"
    >
      <ScrollAreaViewport
        render={<div data-slot="message-scroller-viewport" />}
        ref={handleRef}
        role={role ?? "region"}
        aria-label={ariaLabel ?? "Messages"}
        tabIndex={tabIndex ?? 0}
        data-pending-scroll={pending ? "" : undefined}
        className={cn(
          "size-full min-h-0 min-w-0 scroll-fade-b scrollbar-thin scrollbar-gutter-stable overflow-y-auto overscroll-contain contain-content data-autoscrolling:scrollbar-thumb-transparent data-autoscrolling:scrollbar-track-transparent data-pending-scroll:invisible",
          className,
        )}
        onKeyDown={handleKeyDown}
        onScroll={handleScroll}
        onTouchMove={handleTouchMove}
        onWheel={handleWheel}
        {...props}
      >
        {children}
      </ScrollAreaViewport>
    </ScrollArea>
  );
}

export type MessageScrollerContentProps = React.ComponentProps<"div"> & {
  spacerClassName?: string;
};

export function MessageScrollerContent({
  className,
  ref,
  role,
  spacerClassName,
  "aria-relevant": ariaRelevant,
  children,
  ...props
}: MessageScrollerContentProps) {
  const { handleContentChange, handleResize, setContentElement, setSpacerElement } =
    useMessageScrollerContext();
  const contentRef = React.useRef<HTMLElement | null>(null);

  const handleRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node;
      setContentElement(node);
      assignRef<HTMLDivElement>(ref, node);
    },
    [ref, setContentElement],
  );

  React.useLayoutEffect(() => {
    const node = contentRef.current;
    if (node === null) return;
    handleContentChange();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => handleContentChange());
    observer.observe(node, { childList: true });
    return () => observer.disconnect();
  }, [handleContentChange]);

  React.useEffect(() => {
    const node = contentRef.current;
    if (node === null || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(handleResize);
    });
    observer.observe(node);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [handleResize]);

  return (
    <div
      ref={handleRef}
      role={role ?? "log"}
      aria-relevant={ariaRelevant ?? "additions"}
      data-slot="message-scroller-content"
      className={cn("flex h-max min-h-full flex-col gap-6", className)}
      {...props}
    >
      {children}
      <div
        ref={setSpacerElement}
        aria-hidden="true"
        data-message-scroller-spacer=""
        hidden={true}
        className={spacerClassName}
      />
    </div>
  );
}

export type MessageScrollerItemProps = React.ComponentProps<"div"> & {
  messageId?: string;
  scrollAnchor?: boolean;
};

export function MessageScrollerItem({
  className,
  messageId,
  ref,
  scrollAnchor = false,
  children,
  ...props
}: MessageScrollerItemProps) {
  const registerMessage = React.useContext(RegisterMessageContext);
  if (registerMessage === null)
    throw new Error("MessageScrollerItem must be used within a MessageScroller.");
  const previousElement = React.useRef<HTMLElement | null>(null);

  const handleRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      const previous = previousElement.current;
      previousElement.current = node;
      if (messageId !== undefined && messageId !== "") registerMessage(messageId, node, previous);
      assignRef<HTMLDivElement>(ref, node);
    },
    [messageId, ref, registerMessage],
  );

  return (
    <div
      ref={handleRef}
      data-slot="message-scroller-item"
      data-message-id={messageId}
      data-scroll-anchor={scrollAnchor ? "true" : "false"}
      className={cn(
        "min-w-0 shrink-0 [contain-intrinsic-size:auto_10rem] [content-visibility:auto]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

type MessageScrollerButtonVariant =
  | "default"
  | "outline"
  | "secondary"
  | "ghost"
  | "ghost-muted"
  | "warning"
  | "destructive"
  | "link";
type MessageScrollerButtonSize =
  | "default"
  | "xs"
  | "sm"
  | "lg"
  | "icon"
  | "icon-xs"
  | "icon-sm"
  | "icon-lg";

// Keeps the shadcn button's look (border + muted hover, icon size) without
// importing the shadcn Button, so the render element can be the ui-sdk Button.
const messageScrollerButtonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-xs/relaxed font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border hover:bg-input/50 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-input/30",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary-hover aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        "ghost-muted":
          "text-muted-foreground hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        warning:
          "text-warning hover:bg-warning/10 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-warning/20",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-7 gap-1 px-2 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        xs: "h-5 gap-1 rounded-sm px-2 text-3xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-2.5",
        sm: "h-6 gap-1 px-2 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        lg: "h-8 gap-1 px-2.5 text-xs/relaxed has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-xs": "size-5 rounded-sm [&_svg:not([class*='size-'])]:size-2.5",
        "icon-sm": "size-6 [&_svg:not([class*='size-'])]:size-3",
        "icon-lg": "size-8 [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type MessageScrollerButtonProps = Omit<
  PartProps<"button", MessageScrollerRenderState>,
  "className"
> & {
  className?: string;
  direction?: MessageScrollerButtonDirection;
  variant?: MessageScrollerButtonVariant;
  size?: MessageScrollerButtonSize;
  behavior?: ScrollBehavior;
};

type MessageScrollerButtonBaseProps = {
  type: NonNullable<React.ButtonHTMLAttributes<HTMLButtonElement>["type"]>;
  inert: boolean;
  tabIndex: number | undefined;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: React.ReactNode | ((state: MessageScrollerRenderState) => React.ReactNode);
  className: string;
  "data-active": "true" | "false";
  "data-direction": MessageScrollerButtonDirection;
  "data-slot": "message-scroller-button";
  "data-variant": NonNullable<MessageScrollerButtonProps["variant"]>;
  "data-size": NonNullable<MessageScrollerButtonProps["size"]>;
};

export function MessageScrollerButton({
  behavior = "smooth",
  className,
  children,
  direction = "end",
  onClick,
  render,
  size = "icon-sm",
  tabIndex,
  type = "button",
  variant = "secondary",
  ...props
}: MessageScrollerButtonProps) {
  const { scrollToEnd, scrollToStart, stateStore } = useMessageScrollerContext();
  const onClickRef = React.useRef(onClick);
  onClickRef.current = onClick;

  const subscribe = React.useCallback(
    (onStoreChange: () => void) => stateStore.subscribe(onStoreChange),
    [stateStore],
  );
  const active = React.useSyncExternalStore(
    subscribe,
    () => {
      const state = stateStore.getSnapshot();
      return direction === "start" ? state.start : state.end;
    },
    () => {
      const state = stateStore.getSnapshot();
      return direction === "start" ? state.start : state.end;
    },
  );

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!active) return;
    onClickRef.current?.(event);
    if (event.defaultPrevented) return;
    event.currentTarget.blur();
    if (direction === "start") {
      scrollToStart({ behavior });
    } else {
      scrollToEnd({ behavior });
    }
  };

  const defaultChildren = (
    <>
      <ArrowDownIcon />
      <span className="sr-only">{direction === "end" ? "Scroll to end" : "Scroll to start"}</span>
    </>
  );

  const baseProps: MessageScrollerButtonBaseProps = {
    type,
    inert: !active,
    tabIndex: active ? tabIndex : -1,
    onClick: handleClick,
    children: children ?? defaultChildren,
    className: cn(
      messageScrollerButtonVariants({ variant, size }),
      "absolute inset-s-1/2 -translate-x-1/2 border-border bg-background text-foreground transition duration-200 hover:bg-muted hover:text-foreground data-[active=false]:pointer-events-none data-[active=false]:scale-95 data-[active=false]:opacity-0 data-[active=false]:duration-400 data-[active=false]:ease-in-expo data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100 data-[active=true]:ease-out-quint data-[direction=end]:bottom-4 data-[direction=end]:data-[active=false]:translate-y-full data-[direction=start]:top-4 data-[direction=start]:data-[active=false]:-translate-y-full rtl:translate-x-1/2 data-[direction=start]:[&_svg]:rotate-180",
      className,
    ),
    "data-active": active ? "true" : "false",
    "data-direction": direction,
    "data-slot": "message-scroller-button",
    "data-variant": variant ?? "secondary",
    "data-size": size ?? "icon-sm",
  };
  const mergedProps = { ...baseProps, ...props };

  // The ui-sdk Button injects data-slot="button" as a primitive attr; the
  // message-scroller invariant needs "message-scroller-button" on the rendered
  // button, so the render element restates it (props pass through the outer
  // render path unchanged).
  return renderElement(
    "button",
    mergedProps,
    render ?? <UiButton render={<button data-slot="message-scroller-button" />} />,
    {
      active,
      direction,
      slot: "message-scroller-button",
      variant: variant ?? "secondary",
      size: size ?? "icon-sm",
    },
  );
}

export { useMessageScroller, useMessageScrollerScrollable, useMessageScrollerVisibility };
