import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Ref,
  Scope,
  Stream,
} from "effect";

/** The reason the owner aborts a run's controller with when it shuts down; a cancel has another. */
export const serviceShutdown = "service_shutdown";

/** Whether the signal aborted because its owning service shut down: the reason, or an Error carrying it. */
export const abortedByShutdown = (signal: AbortSignal) =>
  signal.aborted &&
  (signal.reason === serviceShutdown ||
    (Predicate.isError(signal.reason) && signal.reason.message === serviceShutdown));

interface ControllerLink {
  readonly controller: AbortController;
  readonly detach: Effect.Effect<void>;
}

/** Live runs and the loop's cancel read a controller, while Effect owns the lifetime of its signal. */
const linkController = (signal: AbortSignal, shutdownReason: string) =>
  Effect.sync((): ControllerLink => {
    const controller = new AbortController();
    const abort = () => controller.abort(shutdownReason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return {
      controller,
      detach: Effect.sync(() => signal.removeEventListener("abort", abort)),
    };
  });

export interface RunCancellation {
  readonly controller: AbortController;
  readonly release: Effect.Effect<void>;
  readonly cancel: Effect.Effect<void>;
  /** Wait for execution cleanup while its output is still being drained and persisted. */
  readonly settled: Effect.Effect<void>;
  /** The run's events, read by a fiber the owning service keeps, so they outlive the request. */
  readonly publish: <A, E>(input: Stream.Stream<A, E>) => Effect.Effect<Stream.Stream<A, E>>;
}

/** A run outlives request handlers, but never its owning service. */
const allocate = Effect.fn("RunCancellations.allocate")(function* (options: {
  readonly owner: Scope.Scope;
  readonly shutdownReason: string;
}): Effect.fn.Return<RunCancellation> {
  const scope = yield* Scope.fork(options.owner);
  const linked = yield* Ref.make(Option.none<ControllerLink>());
  const detach = Effect.flatMap(
    Ref.get(linked),
    Option.match({ onNone: () => Effect.void, onSome: (link) => link.detach }),
  );
  // Scope closes in reverse order: abort the Effect signal before removing SDK listeners.
  yield* Scope.addFinalizer(scope, detach);
  const signal = yield* Effect.abortSignal.pipe(Effect.provideService(Scope.Scope, scope));
  const controller = yield* linkController(signal, options.shutdownReason);
  yield* Ref.set(linked, Option.some(controller));
  /** The fiber that reads the run's events, once it started. */
  const reading = yield* Ref.make(Option.none<Fiber.Fiber<unknown, unknown>>());
  const released = yield* Ref.make(false);
  const release = Ref.set(released, true).pipe(
    Effect.andThen(Ref.get(reading)),
    Effect.flatMap((fiber) => Effect.transposeOption(Option.map(fiber, Fiber.interrupt))),
    Effect.ensuring(detach),
    Effect.ensuring(Scope.close(scope, Exit.void)),
    Effect.asVoid,
    Effect.uninterruptible,
  );
  const fork = Effect.fnUntraced(function* <A, E>(work: Effect.Effect<A, E>) {
    const fiber = yield* Effect.forkIn(work, options.owner, { startImmediately: true });
    // Abort with the owner reason before Scope interrupts the producer Fiber.
    yield* Scope.addFinalizer(
      options.owner,
      Effect.sync(() => controller.controller.abort(options.shutdownReason)).pipe(
        Effect.when(Effect.map(Ref.get(released), (was) => !was)),
      ),
    );
    yield* Ref.set(reading, Option.some(fiber));
    return fiber;
  });
  return {
    controller: controller.controller,
    // A completed stream detaches before closing, preserving its committed finish.
    release,
    settled: Ref.get(reading).pipe(
      Effect.flatMap((fiber) => Effect.transposeOption(Option.map(fiber, Fiber.await))),
      Effect.asVoid,
    ),
    publish: Effect.fnUntraced(function* <A, E>(input: Stream.Stream<A, E>) {
      const queue = yield* Queue.bounded<A, E | Cause.Done>(1);
      yield* Scope.addFinalizer(scope, Queue.shutdown(queue));
      const producer = Stream.runForEach(input, (value) => Queue.offer(queue, value)).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Queue.end(queue) : Queue.failCause(queue, exit.cause),
        ),
      );
      yield* fork(producer);
      // The owning service's fiber reads the events, so only its shutdown interrupts the reader:
      // the run is then told the owner's reason before it is interrupted, as `fork` tells it.
      const shutDown = Effect.sync(() => controller.controller.abort(options.shutdownReason));
      return Stream.fromQueue(queue).pipe(
        Stream.onExit((exit) =>
          Exit.hasInterrupts(exit) ? Effect.andThen(shutDown, release) : release,
        ),
      );
    }),
    cancel: Effect.sync(() => controller.controller.abort()).pipe(
      Effect.ensuring(release),
      Effect.uninterruptible,
    ),
  };
}, Effect.uninterruptible);

export class RunCancellations extends Context.Service<
  RunCancellations,
  {
    readonly allocate: (shutdownReason: string) => Effect.Effect<RunCancellation>;
  }
>()("memory-agent/runtime/run-cancellation/RunCancellations") {
  static readonly layer = Layer.effect(
    RunCancellations,
    Effect.gen(function* () {
      const owner = yield* Effect.scope;
      return { allocate: (shutdownReason) => allocate({ owner, shutdownReason }) };
    }),
  );
}
