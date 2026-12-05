import {
  Dialog as DialogPrimitive,
  DialogBackdrop as OverlayPrimitive,
  DialogContent as ContentPrimitive,
  DialogClose as ClosePrimitive,
  DialogDescription as DescriptionPrimitive,
  DialogTitle as TitlePrimitive,
  DialogTrigger as TriggerPrimitive,
} from "@ui-sdk/react/dialog";
import { Trans } from "@lingui/react/macro";
import * as React from "react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "cn";

import { Button } from "~/components/ui/button";
import { XIcon } from "lucide-react";

function Dialog({ ...props }: ComponentProps<typeof DialogPrimitive>) {
  return <DialogPrimitive {...props} />;
}

function DialogTrigger({ ...props }: ComponentProps<typeof TriggerPrimitive>) {
  return <TriggerPrimitive {...props} />;
}

/**
 * API-compat passthrough. @ui-sdk/react renders the dialog's backdrop and content in their own
 * portal, so there is no portal to wrap anymore; children render in place. Kept so consumers don't
 * change.
 */
function DialogPortal({ children }: ComponentProps<"div">) {
  return <>{children}</>;
}

function DialogClose({ ...props }: ComponentProps<typeof ClosePrimitive>) {
  return <ClosePrimitive {...props} />;
}

function DialogOverlay({ className, ...props }: ComponentProps<typeof OverlayPrimitive>) {
  return (
    <OverlayPrimitive
      render={<div data-slot="dialog-overlay" />}
      className={cn(
        "fixed inset-0 isolate z-50 bg-black/80 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: Omit<ComponentProps<typeof ContentPrimitive>, "children"> & {
  children?: ReactNode;
  showCloseButton?: boolean;
}) {
  return (
    <>
      <DialogOverlay />
      <ContentPrimitive
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-xs/relaxed text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <ClosePrimitive
            data-slot="dialog-close"
            render={<Button variant="ghost" className="absolute top-2 right-2" size="icon-sm" />}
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
    </>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="dialog-header" className={cn("flex flex-col gap-1", className)} {...props} />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <ClosePrimitive render={<Button variant="outline" />}>Close</ClosePrimitive>
      )}
    </div>
  );
}

function DialogTitle({ className, ...props }: ComponentProps<typeof TitlePrimitive>) {
  return (
    <TitlePrimitive
      data-slot="dialog-title"
      className={cn("font-heading text-sm font-medium", className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: ComponentProps<typeof DescriptionPrimitive>) {
  return (
    <DescriptionPrimitive
      data-slot="dialog-description"
      className={cn(
        "text-xs/relaxed text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
