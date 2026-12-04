import * as React from "react";
import { cn } from "cn";

import { Textarea as TextareaPrimitive } from "@ui-sdk/react/textarea";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

function Textarea({ className, ...props }: React.ComponentProps<"textarea"> & Slot) {
  const { "data-slot": dataSlot, ...rest } = props;
  // SAFETY: rest is the caller's textarea-element props with data-slot taken out, and every
  // remaining key exists on the primitive's element props.
  return (
    <TextareaPrimitive
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full resize-none rounded-md border border-input bg-input/20 px-2 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 md:text-xs/relaxed dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className,
      )}
      {...(rest as React.ComponentProps<typeof TextareaPrimitive>)}
      render={
        dataSlot === undefined
          ? undefined
          : (partProps) => <textarea {...partProps} data-slot={dataSlot} />
      }
    />
  );
}

export { Textarea };
