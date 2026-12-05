"use client";

import * as React from "react";
import { cn } from "cn";

import { mergeProps } from "@ui-sdk/react/primitive";
import { Label as LabelPrimitive } from "@ui-sdk/react/label";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

// A caller may rename the part's data-slot or hand the primitive a render of its own; both nest through one render so neither is dropped.
function composeRender(
  callerRender: React.ComponentProps<typeof LabelPrimitive>["render"],
  dataSlot: string | undefined,
): React.ComponentProps<typeof LabelPrimitive>["render"] {
  if (callerRender === undefined && dataSlot === undefined) {
    return undefined;
  }
  if (callerRender === undefined) {
    return (partProps) => <label {...partProps} data-slot={dataSlot} />;
  }
  // Without a custom slot the caller's render passes straight to the part, which merges part props itself.
  if (dataSlot === undefined) {
    return callerRender;
  }
  const slot = dataSlot;
  const renderProp = callerRender;
  // SAFETY: isValidElement narrowed the render prop to its function form, which takes the part's props and state.
  const renderFunction = renderProp as Extract<
    typeof renderProp,
    (props: never, state: never) => React.ReactElement
  >;
  return (partProps, state) => {
    const element = React.isValidElement(renderProp)
      ? renderProp
      : renderFunction(partProps, state);
    // SAFETY: the element carries the caller's render attributes; partProps carries the part's own. Props of the caller's render win; data-slot is applied last.
    const el = element as React.ReactElement<any>;
    return React.cloneElement(el, mergeProps(partProps, el.props, { "data-slot": slot }));
  };
}

function Label({
  className,
  render: callerRender,
  ...props
}: React.ComponentProps<"label"> &
  Slot &
  Pick<React.ComponentProps<typeof LabelPrimitive>, "render">) {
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
      render={composeRender(callerRender, dataSlot)}
    />
  );
}

export { Label };
