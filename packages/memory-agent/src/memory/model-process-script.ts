import { Cause, Effect, Exit, type Layer as LayerType, Layer } from "effect";
import { nativeFailure } from "../runtime/native-effect.ts";
import { processObservabilityLayer } from "../runtime/worker-observability.ts";

/**
 * Runs a model script's RPC server until its owner closes it (`model-process.ts`), then ends the
 * process. Not awaited at the script's top level: the executable loads scripts with `require`,
 * which takes no module that awaits there.
 */
export function serveModel<E>(server: LayerType.Layer<never, E>): void {
  // Ctrl+C in a terminal reaches this process too, but the app decides when the model stops.
  process.on("SIGINT", () => undefined);
  process.on("SIGHUP", () => undefined);
  // The owner is gone, even killed outright. Exiting the usual way would run onnxruntime's exit
  // handlers around a session still loaded; there is nothing here left to save.
  process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
  // By the time the server ends, its Scope has released the model. An interrupted download's
  // socket must not keep the process open.
  const end = () => process.exit(0);
  // The script's failed spans go to its owner, which puts them in defect notices and reports under
  // the run that caused them.
  const serving = server.pipe(Layer.provide(processObservabilityLayer), Layer.launch);
  void Effect.runPromiseExit(serving).then(
    Exit.match({
      onSuccess: end,
      // Closed by its owner, the server is interrupted. Anything else is the script's own failure:
      // left unhandled, it goes to stderr and the process ends with an error.
      onFailure: (cause) =>
        Cause.hasInterruptsOnly(cause) ? end() : Promise.reject(nativeFailure(cause).cause),
    }),
  );
}
