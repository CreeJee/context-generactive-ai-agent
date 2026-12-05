import * as React from "react";
import { cn } from "cn";

import { mergeProps } from "@ui-sdk/react/primitive";
import { Textarea as TextareaPrimitive } from "@ui-sdk/react/textarea";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

// A caller may rename the part's data-slot or hand the primitive a render of its own; both nest through one render so neither is dropped.
function composeRender(
  callerRender: React.ComponentProps<typeof TextareaPrimitive>["render"],
  dataSlot: string | undefined,
): React.ComponentProps<typeof TextareaPrimitive>["render"] {
  if (callerRender === undefined && dataSlot === undefined) {
    return undefined;
  }
  if (callerRender === undefined) {
    return (partProps) => <textarea {...partProps} data-slot={dataSlot} />;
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

function Textarea({
  className,
  render: callerRender,
  ...props
}: React.ComponentProps<"textarea"> &
  Slot &
  Pick<React.ComponentProps<typeof TextareaPrimitive>, "render">) {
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
      render={composeRender(callerRender, dataSlot)}
    />
  );
}

export { Textarea };
