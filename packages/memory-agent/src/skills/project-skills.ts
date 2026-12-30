import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  Array as EffectArray,
  Context,
  Data,
  Effect,
  HashSet,
  Iterable,
  Layer,
  MutableHashMap,
  Option,
  Order,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { SqlClient, SqlSchema } from "effect/sql";
import type { WithToolScope } from "../files/paths.ts";
import type { Project } from "../projects/projects.ts";
import { path } from "../runtime/synchronous-path.ts";
import { AgentSkills, StoredSkill } from "./agent-skills.ts";
import { committedSkillFolders } from "./committed.ts";
import {
  Skills,
  maxDescriptionCharacters,
  parseFrontMatter,
  projectSkillsDirectory,
  type Skill,
  type SkillCatalog,
  type SkillDocument,
} from "./skills.ts";

/** The file every skill folder has; the others are what `files` lists. */
const skillDocument = "SKILL.md";

/** A skill a run can use: one the engine keeps, or one in a skill folder. */
type FoundSkill = Data.TaggedEnum<{
  stored: { readonly skill: Skill; readonly stored: StoredSkill };
  folder: { readonly skill: Skill };
}>;
const FoundSkill = Data.taggedEnum<FoundSkill>();

/** Names of skills a conversation's editor turned off, as `sessions.disabled_skills` keeps them. */
const SkillNames = Schema.fromJsonString(Schema.Array(Schema.String));

/** A turned-off name matches a skill whatever its case, as in t3code's own skill settings. */
const nameKey = (name: string) => name.toLowerCase();

const make = Effect.gen(function* () {
  const skills = yield* Skills;
  const agentSkills = yield* AgentSkills;
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;

  const selectDisabled = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ disabled_skills: SkillNames }),
    execute: (sessionId) => sql`SELECT disabled_skills FROM sessions WHERE id = ${sessionId}`,
  });
  const updateDisabled = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, names: SkillNames }),
    Result: Schema.Struct({ id: Schema.String }),
    execute: ({ sessionId, names }) =>
      sql`UPDATE sessions SET disabled_skills = ${names} WHERE id = ${sessionId} RETURNING id`,
  });
  /** The names a run of `sessionId` leaves out, by `nameKey`; none without a conversation. */
  const disabledFor = (sessionId: string | undefined) =>
    sessionId === undefined
      ? Effect.succeed(HashSet.empty<string>())
      : Effect.map(selectDisabled(sessionId), (row) =>
          HashSet.fromIterable(
            Option.match(row, {
              onNone: (): ReadonlyArray<string> => [],
              onSome: ({ disabled_skills }) => disabled_skills.map(nameKey),
            }),
          ),
        );

  /** A kept skill as a listed one; a promoted skill's copy sits in the user's skill folder. */
  const listed = (project: WithToolScope<Project>, stored: StoredSkill) =>
    Effect.gen(function* () {
      const text = stored.files[skillDocument] ?? "";
      const { fields } = parseFrontMatter(text);
      const contentHash = Hex.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
      );
      return {
        scope: stored._tag,
        name: stored.name,
        description: (Option.getOrUndefined(MutableHashMap.get(fields, "description")) ?? "").slice(
          0,
          maxDescriptionCharacters,
        ),
        directory: StoredSkill.$match(stored, {
          promoted: ({ name }) =>
            path.join(projectSkillsDirectory(project.toolScope?.userRoot ?? project.root), name),
          candidate: () => "",
        }),
        contentHash,
      } satisfies Skill;
    });

  /**
   * Every skill a run of `sessionId` sees in `project`, with the folder skills git has committed
   * in the run's folder (all of them outside git) and the skills the engine keeps. A kept skill
   * replaces a folder skill of the same name. The skills the conversation's editor turned off are
   * left out.
   */
  const load = Effect.fn("ProjectSkills.load")(function* (
    project: WithToolScope<Project>,
    sessionId: string | undefined,
  ) {
    const committed = yield* committedSkillFolders(project.root);
    const [catalog, stored, disabled] = yield* Effect.all(
      [
        skills.catalog(project, committed),
        agentSkills.visible(project.id, sessionId),
        disabledFor(sessionId),
      ],
      { concurrency: "unbounded" },
    );
    const kept = yield* Effect.forEach(
      stored,
      (skill) =>
        Effect.map(listed(project, skill), (listedSkill) =>
          FoundSkill.stored({ skill: listedSkill, stored: skill }),
        ),
      { concurrency: 1 },
    );
    const keptNames = HashSet.fromIterable(Iterable.map(stored, (skill) => skill.name));
    return {
      committed,
      catalog,
      found: [
        ...catalog.skills
          .filter((skill) => !HashSet.has(keptNames, skill.name))
          .map((skill) => FoundSkill.folder({ skill })),
        ...kept,
      ].filter((entry) => !HashSet.has(disabled, nameKey(entry.skill.name))),
    };
  });

  const find = Effect.fn("ProjectSkills.find")(function* (
    project: WithToolScope<Project>,
    sessionId: string | undefined,
    name: string,
  ) {
    const { committed, found } = yield* load(project, sessionId);
    return {
      committed,
      found: EffectArray.findFirst(found, (entry) => entry.skill.name === name),
    };
  });

  return {
    /**
     * The skills of a folder no project is registered at yet: the built-in and the user's, and
     * the folder's committed skill folders. Registering it adds nothing more until a skill is
     * promoted there.
     */
    folderCatalog: Effect.fn("ProjectSkills.folderCatalog")(function* (folder: string) {
      return yield* skills.catalog({ root: folder }, yield* committedSkillFolders(folder));
    }),

    /**
     * Replaces the skills the runs of `sessionId` leave out; an empty list turns none off. Its
     * subagents and its Goal's Goal tasks look skills up under it too, so the list holds for them from
     * their next lookup. Answers the names as kept, or none when the conversation is not there.
     */
    setDisabled: (sessionId: string, names: ReadonlyArray<string>) => {
      const kept = EffectArray.sort(EffectArray.dedupe(names), Order.String);
      return updateDisabled({ sessionId, names: kept }).pipe(Effect.map(Option.map(() => kept)));
    },

    /** The catalog a run of `sessionId` reads, or the settings page without a conversation. */
    catalog: Effect.fn("ProjectSkills.catalog")(function* (
      project: WithToolScope<Project>,
      sessionId?: string,
    ) {
      const { catalog, found } = yield* load(project, sessionId);
      return {
        ...catalog,
        skills: found.map((entry) => entry.skill),
      } satisfies SkillCatalog;
    }),

    /** The skill a run of `sessionId` would use for `name`, if any. */
    find: (project: WithToolScope<Project>, sessionId: string | undefined, name: string) =>
      Effect.map(find(project, sessionId, name), ({ found }) => found),

    /** A skill's instructions and the names of its other files. */
    read: Effect.fn("ProjectSkills.read")(function* (
      project: WithToolScope<Project>,
      sessionId: string | undefined,
      name: string,
    ) {
      const { committed, found } = yield* find(project, sessionId, name);
      return yield* Option.match(found, {
        onNone: () => Effect.succeedNone,
        onSome: FoundSkill.$match({
          stored: ({ skill, stored }) =>
            Effect.succeedSome<SkillDocument>({
              ...skill,
              body: parseFrontMatter(stored.files[skillDocument] ?? "").body,
              files: EffectArray.sort(
                Object.keys(stored.files).filter((file) => file !== skillDocument),
                Order.String,
              ),
            }),
          folder: () => Effect.map(skills.read(project, name, committed), Option.fromNullishOr),
        }),
      });
    }),

    /** One other file of a skill the engine keeps, by its path inside the skill. */
    storedFile: Effect.fn("ProjectSkills.storedFile")(function* (
      project: WithToolScope<Project>,
      sessionId: string | undefined,
      name: string,
      file: string,
    ) {
      const { found } = yield* find(project, sessionId, name);
      return Option.flatMap(Option.filter(found, FoundSkill.$is("stored")), ({ stored }) =>
        Option.fromNullishOr(stored.files[file]),
      );
    }),
  };
});

/**
 * The skills a run sees: built-in and the user's, the project's committed skill folders, and the
 * skills the engine keeps for the project and the run's conversation.
 */
export class ProjectSkills extends Context.Service<ProjectSkills, Effect.Success<typeof make>>()(
  "memory-agent/skills/project-skills/ProjectSkills",
) {
  /** Also gives the `AgentSkills` it reads, which `CodeSkills` saves to. */
  static readonly layer = Layer.effect(ProjectSkills, make).pipe(
    Layer.provideMerge(AgentSkills.layer),
    Layer.provide(NodeCrypto.layer),
  );
}
