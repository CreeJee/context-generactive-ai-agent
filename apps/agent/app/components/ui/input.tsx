import * as React from "react";
import { cn } from "cn";

import { mergeProps } from "@ui-sdk/react/primitive";
import { Input as InputPrimitive } from "@ui-sdk/react/input";

import "./dom-globals.ts";

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

// A caller may rename the part's data-slot or hand the primitive a render of its own; both nest through one render so neither is dropped.
function composeRender(
  callerRender: React.ComponentProps<typeof InputPrimitive>["render"],
  dataSlot: string | undefined,
): React.ComponentProps<typeof InputPrimitive>["render"] {
  if (callerRender === undefined && dataSlot === undefined) {
    return undefined;
  }
  if (callerRender === undefined) {
    return (partProps) => <input {...partProps} data-slot={dataSlot} />;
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

function Input({
  className,
  type,
  render: callerRender,
  ...props
}: React.ComponentProps<"input"> &
  Slot &
  Pick<React.ComponentProps<typeof InputPrimitive>, "render">) {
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
      render={composeRender(callerRender, dataSlot)}
    />
  );
}

export { Input };
