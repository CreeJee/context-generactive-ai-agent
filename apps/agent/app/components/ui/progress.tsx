import * as React from "react";
import {
  Progress as UiProgress,
  ProgressTrack as UiProgressTrack,
  ProgressIndicator as UiProgressIndicator,
  ProgressLabel as UiProgressLabel,
  ProgressValue as UiProgressValue,
} from "@ui-sdk/react/progress";
import { cn } from "cn";

import "./dom-globals.ts";

function Progress({
  className,
  children,
  value,
  ...props
}: Omit<React.ComponentProps<typeof UiProgress>, "children"> & {
  children?: React.ReactNode;
}) {
  return (
    <UiProgress
      value={value}
      data-slot="progress"
      className={cn("flex flex-wrap gap-3", className)}
      {...props}
    >
      {children}
      <ProgressTrack>
        <ProgressIndicator />
      </ProgressTrack>
    </UiProgress>
  );
}

function ProgressTrack({ className, ...props }: React.ComponentProps<typeof UiProgressTrack>) {
  return (
    <UiProgressTrack
      data-slot="progress-track"
      className={cn(
        "relative flex h-1 w-full items-center overflow-x-hidden rounded-md bg-muted",
        className,
      )}
      {...props}
    />
  );
}

function ProgressIndicator({
  className,
  ...props
}: React.ComponentProps<typeof UiProgressIndicator>) {
  return (
    <UiProgressIndicator
      data-slot="progress-indicator"
      className={cn("h-full bg-primary transition-all", className)}
      {...props}
    />
  );
}

function ProgressLabel({ className, ...props }: React.ComponentProps<typeof UiProgressLabel>) {
  return (
    <UiProgressLabel
      data-slot="progress-label"
      className={cn("text-xs/relaxed font-medium", className)}
      {...props}
    />
  );
}

function ProgressValue({ className, ...props }: React.ComponentProps<typeof UiProgressValue>) {
  return (
    <UiProgressValue
      data-slot="progress-value"
      className={cn("ml-auto text-xs/relaxed text-muted-foreground tabular-nums", className)}
      {...props}
    />
  );
}

export { Progress, ProgressTrack, ProgressIndicator, ProgressLabel, ProgressValue };
