import tailwindcss from "@tailwindcss/vite";
import { lingui } from "@lingui/vite-plugin";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";

export default defineConfig({
  plugins: [
    lingui({ macroTransform: true, configPath: `${import.meta.dirname}/lingui.config.ts` }),
    tailwindcss(),
  ],
  resolve: { tsconfigPaths: true },
  test: {
    // Activates the Korean catalog, as the app root does, before any component renders.
    setupFiles: ["apps/agent/app/i18n.ts"],
    include: ["apps/agent/app/**/*.browser.tsx"],
    browser: {
      enabled: true,
      provider: playwright(),
      instances: [{ browser: "chromium", headless: true }],
    },
  },
});
