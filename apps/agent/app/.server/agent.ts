import { Config, Effect, Layer, ManagedRuntime, MutableRef } from "effect";
import { nodePlatformLayer, type NodePlatform } from "memory-agent/node-platform";
import { defaultStorageFolder, memoryAgentLayer, stopAllCommands } from "memory-agent";
import { configureRuntimeRoot } from "memory-agent/runtime-resources";
import { buildConfigLayer, type BuildServerConfig } from "./build-config.ts";
import { observabilityLayer } from "./observability.ts";

// Config is evaluated when the runtime first builds its services, after CLI options are applied.
type MemoryAgentLayer = ReturnType<typeof memoryAgentLayer>;
const engineConfig = MutableRef.make<{
  readonly storageFolder: string | undefined;
  readonly buildConfig: BuildServerConfig;
  readonly release: string;
}>({
  storageFolder: undefined,
  buildConfig: {},
  release: "0.0.0-dev",
});

/** Called by the bundled server entry before the first request builds any agent service. */
export function configureAgentEngine(options: {
  readonly storageFolder: string;
  readonly runtimeRoot: string | null;
  /** Settings embedded in the executable; the runtime environment overrides each of them. */
  readonly buildConfig: BuildServerConfig;
  /** The release version this executable was built as; defect reports name it. */
  readonly release: string;
}): void {
  MutableRef.set(engineConfig, {
    storageFolder: options.storageFolder,
    buildConfig: options.buildConfig,
    release: options.release,
  });
  configureRuntimeRoot(options.runtimeRoot);
}
const agentLayer: Layer.Layer<
  Layer.Success<MemoryAgentLayer>,
  Layer.Error<MemoryAgentLayer> | Config.ConfigError
> = Layer.unwrap(
  Effect.suspend(() => {
    const { storageFolder } = MutableRef.get(engineConfig);
    return storageFolder === undefined
      ? Effect.flatMap(defaultStorageFolder, (home) =>
          Config.String("CONTEXT_AGENT_HOME").pipe(Config.withDefault(home)),
        )
      : Effect.succeed(storageFolder);
  }).pipe(Effect.map(memoryAgentLayer)),
);
// The tracer sits below the agent services so their construction and every later run are traced.
const runtimeLayer: Layer.Layer<
  Layer.Success<typeof agentLayer> | Layer.Success<typeof observabilityLayer> | NodePlatform,
  Layer.Error<typeof agentLayer> | Layer.Error<typeof observabilityLayer>
> = agentLayer.pipe(
  Layer.provide(
    Layer.suspend(() => {
      const { buildConfig, release } = MutableRef.get(engineConfig);
      return buildConfigLayer({ ...buildConfig, CONTEXT_AGENT_RELEASE: release });
    }),
  ),
  Layer.provideMerge(observabilityLayer),
  Layer.provideMerge(nodePlatformLayer),
);
type AgentRuntime = ManagedRuntime.ManagedRuntime<
  Layer.Success<typeof runtimeLayer>,
  Layer.Error<typeof runtimeLayer>
>;

function createAgentRuntime(): AgentRuntime {
  // The server entry configures storage before the first request builds this layer.
  return ManagedRuntime.make(runtimeLayer);
}

/** The single memory-agent runtime of this server process. Server-only. */
export const agent = createAgentRuntime();

/** The engine owner's Scope disposes this exact runtime from the server build. */
export function disposeAgent(): Promise<void> {
  stopAllCommands();
  return agent.dispose();
}
