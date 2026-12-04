"use client";

import * as React from "react";
import { cn } from "cn";

import { Separator as SeparatorPrimitive } from "@ui-sdk/react/separator";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

function Separator({
  className,
  orientation = "horizontal",
  ...props
}: React.ComponentProps<typeof SeparatorPrimitive> & Slot) {
  const { "data-slot": dataSlot, ...rest } = props;
  // SAFETY: rest is the caller's separator-element props with data-slot taken out, and every
  // remaining key exists on the primitive's element props.
  return (
    <SeparatorPrimitive
      data-slot="separator"
      orientation={orientation}
      data-horizontal={orientation === "horizontal" ? "" : undefined}
      data-vertical={orientation === "vertical" ? "" : undefined}
      className={cn(
        "shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch",
        className,
      )}
      {...(rest as React.ComponentProps<typeof SeparatorPrimitive>)}
      render={
        dataSlot === undefined
          ? undefined
          : (partProps) => <div {...partProps} data-slot={dataSlot} />
      }
    />
  );
}

export { Separator };
