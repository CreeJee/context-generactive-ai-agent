import * as React from "react";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubTrigger,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { cn } from "cn";
import { ChevronRightIcon, CheckIcon } from "lucide-react";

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
 * @ui-sdk/react's Menu parts always compute their own `data-slot` from the primitive's name (e.g.
 * `menu-trigger`), and that computed value wins over whatever a caller passes as a `data-slot` prop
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

function DropdownMenu({ ...props }: React.ComponentProps<typeof Menu>) {
  return <Menu data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuTrigger({
  ref,
  ...props
}: WithNodeChildren<React.ComponentProps<typeof MenuTrigger>>) {
  return <MenuTrigger ref={mergeRefs(ref, forceSlot("dropdown-menu-trigger"))} {...props} />;
}

function DropdownMenuContent({
  className,
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  ref,
  ...props
}: React.ComponentProps<typeof MenuContent>) {
  return (
    <MenuContent
      ref={mergeRefs(ref, forceSlot("dropdown-menu-content"))}
      className={cn(
        "isolate z-50 max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function DropdownMenuGroup({ ref, ...props }: React.ComponentProps<typeof MenuGroup>) {
  return <MenuGroup ref={mergeRefs(ref, forceSlot("dropdown-menu-group"))} {...props} />;
}

function DropdownMenuLabel({
  className,
  inset,
  ref,
  ...props
}: React.ComponentProps<typeof MenuGroupLabel> & {
  inset?: boolean;
}) {
  return (
    <MenuGroupLabel
      ref={mergeRefs(ref, forceSlot("dropdown-menu-label"))}
      data-inset={inset}
      className={cn("px-2 py-1.5 text-xs text-muted-foreground data-inset:pl-7.5", className)}
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ref,
  ...props
}: React.ComponentProps<typeof MenuItem> & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  return (
    <MenuItem
      ref={mergeRefs(ref, forceSlot("dropdown-menu-item"))}
      data-inset={inset}
      data-variant={variant}
      destructive={variant === "destructive"}
      className={cn(
        "group/dropdown-menu-item relative flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 text-xs/relaxed outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7.5 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 data-[variant=destructive]:*:[svg]:text-destructive",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSub({ ...props }: React.ComponentProps<typeof MenuSub>) {
  return <MenuSub data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ref,
  ...props
}: WithNodeChildren<React.ComponentProps<typeof MenuSubTrigger>> & {
  inset?: boolean;
}) {
  return (
    <MenuSubTrigger
      ref={mergeRefs(ref, forceSlot("dropdown-menu-sub-trigger"))}
      data-inset={inset}
      className={cn(
        "flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7.5 data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuSubTrigger>
  );
}

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn(
        "w-auto min-w-32 rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  value,
  inset,
  ref,
  ...props
}: Omit<WithNodeChildren<React.ComponentProps<typeof MenuCheckboxItem>>, "value"> & {
  inset?: boolean;
  value?: string;
}) {
  const fallbackValue = React.useId();
  return (
    <MenuCheckboxItem
      ref={mergeRefs(ref, forceSlot("dropdown-menu-checkbox-item"))}
      data-inset={inset}
      className={cn(
        "relative flex min-h-7 cursor-default items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7.5 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      checked={checked}
      value={value ?? fallbackValue}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuItemIndicator>
          <CheckIcon />
        </MenuItemIndicator>
      </span>
      {children}
    </MenuCheckboxItem>
  );
}

function DropdownMenuRadioGroup({ ref, ...props }: React.ComponentProps<typeof MenuRadioGroup>) {
  return <MenuRadioGroup ref={mergeRefs(ref, forceSlot("dropdown-menu-radio-group"))} {...props} />;
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ref,
  ...props
}: WithNodeChildren<React.ComponentProps<typeof MenuRadioItem>> & {
  inset?: boolean;
}) {
  return (
    <MenuRadioItem
      ref={mergeRefs(ref, forceSlot("dropdown-menu-radio-item"))}
      data-inset={inset}
      className={cn(
        "relative flex min-h-7 cursor-default items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7.5 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuItemIndicator>
          <CheckIcon />
        </MenuItemIndicator>
      </span>
      {children}
    </MenuRadioItem>
  );
}

function DropdownMenuSeparator({
  className,
  ref,
  ...props
}: React.ComponentProps<typeof MenuSeparator>) {
  return (
    <MenuSeparator
      ref={mergeRefs(ref, forceSlot("dropdown-menu-separator"))}
      className={cn("-mx-1 my-1 h-px bg-border/50", className)}
      {...props}
    />
  );
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-3xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground",
        className,
      )}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
