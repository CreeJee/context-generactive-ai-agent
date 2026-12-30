import { Predicate } from "effect";
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

const replacements = [
  [/\boutcomes?\b/u, "ExpectedResult for a Goal requirement, Result for what happened"],
  [
    /\b(?:plan|goal(?: task)?|execution|run) steps?\b/u,
    "GoalTask for planned work, GoalPhase for progress",
  ],
  [/\bgoal task runs?\b/u, "GoalTaskAttempt"],
  [/\bgoal runs?\b/u, "Goal for the work or GoalOrchestration for coordination"],
  [/\b(?:run|board) loops?\b/u, "GoalOrchestration for coordination, DurableWorkflow for recovery"],
  [/\b(?:goal cards?|card agents?|card ladder)\b/u, "GoalTask, GoalTaskAgent or GoalTaskProgress"],
  [/\bdone when\b/u, "AcceptanceCriteria"],
  [/\b(?:board|goal) checkpoints?\b/u, "SpecApproval or GoalMergeReview"],
  [/\bproject scheduler\b/u, "GoalScheduler"],
  [/\bgoal order\b/u, "GoalExecutionOrder"],
  [/\bgoal task target branch\b/u, "GoalBranch"],
  [/\bpre release briefing\b/u, "GoalMergeBriefing"],
  [/\bpre release review\b/u, "GoalMergeReview"],
  [/\bhuman decision\b/u, "DeveloperDecision"],
  [/\bstakeholder questions?\b/u, "DomainQuestion"],
  [/\b(?:glossary terms?|vocabulary terms?)\b/u, "VocabularyEntry"],
  [/\bunjudged verification\b/u, "Unverified"],
] as const;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Keep retired Context Agent terms out of new declarations and tool names.",
    },
    messages: { retired: 'Replace "{{name}}" with {{replacement}}.' },
  },
  create(context) {
    // ACP and AG-UI define the field name on the wire.
    const protocol = /\/(?:acp\/(?:bridge|tool-approvals)|runs\/(?:run|chunks))\.ts$/u.test(
      context.filename,
    );
    const check = (node: ESTree.Node, name: string) => {
      if (protocol && name === "outcome") return;
      const words = name
        .match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/gu)
        ?.join(" ")
        .toLowerCase();
      if (words === undefined) return;
      const match = replacements.find(([pattern]) => pattern.test(words));
      if (match !== undefined)
        context.report({ node, messageId: "retired", data: { name, replacement: match[1] } });
    };
    return {
      Identifier(node) {
        const parent = node.parent;
        if (parent === null || parent === undefined) return;
        if (
          ("id" in parent && parent.id === node) ||
          ("key" in parent && parent.key === node && !("computed" in parent && parent.computed)) ||
          ((parent.type === "FunctionDeclaration" ||
            parent.type === "FunctionExpression" ||
            parent.type === "ArrowFunctionExpression") &&
            parent.params.some((param) => param === node))
        )
          check(node, node.name);
      },
      Literal(node) {
        if (!Predicate.isString(node.value)) return;
        const parent = node.parent;
        if (
          (parent?.type === "Property" &&
            !parent.computed &&
            (parent.key === node ||
              (parent.key.type === "Identifier" && parent.key.name === "name"))) ||
          (parent?.type === "CallExpression" &&
            parent.arguments[0] === node &&
            parent.callee.type === "Identifier" &&
            parent.callee.name === "tool")
        )
          check(node, node.value);
      },
    };
  },
});
