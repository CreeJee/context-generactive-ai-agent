<!DOCTYPE html><html lang="ko"><head><meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><link rel="modulepreload" href="/@fs/Users/creejee/etc/context-generactive-agent/node_modules/.pnpm/@react-router+dev@8.4.0_@voidzero-dev+vite-plus-core@1.3.0_@types+node@26.6.5_jiti@2.7._958e6fe3e7572f87c3d41d8c941a62e7/node_modules/@react-router/dev/dist/config/defaults/entry.client.tsx"/><link rel="modulepreload" href="/app/root.tsx"/><script>(() => {
  let theme = "system";
  try { theme = localStorage.getItem("context-agent-theme") || "system"; } catch {}
  document.documentElement.classList.toggle("dark",
    theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches));
})();</script><link data-react-router-critical-css="" rel="stylesheet" href="/@react-router/critical.css?pathname=/@id/@tanstack/ai-persistence"/></head><body><main class="pt-16 p-4 container mx-auto"><h1>404</h1><p>The requested page could not be found.</p></main><script>((storageKey, restoreKey) => {
		if (!window.history.state || !window.history.state.key) {
			let key = Math.random().toString(32).slice(2);
			window.history.replaceState({ key }, "");
		}
		try {
			let storedY = JSON.parse(sessionStorage.getItem(storageKey) || "{}")[restoreKey || window.history.state.key];
			if (typeof storedY === "number") window.scrollTo(0, storedY);
		} catch (error) {
			console.error(error);
			sessionStorage.removeItem(storageKey);
		}
	})("react-router-scroll-positions", null)</script><script>window.__reactRouterContext = {"basename":"/","future":{"unstable_enableNodeReadableStream":true,"unstable_optimizeDeps":false},"routeDiscovery":{"mode":"lazy","manifestPath":"/__manifest"},"ssr":true,"isSpaMode":false,"criticalCss":{"rel":"stylesheet","href":"/@react-router/critical.css?pathname=/@id/@tanstack/ai-persistence"}};window.__reactRouterContext.stream = new ReadableStream({start(controller){window.__reactRouterContext.streamController = controller;}}).pipeThrough(new TextEncoderStream());</script><script type="module" async="">import "/@id/__x00__virtual:react-router/inject-hmr-runtime";;
import * as route0 from "/app/root.tsx";
  window.__reactRouterManifest = {
  "version": "0.5443858564840865",
  "url": "/@id/__x00__virtual:react-router/browser-manifest",
  "hmr": {
    "runtime": "/@id/__x00__virtual:react-router/inject-hmr-runtime"
  },
  "entry": {
    "module": "/@fs/Users/creejee/etc/context-generactive-agent/node_modules/.pnpm/@react-router+dev@8.4.0_@voidzero-dev+vite-plus-core@1.3.0_@types+node@26.6.5_jiti@2.7._958e6fe3e7572f87c3d41d8c941a62e7/node_modules/@react-router/dev/dist/config/defaults/entry.client.tsx",
    "imports": []
  },
  "routes": {
    "root": {
      "id": "root",
      "path": "",
      "module": "/app/root.tsx",
      "hasAction": false,
      "hasLoader": false,
      "hasClientAction": false,
      "hasClientLoader": false,
      "hasClientMiddleware": false,
      "hasDefaultExport": true,
      "hasErrorBoundary": true,
      "imports": []
    },
    "routes/_index": {
      "id": "routes/_index",
      "parentId": "root",
      "index": true,
      "module": "/app/routes/_index.tsx",
      "hasAction": false,
      "hasLoader": false,
      "hasClientAction": false,
      "hasClientLoader": false,
      "hasClientMiddleware": false,
      "hasDefaultExport": true,
      "hasErrorBoundary": false,
      "imports": []
    }
  }
};
  window.__reactRouterRouteModules = {"root":route0};

import("/@fs/Users/creejee/etc/context-generactive-agent/node_modules/.pnpm/@react-router+dev@8.4.0_@voidzero-dev+vite-plus-core@1.3.0_@types+node@26.6.5_jiti@2.7._958e6fe3e7572f87c3d41d8c941a62e7/node_modules/@react-router/dev/dist/config/defaults/entry.client.tsx");</script><!--$--><script>window.__reactRouterContext.streamController.enqueue("[{\"_1\":2,\"_3\":-5,\"_4\":5},\"loaderData\",{},\"actionData\",\"errors\",{\"_6\":7},\"root\",[\"ErrorResponse\",8,9,10],\"Error: No route matches URL \\\"/@id/@tanstack/ai-persistence\\\"\",404,\"Not Found\"]\n");</script><!--$--><script>window.__reactRouterContext.streamController.close();</script><!--/$--><!--/$--></body></html>