import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "cn";

import { type ButtonActionDetails } from "@ui-sdk/core/button";
import { mergeProps } from "@ui-sdk/react/primitive";
import { Button as ButtonPrimitive } from "@ui-sdk/react/button";

import "./dom-globals.ts";

/**
 * ui-sdk's Button reports how it was pressed as a second onClick argument. Consumers of this
 * wrapper call `onClick?.(event)` with one argument, so `details` stays optional here; the
 * primitive accepts the narrower handler unchanged.
 */
type ButtonProps = Omit<React.ComponentProps<typeof ButtonPrimitive>, "onClick"> & {
  onClick?: (event: React.MouseEvent<HTMLElement>, details?: ButtonActionDetails) => void;
};

/** A caller may rename the part's data-slot; a ui-sdk part keeps its own, so a custom one is re-applied on the rendered element. */
type Slot = { "data-slot"?: string };

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-xs/relaxed font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border hover:bg-input/50 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-input/30",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary-hover aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        "ghost-muted":
          "text-muted-foreground hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        warning:
          "text-warning hover:bg-warning/10 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-warning/20",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-7 gap-1 px-2 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        xs: "h-5 gap-1 rounded-sm px-2 text-3xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-2.5",
        sm: "h-6 gap-1 px-2 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        lg: "h-8 gap-1 px-2.5 text-xs/relaxed has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-xs": "size-5 rounded-sm [&_svg:not([class*='size-'])]:size-2.5",
        "icon-sm": "size-6 [&_svg:not([class*='size-'])]:size-3",
        "icon-lg": "size-8 [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

// A caller may rename the part's data-slot or hand the primitive a render of its own; both nest through one render so neither is dropped.
function composeRender(
  callerRender: React.ComponentProps<typeof ButtonPrimitive>["render"],
  dataSlot: string | undefined,
): React.ComponentProps<typeof ButtonPrimitive>["render"] {
  if (callerRender === undefined && dataSlot === undefined) {
    return undefined;
  }
  if (callerRender === undefined) {
    return (partProps) => <button {...partProps} data-slot={dataSlot} />;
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

function Button({
  className,
  variant = "default",
  size = "default",
  render: callerRender,
  ...props
}: ButtonProps & Slot & VariantProps<typeof buttonVariants>) {
  const { "data-slot": dataSlot, ...rest } = props;
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      // SAFETY: rest is the caller's button-element props with data-slot taken out, and every
      // remaining key exists on the primitive's element props.
      {...(rest as React.ComponentProps<typeof ButtonPrimitive>)}
      render={composeRender(callerRender, dataSlot)}
    />
  );
}

export { Button, buttonVariants };
