import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** Absolute path of the locally built addon. */
export const addonPath = fileURLToPath(new URL("./native-io.node", import.meta.url));

/** Loads the addon. Throws when `vp run build` has not produced the binary on this machine. */
export function loadNativeIo() {
  return createRequire(import.meta.url)(addonPath);
}
