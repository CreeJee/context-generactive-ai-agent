import {
  HoverCard as HoverCardPrimitive,
  HoverCardContent as ContentPrimitive,
  HoverCardTrigger as TriggerPrimitive,
} from "@ui-sdk/react/hover-card";
import type { ComponentProps } from "react";
import { cn } from "cn";

function HoverCard({ ...props }: ComponentProps<typeof HoverCardPrimitive>) {
  return <HoverCardPrimitive {...props} />;
}

function HoverCardTrigger({ ...props }: ComponentProps<typeof TriggerPrimitive>) {
  return <TriggerPrimitive {...props} />;
}

function HoverCardContent({
  className,
  side = "bottom",
  sideOffset = 4,
  align = "center",
  alignOffset = 4,
  ...props
}: ComponentProps<typeof ContentPrimitive>) {
  return (
    <ContentPrimitive
      side={side}
      sideOffset={sideOffset}
      align={align}
      alignOffset={alignOffset}
      data-slot="hover-card-content"
      className={cn(
        "z-50 w-72 origin-(--transform-origin) rounded-lg bg-popover p-2.5 text-xs/relaxed text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      {...props}
    />
  );
}

export { HoverCard, HoverCardTrigger, HoverCardContent };
