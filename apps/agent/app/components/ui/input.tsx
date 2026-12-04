import * as React from "react";
import { cn } from "cn";

import { Input as InputPrimitive } from "@ui-sdk/react/input";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

function Input({ className, type, ...props }: React.ComponentProps<"input"> & Slot) {
  const { "data-slot": dataSlot, ...rest } = props;
  // SAFETY: rest is the caller's input-element props with data-slot taken out, and every
  // remaining key exists on the primitive's element props.
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        "h-7 w-full min-w-0 rounded-md border border-input bg-input/20 px-2 py-0.5 text-sm transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-xs/relaxed file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 md:text-xs/relaxed dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className,
      )}
      {...(rest as React.ComponentProps<typeof InputPrimitive>)}
      render={
        dataSlot === undefined
          ? undefined
          : (partProps) => <input {...partProps} data-slot={dataSlot} />
      }
    />
  );
}

export { Input };
