// The import pass in a worker thread. Reading transcripts, hiding secrets in them and writing them
// as memory nodes is steady CPU work; on the server's main thread it held up every request meanwhile.
// In a source checkout Node runs this file as TypeScript; the executable ships it bundled
// (`scripts/package.ts`).
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import { Clock, Effect, Layer, Path, Queue, Ref, Schema, Stream } from "effect";
import { RpcServer } from "effect/rpc";
import { workerData } from "node:worker_threads";
import { GlobalSettings } from "../settings/global.ts";
import { EngineDataDirectory } from "../settings/storage-folder.ts";
import { Database } from "../db/database.ts";
import { Projects } from "../projects/projects.ts";
import { failureTags } from "../runtime/logged-failures.ts";
import { workerObservabilityLayer } from "../runtime/worker-observability.ts";
import { runNativeEffect } from "../runtime/native-effect.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { Sessions } from "../sessions/sessions.ts";
import { BulkMemoryNodes } from "./bulk.ts";
import { ProjectWorktrees } from "./worktree-projects.ts";
import { TranscriptPass } from "./pass.ts";
import {
  ConversationImportRpcs,
  ConversationImportWorkerFailed,
  ConversationImportWorkerSetup,
  PassEvent,
} from "./worker-protocol.ts";
import { WriteSlots } from "./write-slots.ts";

/** Progress is sent at most this often; the last count of a pass always goes out. */
const progressEveryMs = 100;

/**
 * The cause stays in this worker's log; only the reason crosses to the server. `failure` names the
 * failures' tags and reasons, such as the import store step, so the line says where it stopped.
 */
const failed =
  (reason: ConversationImportWorkerFailed["reason"], message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logError(message, { failure: failureTags(cause) }, cause)),
      Effect.mapError(() => ConversationImportWorkerFailed.make({ reason })),
    );

const handlers = ConversationImportRpcs.toLayer(
  Effect.gen(function* () {
    const pass = yield* TranscriptPass;
    const slots = yield* WriteSlots;
    return ConversationImportRpcs.of({
      Count: () => pass.counts.pipe(failed("count", "Import count failed")),
      WriteSlots: () => slots.asked,
      WriteSlot: () => slots.grant,
      Run: () =>
        Stream.callback<PassEvent, ConversationImportWorkerFailed>((queue) =>
          Effect.gen(function* () {
            const sentAt = yield* Ref.make(0);
            const { progress, counts } = yield* pass
              .run((progress) =>
                Queue.offer(queue, PassEvent.cases.Progress.make(progress)).pipe(
                  Effect.when(
                    Effect.flatMap(Clock.currentTimeMillis, (now) =>
                      Ref.modify(sentAt, (last): [boolean, number] =>
                        now - last < progressEveryMs ? [false, last] : [true, now],
                      ),
                    ),
                  ),
                  Effect.asVoid,
                ),
              )
              .pipe(failed("pass", "Import pass failed"));
            yield* Queue.offer(queue, PassEvent.cases.Finished.make({ ...progress, counts }));
            yield* Queue.end(queue);
          }),
        ),
    });
  }),
);

// Its own connection to the same database; WAL lets the server read while this writes.
const services = Layer.unwrap(
  Effect.gen(function* () {
    const setup = yield* Schema.decodeUnknownEffect(ConversationImportWorkerSetup)(workerData);
    const paths = yield* Path.Path;
    return TranscriptPass.layer(setup.home).pipe(
      Layer.provideMerge(Sessions.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Projects.layer,
          GlobalSettings.layer,
          BulkMemoryNodes.layer,
          SecretRedactor.layer,
          ProjectWorktrees.layer,
          WriteSlots.layer,
        ),
      ),
      Layer.provideMerge(
        Layer.merge(
          EngineDataDirectory.layer(setup.storageFolder),
          Database.layer(paths.join(setup.storageFolder, "agent.db")),
        ),
      ),
    );
  }),
).pipe(Layer.provide(NodePath.layer));

const protocol = RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(NodeWorkerRunner.layer));
const server = RpcServer.layer(ConversationImportRpcs).pipe(
  Layer.provide(handlers),
  Layer.provide(services),
  Layer.provide(protocol),
);

// The worker's failed spans go to the owner thread, which puts them in defect notices and
// reports under the run that caused them.
await runNativeEffect(Layer.launch(Layer.provide(server, workerObservabilityLayer)));
