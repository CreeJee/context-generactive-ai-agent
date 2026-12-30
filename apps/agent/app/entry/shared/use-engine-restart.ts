import { useSyncExternalStore } from "react";
import { engineRestartSnapshot, subscribeEngineRestart } from "./engine-restart";

/** React binding kept separate from the non-React store so this module has consistent exports. */
export const useEngineRestartRequired = () =>
  useSyncExternalStore(subscribeEngineRestart, engineRestartSnapshot, () => false);
