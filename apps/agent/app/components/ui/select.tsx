import * as React from "react";
import {
  Select as SelectPrimitive,
  SelectContent as SelectContentPrimitive,
  SelectGroup as SelectGroupPrimitive,
  SelectGroupLabel as SelectGroupLabelPrimitive,
  SelectItem as SelectItemPrimitive,
  SelectItemIndicator,
  SelectItemText,
  SelectSeparator as SelectSeparatorPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
} from "@ui-sdk/react/select";
import { cn } from "cn";
import { ChevronDownIcon, CheckIcon } from "lucide-react";

type WithNodeChildren<Props> = Omit<Props, "children"> & { children?: React.ReactNode };

/** A React ref object owns a mutable `current` property; a ref callback does not. */
function isRefObject<T>(ref: NonNullable<React.Ref<T>>): ref is React.RefObject<T | null> {
  return Object.hasOwn(ref, "current");
}

/** Merges several refs of the same element type into one ref callback. */
function mergeRefs<T>(
  ...refs: ReadonlyArray<React.Ref<T> | null | undefined>
): React.RefCallback<T> {
  return (node) => {
    for (const ref of refs) {
      if (ref == null) continue;
      if (isRefObject(ref)) {
        ref.current = node;
      } else {
        ref(node);
      }
    }
  };
}

/**
 * @ui-sdk/react's Select parts always compute their own `data-slot` from the primitive's name (e.g.
 * `select-trigger`), and that computed value wins over whatever a caller passes as a `data-slot` prop
 * (use-primitive.js spreads the part's own attrs after the caller's props, and `data-slot` is one of
 * them). This ref sets the wrapper's intended slot name on the DOM node once it mounts; the computed
 * value never changes afterwards, so React's reconciliation leaves the attribute alone on later
 * renders. (Found and fixed 2026-12-08, card s13: see docs/decisions.md.)
 */
function forceSlot<T extends Element>(slot: string): React.RefCallback<T> {
  return (element) => {
    element?.setAttribute("data-slot", slot);
  };
}

const Select = SelectPrimitive;

function SelectGroup({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof SelectGroupPrimitive>) {
  return (
    <SelectGroupPrimitive
      ref={mergeRefs(ref, forceSlot("select-group"))}
      className={cn("scroll-my-1 p-1", className)}
      {...props}
    />
  );
}

function SelectValue({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof SelectValuePrimitive>) {
  return (
    <SelectValuePrimitive
      ref={mergeRefs(ref, forceSlot("select-value"))}
      className={cn("flex flex-1 text-left", className)}
      {...props}
    />
  );
}

function SelectTrigger({
  className,
  size = "default",
  variant = "default",
  children,
  ref,
  ...props
}: WithNodeChildren<React.ComponentProps<typeof SelectTriggerPrimitive>> & {
  size?: "sm" | "default";
  variant?: "default" | "ghost";
}) {
  return (
    <SelectTriggerPrimitive
      ref={mergeRefs(ref, forceSlot("select-trigger"))}
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-1.5 rounded-md border border-input bg-input/20 px-2 py-1.5 text-xs/relaxed whitespace-nowrap transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 data-placeholder:text-muted-foreground data-[size=default]:h-7 data-[size=sm]:h-6 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        variant === "ghost" && "gap-0 border-0 bg-transparent px-1 hover:bg-muted",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronDownIcon
        aria-hidden="true"
        className="pointer-events-none size-3.5 text-muted-foreground"
      />
    </SelectTriggerPrimitive>
  );
}

function SelectContent({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  alignItemWithTrigger = true,
  ref,
  ...props
}: WithNodeChildren<React.ComponentProps<typeof SelectContentPrimitive>>) {
  return (
    <SelectContentPrimitive
      ref={mergeRefs(ref, forceSlot("select-content"))}
      data-align-trigger={alignItemWithTrigger}
      className={cn(
        "relative isolate z-50 max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-[align-trigger=true]:animate-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      side={side}
      sideOffset={sideOffset}
      align={align}
      alignOffset={alignOffset}
      alignItemWithTrigger={alignItemWithTrigger}
      {...props}
    >
      {children}
    </SelectContentPrimitive>
  );
}

function SelectLabel({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof SelectGroupLabelPrimitive>) {
  return (
    <SelectGroupLabelPrimitive
      ref={mergeRefs(ref, forceSlot("select-label"))}
      className={cn("px-2 py-1.5 text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

function SelectItem({
  className,
  children,
  ref,
  ...props
}: WithNodeChildren<React.ComponentProps<typeof SelectItemPrimitive>>) {
  return (
    <SelectItemPrimitive
      ref={mergeRefs(ref, forceSlot("select-item"))}
      className={cn(
        "relative flex min-h-7 w-full cursor-default items-center gap-2 rounded-md px-2 py-1 text-xs/relaxed outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    >
      <SelectItemText className="flex flex-1 shrink-0 gap-2 whitespace-nowrap">
        {children}
      </SelectItemText>
      <SelectItemIndicator className="pointer-events-none absolute right-2 flex items-center justify-center">
        <CheckIcon className="pointer-events-none" />
      </SelectItemIndicator>
    </SelectItemPrimitive>
  );
}

function SelectSeparator({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof SelectSeparatorPrimitive>) {
  return (
    <SelectSeparatorPrimitive
      ref={mergeRefs(ref, forceSlot("select-separator"))}
      className={cn("pointer-events-none -mx-1 my-1 h-px bg-border/50", className)}
      {...props}
    />
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
};
