"use client";

import * as React from "react";
import { cn } from "cn";

import { Label as LabelPrimitive } from "@ui-sdk/react/label";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

function Label({ className, ...props }: React.ComponentProps<"label"> & Slot) {
  const { "data-slot": dataSlot, ...rest } = props;
  // SAFETY: rest is the caller's label-element props with data-slot taken out, and every
  // remaining key exists on the primitive's element props.
  return (
    <LabelPrimitive
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-xs/relaxed leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className,
      )}
      {...(rest as React.ComponentProps<typeof LabelPrimitive>)}
      render={
        dataSlot === undefined
          ? undefined
          : (partProps) => <label {...partProps} data-slot={dataSlot} />
      }
    />
  );
}

export { Label };
