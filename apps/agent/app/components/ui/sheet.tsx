import {
  Drawer as DrawerPrimitive,
  DrawerBackdrop as OverlayPrimitive,
  DrawerContent as ContentPrimitive,
  DrawerClose as ClosePrimitive,
  DrawerDescription as DescriptionPrimitive,
  DrawerTitle as TitlePrimitive,
  DrawerTrigger as TriggerPrimitive,
  type DrawerSide,
} from "@ui-sdk/react/drawer";
import { Trans } from "@lingui/react/macro";
import * as React from "react";
import { cn } from "cn";
import { XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";

type SheetSideProp = "top" | "right" | "bottom" | "left";

const SheetSideContext = React.createContext<(side: DrawerSide) => void>(() => {});

function Sheet({
  children,
  side: rootSide,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive> & { side?: SheetSideProp }) {
  const [side, setSide] = React.useState<DrawerSide>(rootSide ?? "right");
  return (
    <div className="contents" data-slot="sheet">
      <DrawerPrimitive side={side} {...props}>
        <SheetSideContext.Provider value={setSide}>{children}</SheetSideContext.Provider>
      </DrawerPrimitive>
    </div>
  );
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof TriggerPrimitive>) {
  return <TriggerPrimitive {...props} render={<button data-slot="sheet-trigger" />} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof ClosePrimitive>) {
  return <ClosePrimitive {...props} render={<button data-slot="sheet-close" />} />;
}

/**
 * API-compat passthrough. @ui-sdk/react renders the drawer's backdrop and content in their own
 * portal, so there is no portal to wrap anymore; children render in place. Kept so consumers
 * don't change.
 */
function SheetPortal({ children }: React.ComponentProps<"div">) {
  return <>{children}</>;
}

function SheetOverlay({ className, ...props }: React.ComponentProps<typeof OverlayPrimitive>) {
  return (
    <OverlayPrimitive
      render={<div data-slot="sheet-overlay" />}
      className={cn(
        "fixed inset-0 isolate z-50 bg-black/80 duration-300 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className,
      )}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  ...props
}: Omit<React.ComponentProps<typeof ContentPrimitive>, "children"> & {
  side?: SheetSideProp;
  showCloseButton?: boolean;
  children?: React.ReactNode;
}) {
  const setSide = React.useContext(SheetSideContext);
  React.useEffect(() => {
    setSide(side);
  }, [side, setSide]);
  return (
    <SheetPortal>
      <SheetOverlay />
      <ContentPrimitive
        render={<div data-slot="sheet-content" />}
        className={cn(
          "fixed z-50 flex flex-col gap-4 bg-popover text-xs/relaxed text-popover-foreground shadow-lg ring-1 ring-foreground/10 duration-300 outline-none data-open:animate-in data-closed:animate-out",
          side === "right" &&
            "inset-y-0 right-0 h-full w-[min(92vw,28rem)] border-l data-open:slide-in-from-right data-closed:slide-out-to-right",
          side === "left" &&
            "inset-y-0 left-0 h-full w-3/4 border-r data-open:slide-in-from-left data-closed:slide-out-to-left sm:max-w-sm",
          side === "top" &&
            "inset-x-0 top-0 h-auto border-b data-open:slide-in-from-top data-closed:slide-out-to-top",
          side === "bottom" &&
            "inset-x-0 bottom-0 h-auto border-t data-open:slide-in-from-bottom data-closed:slide-out-to-bottom",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <ClosePrimitive
            render={
              <Button
                data-slot="sheet-close"
                variant="ghost"
                className="absolute top-2 right-2"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">
              <Trans comment="Screen reader label of the X button that closes a dialog or panel">
                닫기
              </Trans>
            </span>
          </ClosePrimitive>
        )}
      </ContentPrimitive>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1 border-b p-4 ", className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof TitlePrimitive>) {
  return (
    <TitlePrimitive
      render={<h2 data-slot="sheet-title" />}
      className={cn("font-heading text-sm font-medium", className)}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof DescriptionPrimitive>) {
  return (
    <DescriptionPrimitive
      render={<p data-slot="sheet-description" />}
      className={cn("text-xs/relaxed text-muted-foreground", className)}
      {...props}
    />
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
