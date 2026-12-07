---
name: "code-skill-writing"
description: "How to write a project code skill (ts or sh). Read before the first save_code_skill call in a conversation, and before adding one next to similar listed skills."
---

# Writing code skills

<!-- Adapted from Anthropic's skill-creator (https://github.com/anthropics/skills, skills/skill-creator),
licensed under the Apache License 2.0 (see LICENSE.txt). Changed: reduced to the principles that apply
to small, single-purpose code skills saved with save_code_skill; the interview, eval and packaging
workflow was removed. -->

A code skill is a small, reusable program for one job in this project. Later runs (and other
agents) find it only through its name and description, and run it with `run_skill` without
another approval as long as the program is unchanged. Write it so that a future reader picks it
for the right task and gets just the result that task needs.

A skill is one of two kinds:

- **ts**: TypeScript that calls this app's tools as functions, such as
  `await external_read_file({ path })`. Use it for work that would otherwise take many tool calls:
  checking a set of files, changing several files the same way, combining sh skills and searches.
  It runs in a code sandbox that reaches nothing but those tools.
- **sh**: a `/bin/sh` script for a host command you will run again with other arguments: builds,
  tests, linters, package managers and project commands. It is approved once, and later runs
  do not ask.

## Before saving

- Look at the listed skills first. If one already does the job, run it; if one nearly does,
  replace it under the same name rather than adding a near-duplicate.
- Save a skill for work you expect to repeat. Work of many calls that you do once goes in
  `run_code` instead, and a host command you run once goes in `run_command`: a script that only
  looks (git status, diff, log, show) runs without asking. A read-only git command is not a
  skill, and saving a script that only looks is refused.
- A command on the project's command list ([Project commands]) is not a skill either: run the
  line with `run_command`, with the arguments this run needs. A sh skill whose every step is a
  listed command is refused, except in a project where each `run_command` call waits for the
  user. When you find how the project runs its tests, build or checks and it is not listed, put
  it on the list with `save_project_commands` instead of saving a skill for it.
- Try a ts program with `run_code` before saving it. Put a `const input = { … };` line on top to
  stand in for run_skill's input, and drop that line when you save the program.
- Do not save a sh script that only wraps what built-in tools already do: listing, reading,
  searching, writing or deleting files. Those tools are cheaper and need no approval. To combine
  them, write a ts skill.

## Name and description

- The name says the job in a few lowercase words: `test-failures`, `package-build`,
  `rename-export`.
- The description is what decides whether the skill is ever used. Say what it does and when to
  use it, including the situations where it should be picked even if the request does not name
  it. Models tend to under-use skills, so be concrete about the triggers rather than modest.
  For example, instead of "Runs tests", write "Runs the package's tests and prints only failing
  tests with their assertion output. Use after changing code in this package, before claiming a
  change works, or when the user asks whether tests pass."
- The skill list ends a ts skill's description with its input. Do not write that part yourself.

## A ts program

- The code is the body of an async function. `input` holds what run_skill was given, already
  checked against the schema. `return` a JSON value; run_skill gives it back.
- Declare the input as a JSON Schema of type `object` with the fields that vary, and list the
  ones that must be given in `required`. Without a schema, the skill takes no input.
- Call a tool as `await external_<tool name>(input)`. A failed call throws an Error with the
  tool's message: catch it where the program can carry on, and let it end the run where it cannot.
- Run independent calls at once with `Promise.all`. Return only what the task needs, not every
  tool result.
- The program reaches nothing but the tools: no files, network, processes, imports or timers.
  Tools that ask before each call are not available, and from a program run_skill runs only sh
  skills.
- `console.log` lines come back with the result. Use them for progress, not for the answer.

## A sh script

- One job per script. Take what varies as arguments (`$1`, `$2`, …) and use safe defaults when
  they are missing.
- Print only what the task needs. Filter or cap noisy output inside the script (for example
  `2>&1 | tail -80`, or a reporter that shows failures only), so the result stays readable and
  cheap to send back. Keep the exit status meaningful: a failing check must exit non-zero.

## What later runs may do

- Input and arguments reach every later run without review. Do not pass a sh argument to `rm`,
  `eval`, `exec` or a network upload, and do not let a ts input choose files to delete or
  overwrite beyond the skill's job. If a job truly needs that, say why in the reason so the user
  can judge.
- No surprises: the program should do exactly what its description says, nothing hidden.

## What a sh script can reach

- Nothing confines a script: it runs with the user's own rights, so it can read and change files
  anywhere the user can and reach any host. Git over ssh works.
- Keep what it changes inside the project. A job that needs to change something outside it is
  one to say so in the reason, so the user can judge.
- Name the program the script runs. A script that runs its arguments as a command (`"$@"`,
  `sh -c "$1"`, `node -e "$1"`) is refused, because one approval would cover any command. Pass
  arguments after a literal `--` (`git add -- "$@"`), or to a script file
  (`node scripts/report.ts "$@"`).
- Send nothing the job does not need to a host: no project or private data to paste sites,
  webhooks or file sharing.

## Usage text

- Say what each input field or argument means and what the result shows, in the imperative and
  briefly. Explain why a step matters instead of writing rules in capitals; the next model reads
  it to decide how to call the skill.
