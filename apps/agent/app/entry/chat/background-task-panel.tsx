import { useAtomValue } from "@effect/atom-react";
import { Trans } from "@lingui/react/macro";
import { Clock, Option, Stream } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { TerminalIcon } from "lucide-react";
import type { RunningBackgroundTask } from "memory-agent";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "~/components/ui/item";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/components/ui/popover";
import { Spinner } from "~/components/ui/spinner";
import { backgroundKindLabel } from "../session/background-tasks";
import { duration } from "./message";

/** The current time each second, read only while something shows it. */
const everySecond = Atom.make(
  Stream.tick("1 second").pipe(Stream.mapEffect(() => Clock.currentTimeMillis)),
);

/**
 * The status-line count of this conversation's background skill runs and external-agent
 * turns that are still going; its popover lists them.
 */
export function BackgroundTaskIndicator({ tasks }: { tasks: readonly RunningBackgroundTask[] }) {
  const count = tasks.length;
  if (count === 0) return null;

  return (
    <Popover>
      <PopoverTrigger render={<Button variant="ghost-muted" size="xs" />}>
        <Spinner />{" "}
        <Trans comment="Status-line button: number of background tasks still running">
          백그라운드 {count}개
        </Trans>
      </PopoverTrigger>
      <PopoverContent side="top" align="start">
        <PopoverHeader>
          <PopoverTitle>
            <Trans>실행 중인 백그라운드 작업</Trans>
          </PopoverTitle>
        </PopoverHeader>
        <RunningTasks tasks={tasks} />
      </PopoverContent>
    </Popover>
  );
}

/** The open popover's list; how long each task has run follows the clock while it is shown. */
function RunningTasks({ tasks }: { tasks: readonly RunningBackgroundTask[] }) {
  const now = AsyncResult.value(useAtomValue(everySecond));
  return (
    <ItemGroup>
      {tasks.map((task) => (
        <Item key={task.id} variant="outline" size="sm">
          <ItemMedia variant="icon">
            <TerminalIcon />
          </ItemMedia>
          <ItemContent className="min-w-0">
            <ItemTitle className="w-full">
              <span className="min-w-0 truncate">{task.title}</span>
            </ItemTitle>
            <ItemDescription>
              <Badge variant="outline">{backgroundKindLabel(task.kind)}</Badge>{" "}
              {Option.match(now, {
                onNone: () => null,
                onSome: (at) => duration(at - task.startedAt),
              })}
            </ItemDescription>
          </ItemContent>
        </Item>
      ))}
    </ItemGroup>
  );
}
