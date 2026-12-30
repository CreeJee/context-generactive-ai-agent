import { chatScenarios, goalRestartScenario, goalScenarios, goldenAgent } from "./scenarios.ts";

goldenAgent()("golden chat rows", (it) => {
  chatScenarios(it);
  goalScenarios(it);
});

// A restart replaces the agent, so this block has an agent of its own.
goldenAgent()("golden chat rows across a restart", (it) => {
  // The Goal's next run writes again once the user continued past the disconnected run.
  goalRestartScenario({ it, next: (chat) => chat.send("golden:goal-after-restart") });
});
