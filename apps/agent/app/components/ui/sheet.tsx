import { Trans } from "@lingui/react/macro";
import * as React from "react";
import { createPortal } from "react-dom";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "@ui-sdk/react/drawer";
import { cn } from "cn";
import { XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";

type DrawerOptions = Omit<React.ComponentProps<typeof Drawer>, "children">;

/**
 * Root options for the Drawer, handed from Sheet to SheetContent. The edge (`side`) is a Drawer root
 * option that only SheetContent can see, so SheetContent creates the Drawer itself; Sheet is the
 * provider carrying open/defaultOpen/onOpenChange/modal/controller.
 */
const SheetRootContext = React.createContext<DrawerOptions | null>(null);

function Sheet({ children, ...options }: React.ComponentProps<typeof Drawer>) {
  return <SheetRootContext.Provider value={options}>{children}</SheetRootContext.Provider>;
}

type SheetContentProps = {
  side?: "top" | "right" | "bottom" | "left";
  showCloseButton?: boolean;
  className?: string;
  children?: React.ReactNode;
} & Omit<React.ComponentProps<typeof DrawerContent>, "side" | "children" | "className">;

/**
 * The sheet itself: the drawer's content element. The drawer owns positioning, translation and the
 * spring, so this only carries the border, surface and size. `side` chooses the edge it rests on.
 */
function SheetContent({
  side = "right",
  showCloseButton = true,
  className,
  children,
  ...props
}: SheetContentProps) {
  const root = React.useContext(SheetRootContext);
  return (
    <Drawer {...root} side={side}>
      <DrawerBackdrop className="fixed inset-0 z-50 bg-black/80" />
      <DrawerContent
        className={cn(
          "fixed z-50 flex flex-col gap-4 bg-popover text-xs/relaxed text-popover-foreground shadow-lg ring-1 ring-foreground/10 outline-none",
          side === "right" && "inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm",
          side === "left" && "inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
          side === "top" && "inset-x-0 top-0 h-auto w-full border-b",
          side === "bottom" && "inset-x-0 bottom-0 h-auto w-full border-t",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DrawerClose
            render={<Button variant="ghost" className="absolute top-2 right-2" size="icon-sm" />}
          >
            <XIcon />
            <span className="sr-only">
              <Trans comment="Screen reader label of the X button that closes a dialog or panel">
                닫기
              </Trans>
            </span>
          </DrawerClose>
        )}
      </DrawerContent>
    </Drawer>
  );
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof DrawerTrigger>) {
  return <DrawerTrigger {...props} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof DrawerClose>) {
  return <DrawerClose {...props} />;
}

function SheetPortal({ children, ...props }: React.ComponentProps<"div">) {
  // The old SheetPortal rendered its children through the base-ui Portal, which portaled into the top
  // layer's host. The drawer renders its content in the top layer itself; this keeps the same
  // body-portal behavior without a @base-ui dependency, so an unused SheetPortal keeps its meaning.
  return createPortal(
    <div data-slot="sheet-portal" {...props}>
      {children}
    </div>,
    document.body,
  );
}

function SheetOverlay({ className, ...props }: React.ComponentProps<typeof DrawerBackdrop>) {
  return (
    <DrawerBackdrop
      className={cn("fixed inset-0 isolate z-50 bg-black/80", className)}
      {...props}
    />
  );
}

function SheetHeader({ className, children, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1 border-b p-4", className)}
      {...props}
    >
      {children}
    </div>
  );
}

function SheetFooter({ className, children, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    >
      {children}
    </div>
  );
}

function SheetTitle({ className, children, ...props }: React.ComponentProps<typeof DrawerTitle>) {
  return (
    <DrawerTitle className={cn("font-heading text-sm font-medium", className)} {...props}>
      {children}
    </DrawerTitle>
  );
}

function SheetDescription({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DrawerDescription>) {
  return (
    <DrawerDescription
      className={cn("text-xs/relaxed text-muted-foreground", className)}
      {...props}
    >
      {children}
    </DrawerDescription>
  );
}

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetOverlay,
  SheetPortal,
  SheetTitle,
  SheetTrigger,
};
