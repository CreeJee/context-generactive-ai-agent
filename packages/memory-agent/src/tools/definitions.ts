/**
 * Definitions of the tools that need the user's approval before they run (R04/R05). Their
 * implementations live in `approved.ts`.
 */
import { Function as EffectFunction, HashSet, Schema } from "effect";
import type { PermissionMode } from "../projects/contracts.ts";

export const RunCommandInput = Schema.Struct({
  script: Schema.NonEmptyString.annotate({
    description:
      "POSIX sh script, run once exactly as written in the working directory. Name project files by paths relative to it.",
  }),
  workdir: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'The directory to run in: relative to the project, absolute inside it, or absolute below a temporary folder such as /tmp. Defaults to the project root (".").',
    }),
  ),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Stop the script after this long. 120 by default, at most 1800.",
    }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "One sentence on why, shown to the user when asking.",
    }),
  ),
});

export const WriteOutsideFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Absolute path outside the project." }),
  content: Schema.String.annotate({ description: "The complete new file content." }),
  expectedSha256: Schema.optionalKey(
    Schema.String.annotate({
      description: "Required to replace an existing file: the sha256 from read_outside_file.",
    }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "One sentence on why, shown to the user when asking.",
    }),
  ),
});

export const DeleteOutsideFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Absolute path outside the project." }),
  expectedSha256: Schema.String.annotate({
    description: "sha256 from read_outside_file; the file is only deleted if it still matches.",
  }),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "One sentence on why, shown to the user when asking.",
    }),
  ),
});

/** The approval-required tools' names, descriptions and parameters, which their Effect AI tools share. */
export const runCommandSpec = {
  name: "run_command",
  description:
    "Run a sh script once on the host, without saving it. A script that only looks (git status, diff, log and show, a tool's version, filters such as head or wc over that output) runs at once without asking. Any other script is approved first, as the permission mode says. The script runs with the user's own rights and nothing confines it: keep what it changes inside the project. It returns the output and exit status.",
  parameters: RunCommandInput,
} as const;

export const writeOutsideFileSpec = {
  name: "write_outside_file",
  description:
    "Create a text file outside the project, or replace one when expectedSha256 is given. Each write is approved first. Credential files are refused even with approval.",
  parameters: WriteOutsideFileInput,
} as const;

export const deleteOutsideFileSpec = {
  name: "delete_outside_file",
  description:
    "Delete one text file outside the project whose content still matches expectedSha256. Each deletion is approved first.",
  parameters: DeleteOutsideFileInput,
} as const;

/**
 * Names of the tools that never run without an approval, in either permission mode. Two call plans
 * make exceptions: a run_command call that only looks (`approved.ts`), and a run_code program that
 * names none of these tools (`code.ts`).
 */
export const approvalRequiredToolNames = HashSet.fromIterable([
  runCommandSpec.name,
  writeOutsideFileSpec.name,
  deleteOutsideFileSpec.name,
  "run_code",
]);

/** The tools that change a file inside the project. Only `supervised` asks about them. */
export const fileChangeToolNames = HashSet.fromIterable(["write_file", "edit_file", "delete_file"]);

/** The built-in tools a run's approvals and reviews look at under a permission mode. */
export const approvalRequiredToolNamesFor = (mode: PermissionMode) => {
  if (mode === "supervised") {
    return HashSet.union(approvalRequiredToolNames, fileChangeToolNames);
  }
  return approvalRequiredToolNames;
};

/** The tools whose calls ask in `run_code` under a permission mode (`full` asks nothing). */
export const programAskingTools: {
  (mode: PermissionMode): (approvalTools: HashSet.HashSet<string>) => HashSet.HashSet<string>;
  (approvalTools: HashSet.HashSet<string>, mode: PermissionMode): HashSet.HashSet<string>;
} = EffectFunction.dual(
  2,
  (approvalTools: HashSet.HashSet<string>, mode: PermissionMode): HashSet.HashSet<string> => {
    if (mode === "full") return HashSet.empty<string>();
    return approvalTools;
  },
);

export const PermissionReviewPayload = Schema.Struct({
  toolCallId: Schema.String,
  toolName: Schema.String,
  /** The call's arguments as JSON, exactly as the model sent them. */
  arguments: Schema.String,
  /** Why the review wants the user to decide. */
  reason: Schema.String,
  /**
   * `review`: the permission review was unsure. `every_call`: the tool asks on every call (MCP
   * tools in `ask` mode). Absent on requests stored before this existed, which were all reviews.
   */
  askedBy: Schema.optionalKey(Schema.Literals(["review", "every_call"])),
});
