import { createHotContext as __vite__createHotContext } from "/@vite/client";import.meta.hot = __vite__createHotContext("/app/entry/chat/chat-history.tsx");const useCallback = __vite__cjsImport5_react["useCallback"]; const useEffect = __vite__cjsImport5_react["useEffect"]; const useLayoutEffect = __vite__cjsImport5_react["useLayoutEffect"]; const useRef = __vite__cjsImport5_react["useRef"]; const useState = __vite__cjsImport5_react["useState"];const _jsxDEV = __vite__cjsImport10_react_jsxDevRuntime["jsxDEV"];import RefreshRuntime from "/@id/__x00__virtual:react-router/hmr-runtime";const inWebWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;let prevRefreshReg;let prevRefreshSig;if (import.meta.hot && !inWebWorker) {  if (!window.__vite_plugin_react_preamble_installed__) {    throw new Error(      "React Router Vite plugin can't detect preamble. Something is wrong."    );  }  prevRefreshReg = window.$RefreshReg$;  prevRefreshSig = window.$RefreshSig$;  window.$RefreshReg$ = (type, id) => {    RefreshRuntime.register(type, "/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/chat-history.tsx" + " " + id)  };  window.$RefreshSig$ = RefreshRuntime.createSignatureFunctionForTransform;}var _s = $RefreshSig$();
import { runUiEffect, uiPromise } from "/app/entry/shared/ui-effect.ts";
import { Effect } from "/node_modules/.vite/deps/effect.js?v=7823a338";
import { MessageSquareIcon } from "/node_modules/.vite/deps/lucide-react.js?v=7823a338";
import __vite__cjsImport5_react from "/node_modules/.vite/deps/react.js?v=7823a338";
import { Button } from "/app/components/ui/button.tsx";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "/app/components/ui/empty.tsx";
import { ScrollArea } from "/app/components/ui/scroll-area.tsx";
import { cn } from "/node_modules/.vite/deps/cn.js?v=7823a338";
var _jsxFileName = "/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/chat-history.tsx";
import __vite__cjsImport10_react_jsxDevRuntime from "/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=7823a338";
/** Owns history paging and scroll position; the caller owns the content of each message. */
export function ChatHistory({
  messages,
  hasOlderMessages,
  loadOlderMessages,
  renderMessage,
  children
}) {
  _s();
  const viewport = useRef(null);
  const content = useRef(null);
  const topSentinel = useRef(null);
  const pinnedToBottom = useRef(true);
  const pendingPrepend = useRef(null);
  const [initialScrollDone, setInitialScrollDone] = useState(false);
  const [olderLoadFailed, setOlderLoadFailed] = useState(false);
  const loadPreviousMessages = useCallback(
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  (retry = false) => runUiEffect(Effect.gen(function* () {
    const scroll = viewport.current;
    if (!(scroll !== null) || !hasOlderMessages || pendingPrepend.current !== null || olderLoadFailed && !retry) return;
    pendingPrepend.current = {
      count: messages.length,
      scrollTop: scroll.scrollTop,
      scrollHeight: scroll.scrollHeight
    };
    pinnedToBottom.current = false;
    setOlderLoadFailed(false);
    yield* uiPromise(loadOlderMessages).pipe(Effect.catchTag("UnknownError", () => Effect.sync(() => {
      pendingPrepend.current = null;
      setOlderLoadFailed(true);
    })));
  })), [hasOlderMessages, loadOlderMessages, messages.length, olderLoadFailed]);
  useLayoutEffect(() => {
    const scroll = viewport.current;
    if (!(scroll !== null) || messages.length === 0) return;
    if (!initialScrollDone) {
      scroll.scrollTop = scroll.scrollHeight;
      pinnedToBottom.current = true;
      setInitialScrollDone(true);
      return;
    }
    const prepend = pendingPrepend.current;
    if (prepend !== null) {
      if (messages.length > prepend.count) {
        // Keep the old viewport content in place when a page is inserted above it.
        scroll.scrollTop = prepend.scrollTop + scroll.scrollHeight - prepend.scrollHeight;
        pendingPrepend.current = null;
      } else if (!hasOlderMessages) {
        pendingPrepend.current = null;
      }
      return;
    }
    if (pinnedToBottom.current) scroll.scrollTop = scroll.scrollHeight;
  }, [messages, hasOlderMessages, initialScrollDone]);
  useEffect(() => {
    const scroll = viewport.current;
    const target = content.current;
    if (!(scroll !== null) || !(target !== null)) return;
    const observer = new ResizeObserver(() => {
      if (initialScrollDone && pinnedToBottom.current && !(pendingPrepend.current !== null)) scroll.scrollTop = scroll.scrollHeight;
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [initialScrollDone]);
  useEffect(() => {
    const scroll = viewport.current;
    const target = topSentinel.current;
    if (!initialScrollDone || !hasOlderMessages || olderLoadFailed || !(scroll !== null) || !(target !== null)) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) void loadPreviousMessages();
    }, {
      root: scroll,
      rootMargin: "200px 0px 0px 0px"
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasOlderMessages, initialScrollDone, loadPreviousMessages, olderLoadFailed]);
  return /* @__PURE__ */_jsxDEV(ScrollArea, {
    className: "min-h-0 flex-1",
    viewportRef: viewport,
    onViewportScroll: event => {
      const scroll = event.currentTarget;
      pinnedToBottom.current = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
    },
    children: /* @__PURE__ */_jsxDEV("div", {
      ref: content,
      className: cn("relative mx-auto flex max-w-3xl flex-col gap-5 px-6 pb-6", messages.length > 0 && "pt-6"),
      children: [messages.length === 0 && /* @__PURE__ */_jsxDEV(Empty, {
        className: "mt-24",
        children: /* @__PURE__ */_jsxDEV(EmptyHeader, {
          children: [/* @__PURE__ */_jsxDEV(EmptyMedia, {
            variant: "icon",
            children: /* @__PURE__ */_jsxDEV(MessageSquareIcon, {}, void 0, false, {
              fileName: _jsxFileName,
              lineNumber: 151,
              columnNumber: 17
            }, this)
          }, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 150,
            columnNumber: 15
          }, this), /* @__PURE__ */_jsxDEV(EmptyTitle, {
            children: "새 대화"
          }, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 153,
            columnNumber: 15
          }, this), /* @__PURE__ */_jsxDEV(EmptyDescription, {
            children: "이전 세션과 다른 프로젝트에서 나눈 대화도 기억해서 답해요."
          }, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 154,
            columnNumber: 15
          }, this)]
        }, void 0, true, {
          fileName: _jsxFileName,
          lineNumber: 149,
          columnNumber: 13
        }, this)
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 148,
        columnNumber: 11
      }, this), olderLoadFailed && /* @__PURE__ */_jsxDEV(Button, {
        type: "button",
        variant: "outline",
        onClick: () => void loadPreviousMessages(true),
        children: "이전 메시지를 불러오지 못했어요. 다시 시도"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 161,
        columnNumber: 11
      }, this), /* @__PURE__ */_jsxDEV("div", {
        ref: topSentinel,
        "aria-hidden": true,
        className: "absolute top-0 h-px w-full"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 165,
        columnNumber: 9
      }, this), messages.map((message, index) => /* @__PURE__ */_jsxDEV("div", {
        "data-chat-message": true,
        children: renderMessage(message, index)
      }, message.id, false, {
        fileName: _jsxFileName,
        lineNumber: 167,
        columnNumber: 11
      }, this)), children]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 140,
      columnNumber: 7
    }, this)
  }, void 0, false, {
    fileName: _jsxFileName,
    lineNumber: 132,
    columnNumber: 5
  }, this);
}
_s(ChatHistory, "qK2kKQ2vyFmRW5aUSYfg3upvX8k=");
_c = ChatHistory;
var _c;
$RefreshReg$(_c, "ChatHistory");
if (import.meta.hot && !inWebWorker) {
  window.$RefreshReg$ = prevRefreshReg;
  window.$RefreshSig$ = prevRefreshSig;
  RefreshRuntime.__hmr_import(import.meta.url).then((currentExports) => {
    RefreshRuntime.registerExportsForReactRefresh("/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/chat-history.tsx", currentExports);
    import.meta.hot.accept((nextExports) => {
      if (!nextExports) return;
      undefined && window.__reactRouterRouteModuleUpdates.set(undefined, nextExports);
      const invalidateMessage = RefreshRuntime.validateRefreshBoundaryAndEnqueueUpdate(currentExports, nextExports, []);
      if (invalidateMessage) import.meta.hot.invalidate(invalidateMessage);
    });
  });
}
//# sourceMappingURL=data:application/json;base64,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ZUFBQVIsT0FBQSxDQUFDckQsaUJBQUEsRUFBRCxDQUFvQjs7Ozs7VUFDVjs7OztvQkFDWixlQUFBcUQsT0FBQSxDQUFDMUMsVUFBQSxFQUFEO1lBQUFRLFFBQUEsRUFBWTtVQUFnQjs7OztvQkFDNUIsZUFBQWtDLE9BQUEsQ0FBQzdDLGdCQUFBLEVBQUQ7WUFBQVcsUUFBQSxFQUFrQjtVQUVBOzs7OztRQUNQOzs7OztNQUNSOzs7O2dCQUVSUyxlQUFBLElBQ0MsZUFBQXlCLE9BQUEsQ0FBQy9DLE1BQUEsRUFBRDtRQUFRd0QsSUFBQSxFQUFLO1FBQVNELE9BQUEsRUFBUTtRQUFVRSxPQUFBLEVBQUFBLENBQUEsS0FBZSxLQUFLakMsb0JBQUEsQ0FBcUIsSUFBSTtrQkFBRztNQUVoRjs7OztnQkFFVixlQUFBdUIsT0FBQSxDQUFDLE9BQUQ7UUFBS08sR0FBQSxFQUFLckMsV0FBQTtRQUFhO1FBQVkrQixTQUFBLEVBQVU7TUFBOEI7Ozs7Z0JBQzFFdkMsUUFBQSxDQUFTaUQsR0FBQSxFQUFLQyxPQUFBLEVBQVNDLEtBQUEsS0FDdEIsZUFBQWIsT0FBQSxDQUFDLE9BQUQ7UUFBc0I7a0JBQ25CbkMsYUFBQSxDQUFjK0MsT0FBQSxFQUFTQyxLQUFLO01BQzFCLEdBRktELE9BQUEsQ0FBUUUsRUFBQTs7OzthQUViLENBQ04sR0FDQWhELFFBQUE7Ozs7OztFQUVPOzs7OztBQUVoQjtBQUFBQyxFQUFBLENBN0pnQk4sV0FBQTtBQUFBc0QsRUFBQSxHQUFBdEQsV0FBQTtBQUFBLElBQUFzRCxFQUFBO0FBQUFDLFlBQUEsQ0FBQUQsRUFBQSIsIm5hbWVzIjpbInJ1blVpRWZmZWN0IiwidWlQcm9taXNlIiwiRWZmZWN0IiwiTWVzc2FnZVNxdWFyZUljb24iLCJ1c2VDYWxsYmFjayIsInVzZUVmZmVjdCIsInVzZUxheW91dEVmZmVjdCIsInVzZVJlZiIsInVzZVN0YXRlIiwiQnV0dG9uIiwiRW1wdHkiLCJFbXB0eURlc2NyaXB0aW9uIiwiRW1wdHlIZWFkZXIiLCJFbXB0eU1lZGlhIiwiRW1wdHlUaXRsZSIsIlNjcm9sbEFyZWEiLCJjbiIsIkNoYXRIaXN0b3J5IiwibWVzc2FnZXMiLCJoYXNPbGRlck1lc3NhZ2VzIiwibG9hZE9sZGVyTWVzc2FnZXMiLCJyZW5kZXJNZXNzYWdlIiwiY2hpbGRyZW4iLCJfcyIsInZpZXdwb3J0IiwiY29udGVudCIsInRvcFNlbnRpbmVsIiwicGlubmVkVG9Cb3R0b20iLCJwZW5kaW5nUHJlcGVuZCIsImluaXRpYWxTY3JvbGxEb25lIiwic2V0SW5pdGlhbFNjcm9sbERvbmUiLCJvbGRlckxvYWRGYWlsZWQiLCJzZXRPbGRlckxvYWRGYWlsZWQiLCJsb2FkUHJldmlvdXNNZXNzYWdlcyIsInJldHJ5IiwiZ2VuIiwic2Nyb2xsIiwiY3VycmVudCIsImNvdW50IiwibGVuZ3RoIiwic2Nyb2xsVG9wIiwic2Nyb2xsSGVpZ2h0IiwicGlwZSIsImNhdGNoVGFnIiwic3luYyIsInByZXBlbmQiLCJ0YXJnZXQiLCJvYnNlcnZlciIsIlJlc2l6ZU9ic2VydmVyIiwib2JzZXJ2ZSIsImRpc2Nvbm5lY3QiLCJJbnRlcnNlY3Rpb25PYnNlcnZlciIsImVudHJ5IiwiaXNJbnRlcnNlY3RpbmciLCJyb290Iiwicm9vdE1hcmdpbiIsIl9qc3hERVYiLCJjbGFzc05hbWUiLCJ2aWV3cG9ydFJlZiIsIm9uVmlld3BvcnRTY3JvbGwiLCJldmVudCIsImN1cnJlbnRUYXJnZXQiLCJjbGllbnRIZWlnaHQiLCJyZWYiLCJ2YXJpYW50IiwidHlwZSIsIm9uQ2xpY2siLCJtYXAiLCJtZXNzYWdlIiwiaW5kZXgiLCJpZCIsIl9jIiwiJFJlZnJlc2hSZWckIl0sImlnbm9yZUxpc3QiOltdLCJzb3VyY2VzIjpbImNoYXQtaGlzdG9yeS50c3giXSwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgcnVuVWlFZmZlY3QsIHVpUHJvbWlzZSB9IGZyb20gXCIuLi9zaGFyZWQvdWktZWZmZWN0XCI7XG5pbXBvcnQgeyBFZmZlY3QgfSBmcm9tIFwiZWZmZWN0XCI7XG5pbXBvcnQgdHlwZSB7IFVJTWVzc2FnZSB9IGZyb20gXCJAdGFuc3RhY2svYWktcmVhY3RcIjtcbmltcG9ydCB7IE1lc3NhZ2VTcXVhcmVJY29uIH0gZnJvbSBcImx1Y2lkZS1yZWFjdFwiO1xuaW1wb3J0IHsgdHlwZSBSZWFjdE5vZGUsIHVzZUNhbGxiYWNrLCB1c2VFZmZlY3QsIHVzZUxheW91dEVmZmVjdCwgdXNlUmVmLCB1c2VTdGF0ZSB9IGZyb20gXCJyZWFjdFwiO1xuaW1wb3J0IHsgQnV0dG9uIH0gZnJvbSBcIn4vY29tcG9uZW50cy91aS9idXR0b25cIjtcbmltcG9ydCB7XG4gIEVtcHR5LFxuICBFbXB0eURlc2NyaXB0aW9uLFxuICBFbXB0eUhlYWRlcixcbiAgRW1wdHlNZWRpYSxcbiAgRW1wdHlUaXRsZSxcbn0gZnJvbSBcIn4vY29tcG9uZW50cy91aS9lbXB0eVwiO1xuaW1wb3J0IHsgU2Nyb2xsQXJlYSB9IGZyb20gXCJ+L2NvbXBvbmVudHMvdWkvc2Nyb2xsLWFyZWFcIjtcbmltcG9ydCB7IGNuIH0gZnJvbSBcImNuXCI7XG5cbi8qKiBPd25zIGhpc3RvcnkgcGFnaW5nIGFuZCBzY3JvbGwgcG9zaXRpb247IHRoZSBjYWxsZXIgb3ducyB0aGUgY29udGVudCBvZiBlYWNoIG1lc3NhZ2UuICovXG5leHBvcnQgZnVuY3Rpb24gQ2hhdEhpc3Rvcnkoe1xuICBtZXNzYWdlcyxcbiAgaGFzT2xkZXJNZXNzYWdlcyxcbiAgbG9hZE9sZGVyTWVzc2FnZXMsXG4gIHJlbmRlck1lc3NhZ2UsXG4gIGNoaWxkcmVuLFxufToge1xuICBtZXNzYWdlczogcmVhZG9ubHkgVUlNZXNzYWdlW107XG4gIGhhc09sZGVyTWVzc2FnZXM6IGJvb2xlYW47XG4gIGxvYWRPbGRlck1lc3NhZ2VzOiAoKSA9PiBQcm9taXNlPHZvaWQ+O1xuICByZW5kZXJNZXNzYWdlOiAobWVzc2FnZTogVUlNZXNzYWdlLCBpbmRleDogbnVtYmVyKSA9PiBSZWFjdE5vZGU7XG4gIGNoaWxkcmVuOiBSZWFjdE5vZGU7XG59KSB7XG4gIGNvbnN0IHZpZXdwb3J0ID0gdXNlUmVmPEhUTUxEaXZFbGVtZW50PihudWxsKTtcbiAgY29uc3QgY29udGVudCA9IHVzZVJlZjxIVE1MRGl2RWxlbWVudD4obnVsbCk7XG4gIGNvbnN0IHRvcFNlbnRpbmVsID0gdXNlUmVmPEhUTUxEaXZFbGVtZW50PihudWxsKTtcbiAgY29uc3QgcGlubmVkVG9Cb3R0b20gPSB1c2VSZWYodHJ1ZSk7XG4gIGNvbnN0IHBlbmRpbmdQcmVwZW5kID0gdXNlUmVmPHtcbiAgICBjb3VudDogbnVtYmVyO1xuICAgIHNjcm9sbFRvcDogbnVtYmVyO1xuICAgIHNjcm9sbEhlaWdodDogbnVtYmVyO1xuICB9IHwgbnVsbD4obnVsbCk7XG4gIGNvbnN0IFtpbml0aWFsU2Nyb2xsRG9uZSwgc2V0SW5pdGlhbFNjcm9sbERvbmVdID0gdXNlU3RhdGUoZmFsc2UpO1xuICBjb25zdCBbb2xkZXJMb2FkRmFpbGVkLCBzZXRPbGRlckxvYWRGYWlsZWRdID0gdXNlU3RhdGUoZmFsc2UpO1xuICBjb25zdCBsb2FkUHJldmlvdXNNZXNzYWdlcyA9IHVzZUNhbGxiYWNrKFxuICAgIC8vIFByb21pc2UvYXN5bmMtaXRlcmF0b3IgYm91bmRhcnkgZm9yIHRoZSBuYXRpdmUgU0RLIGNhbGxlcjsgZG9tYWluIEVmZmVjdHMgcnVuIGluIHRoZSBjYWxsZXIgcnVudGltZS5cbiAgICAocmV0cnkgPSBmYWxzZSkgPT5cbiAgICAgIHJ1blVpRWZmZWN0KFxuICAgICAgICBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgICAgY29uc3Qgc2Nyb2xsID0gdmlld3BvcnQuY3VycmVudDtcbiAgICAgICAgICBpZiAoXG4gICAgICAgICAgICAhKHNjcm9sbCAhPT0gbnVsbCkgfHxcbiAgICAgICAgICAgICFoYXNPbGRlck1lc3NhZ2VzIHx8XG4gICAgICAgICAgICBwZW5kaW5nUHJlcGVuZC5jdXJyZW50ICE9PSBudWxsIHx8XG4gICAgICAgICAgICAob2xkZXJMb2FkRmFpbGVkICYmICFyZXRyeSlcbiAgICAgICAgICApXG4gICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgcGVuZGluZ1ByZXBlbmQuY3VycmVudCA9IHtcbiAgICAgICAgICAgIGNvdW50OiBtZXNzYWdlcy5sZW5ndGgsXG4gICAgICAgICAgICBzY3JvbGxUb3A6IHNjcm9sbC5zY3JvbGxUb3AsXG4gICAgICAgICAgICBzY3JvbGxIZWlnaHQ6IHNjcm9sbC5zY3JvbGxIZWlnaHQsXG4gICAgICAgICAgfTtcbiAgICAgICAgICBwaW5uZWRUb0JvdHRvbS5jdXJyZW50ID0gZmFsc2U7XG4gICAgICAgICAgc2V0T2xkZXJMb2FkRmFpbGVkKGZhbHNlKTtcbiAgICAgICAgICB5aWVsZCogdWlQcm9taXNlKGxvYWRPbGRlck1lc3NhZ2VzKS5waXBlKFxuICAgICAgICAgICAgRWZmZWN0LmNhdGNoVGFnKFwiVW5rbm93bkVycm9yXCIsICgpID0+XG4gICAgICAgICAgICAgIEVmZmVjdC5zeW5jKCgpID0+IHtcbiAgICAgICAgICAgICAgICBwZW5kaW5nUHJlcGVuZC5jdXJyZW50ID0gbnVsbDtcbiAgICAgICAgICAgICAgICBzZXRPbGRlckxvYWRGYWlsZWQodHJ1ZSk7XG4gICAgICAgICAgICAgIH0pLFxuICAgICAgICAgICAgKSxcbiAgICAgICAgICApO1xuICAgICAgICB9KSxcbiAgICAgICksXG4gICAgW2hhc09sZGVyTWVzc2FnZXMsIGxvYWRPbGRlck1lc3NhZ2VzLCBtZXNzYWdlcy5sZW5ndGgsIG9sZGVyTG9hZEZhaWxlZF0sXG4gICk7XG5cbiAgdXNlTGF5b3V0RWZmZWN0KCgpID0+IHtcbiAgICBjb25zdCBzY3JvbGwgPSB2aWV3cG9ydC5jdXJyZW50O1xuICAgIGlmICghKHNjcm9sbCAhPT0gbnVsbCkgfHwgbWVzc2FnZXMubGVuZ3RoID09PSAwKSByZXR1cm47XG4gICAgaWYgKCFpbml0aWFsU2Nyb2xsRG9uZSkge1xuICAgICAgc2Nyb2xsLnNjcm9sbFRvcCA9IHNjcm9sbC5zY3JvbGxIZWlnaHQ7XG4gICAgICBwaW5uZWRUb0JvdHRvbS5jdXJyZW50ID0gdHJ1ZTtcbiAgICAgIHNldEluaXRpYWxTY3JvbGxEb25lKHRydWUpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBjb25zdCBwcmVwZW5kID0gcGVuZGluZ1ByZXBlbmQuY3VycmVudDtcbiAgICBpZiAocHJlcGVuZCAhPT0gbnVsbCkge1xuICAgICAgaWYgKG1lc3NhZ2VzLmxlbmd0aCA+IHByZXBlbmQuY291bnQpIHtcbiAgICAgICAgLy8gS2VlcCB0aGUgb2xkIHZpZXdwb3J0IGNvbnRlbnQgaW4gcGxhY2Ugd2hlbiBhIHBhZ2UgaXMgaW5zZXJ0ZWQgYWJvdmUgaXQuXG4gICAgICAgIHNjcm9sbC5zY3JvbGxUb3AgPSBwcmVwZW5kLnNjcm9sbFRvcCArIHNjcm9sbC5zY3JvbGxIZWlnaHQgLSBwcmVwZW5kLnNjcm9sbEhlaWdodDtcbiAgICAgICAgcGVuZGluZ1ByZXBlbmQuY3VycmVudCA9IG51bGw7XG4gICAgICB9IGVsc2UgaWYgKCFoYXNPbGRlck1lc3NhZ2VzKSB7XG4gICAgICAgIHBlbmRpbmdQcmVwZW5kLmN1cnJlbnQgPSBudWxsO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBpZiAocGlubmVkVG9Cb3R0b20uY3VycmVudCkgc2Nyb2xsLnNjcm9sbFRvcCA9IHNjcm9sbC5zY3JvbGxIZWlnaHQ7XG4gIH0sIFttZXNzYWdlcywgaGFzT2xkZXJNZXNzYWdlcywgaW5pdGlhbFNjcm9sbERvbmVdKTtcblxuICB1c2VFZmZlY3QoKCkgPT4ge1xuICAgIGNvbnN0IHNjcm9sbCA9IHZpZXdwb3J0LmN1cnJlbnQ7XG4gICAgY29uc3QgdGFyZ2V0ID0gY29udGVudC5jdXJyZW50O1xuICAgIGlmICghKHNjcm9sbCAhPT0gbnVsbCkgfHwgISh0YXJnZXQgIT09IG51bGwpKSByZXR1cm47XG4gICAgY29uc3Qgb2JzZXJ2ZXIgPSBuZXcgUmVzaXplT2JzZXJ2ZXIoKCkgPT4ge1xuICAgICAgaWYgKGluaXRpYWxTY3JvbGxEb25lICYmIHBpbm5lZFRvQm90dG9tLmN1cnJlbnQgJiYgIShwZW5kaW5nUHJlcGVuZC5jdXJyZW50ICE9PSBudWxsKSlcbiAgICAgICAgc2Nyb2xsLnNjcm9sbFRvcCA9IHNjcm9sbC5zY3JvbGxIZWlnaHQ7XG4gICAgfSk7XG4gICAgb2JzZXJ2ZXIub2JzZXJ2ZSh0YXJnZXQpO1xuICAgIHJldHVybiAoKSA9PiBvYnNlcnZlci5kaXNjb25uZWN0KCk7XG4gIH0sIFtpbml0aWFsU2Nyb2xsRG9uZV0pO1xuXG4gIHVzZUVmZmVjdCgoKSA9PiB7XG4gICAgY29uc3Qgc2Nyb2xsID0gdmlld3BvcnQuY3VycmVudDtcbiAgICBjb25zdCB0YXJnZXQgPSB0b3BTZW50aW5lbC5jdXJyZW50O1xuICAgIGlmIChcbiAgICAgICFpbml0aWFsU2Nyb2xsRG9uZSB8fFxuICAgICAgIWhhc09sZGVyTWVzc2FnZXMgfHxcbiAgICAgIG9sZGVyTG9hZEZhaWxlZCB8fFxuICAgICAgIShzY3JvbGwgIT09IG51bGwpIHx8XG4gICAgICAhKHRhcmdldCAhPT0gbnVsbClcbiAgICApXG4gICAgICByZXR1cm47XG4gICAgY29uc3Qgb2JzZXJ2ZXIgPSBuZXcgSW50ZXJzZWN0aW9uT2JzZXJ2ZXIoXG4gICAgICAoW2VudHJ5XSkgPT4ge1xuICAgICAgICBpZiAoZW50cnk/LmlzSW50ZXJzZWN0aW5nKSB2b2lkIGxvYWRQcmV2aW91c01lc3NhZ2VzKCk7XG4gICAgICB9LFxuICAgICAgeyByb290OiBzY3JvbGwsIHJvb3RNYXJnaW46IFwiMjAwcHggMHB4IDBweCAwcHhcIiB9LFxuICAgICk7XG4gICAgb2JzZXJ2ZXIub2JzZXJ2ZSh0YXJnZXQpO1xuICAgIHJldHVybiAoKSA9PiBvYnNlcnZlci5kaXNjb25uZWN0KCk7XG4gIH0sIFtoYXNPbGRlck1lc3NhZ2VzLCBpbml0aWFsU2Nyb2xsRG9uZSwgbG9hZFByZXZpb3VzTWVzc2FnZXMsIG9sZGVyTG9hZEZhaWxlZF0pO1xuXG4gIHJldHVybiAoXG4gICAgPFNjcm9sbEFyZWFcbiAgICAgIGNsYXNzTmFtZT1cIm1pbi1oLTAgZmxleC0xXCJcbiAgICAgIHZpZXdwb3J0UmVmPXt2aWV3cG9ydH1cbiAgICAgIG9uVmlld3BvcnRTY3JvbGw9eyhldmVudCkgPT4ge1xuICAgICAgICBjb25zdCBzY3JvbGwgPSBldmVudC5jdXJyZW50VGFyZ2V0O1xuICAgICAgICBwaW5uZWRUb0JvdHRvbS5jdXJyZW50ID0gc2Nyb2xsLnNjcm9sbEhlaWdodCAtIHNjcm9sbC5zY3JvbGxUb3AgLSBzY3JvbGwuY2xpZW50SGVpZ2h0IDwgMTIwO1xuICAgICAgfX1cbiAgICA+XG4gICAgICA8ZGl2XG4gICAgICAgIHJlZj17Y29udGVudH1cbiAgICAgICAgY2xhc3NOYW1lPXtjbihcbiAgICAgICAgICBcInJlbGF0aXZlIG14LWF1dG8gZmxleCBtYXgtdy0zeGwgZmxleC1jb2wgZ2FwLTUgcHgtNiBwYi02XCIsXG4gICAgICAgICAgbWVzc2FnZXMubGVuZ3RoID4gMCAmJiBcInB0LTZcIixcbiAgICAgICAgKX1cbiAgICAgID5cbiAgICAgICAge21lc3NhZ2VzLmxlbmd0aCA9PT0gMCAmJiAoXG4gICAgICAgICAgPEVtcHR5IGNsYXNzTmFtZT1cIm10LTI0XCI+XG4gICAgICAgICAgICA8RW1wdHlIZWFkZXI+XG4gICAgICAgICAgICAgIDxFbXB0eU1lZGlhIHZhcmlhbnQ9XCJpY29uXCI+XG4gICAgICAgICAgICAgICAgPE1lc3NhZ2VTcXVhcmVJY29uIC8+XG4gICAgICAgICAgICAgIDwvRW1wdHlNZWRpYT5cbiAgICAgICAgICAgICAgPEVtcHR5VGl0bGU+7IOIIOuMgO2ZlDwvRW1wdHlUaXRsZT5cbiAgICAgICAgICAgICAgPEVtcHR5RGVzY3JpcHRpb24+XG4gICAgICAgICAgICAgICAg7J207KCEIOyEuOyFmOqzvCDri6Trpbgg7ZSE66Gc7KCd7Yq47JeQ7IScIOuCmOuIiCDrjIDtmZTrj4Qg6riw7Ja17ZW07IScIOuLte2VtOyalC5cbiAgICAgICAgICAgICAgPC9FbXB0eURlc2NyaXB0aW9uPlxuICAgICAgICAgICAgPC9FbXB0eUhlYWRlcj5cbiAgICAgICAgICA8L0VtcHR5PlxuICAgICAgICApfVxuICAgICAgICB7b2xkZXJMb2FkRmFpbGVkICYmIChcbiAgICAgICAgICA8QnV0dG9uIHR5cGU9XCJidXR0b25cIiB2YXJpYW50PVwib3V0bGluZVwiIG9uQ2xpY2s9eygpID0+IHZvaWQgbG9hZFByZXZpb3VzTWVzc2FnZXModHJ1ZSl9PlxuICAgICAgICAgICAg7J207KCEIOuplOyLnOyngOulvCDrtojrn6zsmKTsp4Ag66q77ZaI7Ja07JqULiDri6Tsi5wg7Iuc64+EXG4gICAgICAgICAgPC9CdXR0b24+XG4gICAgICAgICl9XG4gICAgICAgIDxkaXYgcmVmPXt0b3BTZW50aW5lbH0gYXJpYS1oaWRkZW4gY2xhc3NOYW1lPVwiYWJzb2x1dGUgdG9wLTAgaC1weCB3LWZ1bGxcIiAvPlxuICAgICAgICB7bWVzc2FnZXMubWFwKChtZXNzYWdlLCBpbmRleCkgPT4gKFxuICAgICAgICAgIDxkaXYga2V5PXttZXNzYWdlLmlkfSBkYXRhLWNoYXQtbWVzc2FnZT5cbiAgICAgICAgICAgIHtyZW5kZXJNZXNzYWdlKG1lc3NhZ2UsIGluZGV4KX1cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgKSl9XG4gICAgICAgIHtjaGlsZHJlbn1cbiAgICAgIDwvZGl2PlxuICAgIDwvU2Nyb2xsQXJlYT5cbiAgKTtcbn1cbiJdLCJmaWxlIjoiL1VzZXJzL2NyZWVqZWUvZXRjL2NvbnRleHQtZ2VuZXJhY3RpdmUtYWdlbnQvYXBwcy9hZ2VudC9hcHAvZW50cnkvY2hhdC9jaGF0LWhpc3RvcnkudHN4In0=