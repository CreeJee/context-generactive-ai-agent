import {
  Collapsible as CollapsiblePrimitive,
  CollapsiblePanel as PanelPrimitive,
  CollapsibleTrigger as TriggerPrimitive,
} from "@ui-sdk/react/collapsible";
import type { ComponentProps, ReactNode } from "react";

function Collapsible({ ...props }: ComponentProps<typeof CollapsiblePrimitive>) {
  return <CollapsiblePrimitive {...props} />;
}

function CollapsibleTrigger({
  ...props
}: ComponentProps<typeof TriggerPrimitive> & { children?: ReactNode }) {
  return <TriggerPrimitive {...props} />;
}

function CollapsibleContent({
  ...props
}: ComponentProps<typeof PanelPrimitive> & { children?: ReactNode }) {
  return <PanelPrimitive render={<div data-slot="collapsible-content" />} {...props} />;
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
