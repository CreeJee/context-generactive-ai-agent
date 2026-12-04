import { Effect, Match, Option } from "effect";
import { type CutCall, CutCallCheck } from "../loop/store.ts";
import { type BackgroundTasks, type CallTask, firstResultPage } from "../tools/background.ts";
import { delegateToolName } from "../tools/delegate.ts";
import { runCommandSpec } from "../tools/definitions.ts";

/** Checks nothing: the cut call is told as unknown. */
export const uncheckedCutCall = (_call: CutCall) => Effect.succeed(CutCallCheck.NotChecked());

/** What a cut call's background task tells; `missing` is what a call with no task tells. */
const byTask = (task: Option.Option<CallTask>, missing: CutCallCheck) =>
  Option.match(task, {
    onNone: () => missing,
    onSome: (found) =>
      Match.value(found).pipe(
        // Another run may still be running it.
        Match.when({ status: "running" }, () => CutCallCheck.NotChecked()),
        Match.when({ status: "interrupted" }, () => CutCallCheck.StoppedByRestart()),
        Match.orElse((ended) =>
          CutCallCheck.Finished({ result: JSON.stringify(firstResultPage(ended)) }),
        ),
      ),
  });

/**
 * What the server can check of a thread's cut calls. It only reads; it never runs a call again.
 *
 * `background` is given where the thread's runs start every command and delegation as a background
 * task (they had a background binding), so a call with no task row never started. A run_skill call
 * with no row may have been a ts skill, which runs inline, so it stays unchecked.
 */
export const cutCallChecker =
  (options: { readonly background: Option.Option<BackgroundTasks["Service"]> }) =>
  (call: CutCall) =>
    Option.match(options.background, {
      onNone: () => Effect.succeed(CutCallCheck.NotChecked()),
      onSome: (background) => {
        const task = (missing: CutCallCheck) =>
          Effect.map(background.callTask(call), (found) => byTask(found, missing));
        return Match.value(call.name).pipe(
          Match.when(runCommandSpec.name, () => task(CutCallCheck.NotStarted())),
          Match.when(delegateToolName, () => task(CutCallCheck.NotStarted())),
          Match.when("run_skill", () => task(CutCallCheck.NotChecked())),
          Match.orElse(() => Effect.succeed(CutCallCheck.NotChecked())),
        );
      },
    });
