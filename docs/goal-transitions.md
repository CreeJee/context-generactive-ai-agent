# Goal 상태 전이

`packages/memory-agent/src/workflow/goal-transitions.test.ts`가 만든다. 새 세션에서 모든 사건을 보내 도달한 상태와, 상태마다 각 사건의 결과다. 결과의 상태 이름은 사건 뒤의 상태이고, 그대로는 바뀐 것이 없다는 뜻이다. 전이를 바꾸면 이 파일이 바뀌므로 diff를 리뷰한다.

## 도달한 상태 수

- `NoGoal`: 14
- `Planning`: 44
- `Running`: 6
- `GoalChanged`: 12
- `Paused`: 40
- `Blocked`: 12
- `Stopped`: 46
- `Closed`: 36
- `Completed`: 42

## `NoGoal`

- `Navigated`: NoGoal, 그대로
- `ExecutionApproved`: 거절: `plan_not_ready`
- `GoalPaused`: 거절: `goal_missing`
- `GoalResumed`: 거절: `goal_missing`
- `GoalStopped`: 거절: `goal_missing`
- `GoalEdited`: Closed, Planning
- `PlanEdited`: NoGoal, 그대로
- `PlanClosed`: NoGoal, 거절: `plan_closed`, 거절: `plan_missing`
- `NewGoalRequested`: 거절: `goal_missing`, 거절: `phase_not_authorized`
- `NewGoalStarted`: 거절: `goal_missing`, 거절: `phase_not_authorized`
- `BoardEdited`: NoGoal, 거절: `plan_missing`, 그대로
- `ExpectedResultsMet`: 거절: `goal_missing`
- `GoalTasksReclassified`: 거절: `goal_missing`

## `Planning`

- `Navigated`: Planning, 그대로
- `ExecutionApproved`: Running, 거절: `plan_not_ready`, 거절: `plan_outdated`
- `GoalPaused`: Paused
- `GoalResumed`: 거절: `goal_not_paused`
- `GoalStopped`: Stopped
- `GoalEdited`: Planning, 그대로
- `PlanEdited`: Planning, 그대로
- `PlanClosed`: Closed, 거절: `plan_closed`, 거절: `plan_missing`
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`, 그대로
- `BoardEdited`: Closed, Planning, 거절: `plan_missing`, 그대로
- `ExpectedResultsMet`: 거절: `plan_not_executing`
- `GoalTasksReclassified`: 거절: `plan_not_executing`

## `Running`

- `Navigated`: Running, 그대로
- `ExecutionApproved`: Running, 그대로
- `GoalPaused`: Paused
- `GoalResumed`: 거절: `goal_not_paused`
- `GoalStopped`: Stopped
- `GoalEdited`: GoalChanged
- `PlanEdited`: Planning
- `PlanClosed`: Closed
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Closed, Running, 그대로
- `ExpectedResultsMet`: Completed, 거절: `goal_tasks_incomplete`
- `GoalTasksReclassified`: 거절: `plan_current`

## `GoalChanged`

- `Navigated`: GoalChanged, 그대로
- `ExecutionApproved`: 거절: `plan_outdated`
- `GoalPaused`: Paused
- `GoalResumed`: 거절: `goal_not_paused`
- `GoalStopped`: Stopped
- `GoalEdited`: GoalChanged, 그대로
- `PlanEdited`: Planning
- `PlanClosed`: Closed
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Closed, GoalChanged, 그대로
- `ExpectedResultsMet`: Completed, 거절: `goal_tasks_incomplete`
- `GoalTasksReclassified`: Running, 거절: `goal_not_active`

## `Paused`

- `Navigated`: Paused, 그대로
- `ExecutionApproved`: Paused, 거절: `plan_not_ready`, 거절: `plan_outdated`, 그대로
- `GoalPaused`: 거절: `goal_not_active`
- `GoalResumed`: Blocked, GoalChanged, Planning, Running
- `GoalStopped`: Stopped
- `GoalEdited`: Blocked, GoalChanged, Planning
- `PlanEdited`: Paused, 그대로
- `PlanClosed`: Closed, 거절: `plan_closed`, 거절: `plan_missing`
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Closed, Paused, 거절: `plan_missing`, 그대로
- `ExpectedResultsMet`: 거절: `goal_not_active`
- `GoalTasksReclassified`: 거절: `goal_not_active`

## `Blocked`

- `Navigated`: Blocked, 그대로
- `ExecutionApproved`: 거절: `plan_outdated`
- `GoalPaused`: Paused
- `GoalResumed`: 거절: `goal_not_paused`
- `GoalStopped`: Stopped
- `GoalEdited`: Blocked, 그대로
- `PlanEdited`: Planning
- `PlanClosed`: Closed
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Blocked, Closed, 그대로
- `ExpectedResultsMet`: 거절: `plan_not_executing`
- `GoalTasksReclassified`: 거절: `plan_not_executing`

## `Stopped`

- `Navigated`: Stopped, 그대로
- `ExecutionApproved`: 거절: `goal_terminal`
- `GoalPaused`: 거절: `goal_terminal`
- `GoalResumed`: 거절: `goal_terminal`
- `GoalStopped`: 거절: `goal_terminal`
- `GoalEdited`: Blocked, Closed, Planning
- `PlanEdited`: Stopped, 그대로
- `PlanClosed`: Stopped, 거절: `plan_closed`, 거절: `plan_missing`
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Stopped, 거절: `plan_missing`, 그대로
- `ExpectedResultsMet`: 거절: `goal_terminal`
- `GoalTasksReclassified`: 거절: `goal_terminal`

## `Closed`

- `Navigated`: Closed, 그대로
- `ExecutionApproved`: 거절: `plan_not_ready`, 거절: `plan_outdated`
- `GoalPaused`: Closed, 그대로
- `GoalResumed`: 거절: `goal_not_paused`
- `GoalStopped`: Stopped
- `GoalEdited`: Closed, 그대로
- `PlanEdited`: Paused, Planning
- `PlanClosed`: 거절: `plan_closed`
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Closed, 그대로
- `ExpectedResultsMet`: 거절: `plan_not_executing`
- `GoalTasksReclassified`: 거절: `plan_not_executing`

## `Completed`

- `Navigated`: Completed, 그대로
- `ExecutionApproved`: 거절: `goal_terminal`
- `GoalPaused`: 거절: `goal_terminal`
- `GoalResumed`: 거절: `goal_terminal`
- `GoalStopped`: 거절: `goal_terminal`
- `GoalEdited`: Closed, Planning
- `PlanEdited`: Completed, 그대로
- `PlanClosed`: Completed, 거절: `plan_closed`
- `NewGoalRequested`: 거절: `phase_not_authorized`, 그대로
- `NewGoalStarted`: Planning, 거절: `phase_not_authorized`
- `BoardEdited`: Completed, 그대로
- `ExpectedResultsMet`: 거절: `goal_terminal`
- `GoalTasksReclassified`: 거절: `goal_terminal`
