import { it } from "@effect/vitest";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Cause, Effect } from "effect";
import { useState, type ReactNode } from "react";
import { render } from "vitest-browser-react";
import { describe, expect } from "vite-plus/test";
import "../../app.css";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./alert-dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./hover-card";
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from "./popover";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "./sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";

const sdkCall = Effect.fn("OverlaysBrowserTest.sdkCall")(<A,>(call: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(call()),
    catch: (cause) => new Cause.UnknownError(cause),
  }),
);

function Catalog({ children }: { children: ReactNode }) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}

const TABS_SELECTED_SELECTOR =
  '[data-selected="true"], [data-selected]:not([data-selected="false"])';

function ControlledSheet() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        시트 열기
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left">
          <SheetTitle>시트 제목</SheetTitle>
        </SheetContent>
      </Sheet>
    </>
  );
}

describe("Overlay and transition wrappers", () => {
  it.live("AlertDialog opens, confirms, and cancels cleanly", () =>
    Effect.gen(function* () {
      const clicks: string[] = [];
      const confirmScreen = yield* sdkCall(() =>
        render(
          <AlertDialog>
            <AlertDialogTrigger>경고 열기</AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogTitle>경고 제목</AlertDialogTitle>
              <AlertDialogDescription>경고 설명</AlertDialogDescription>
              <AlertDialogAction onClick={() => clicks.push("action")}>확인</AlertDialogAction>
              <AlertDialogCancel onClick={() => clicks.push("cancel")}>취소</AlertDialogCancel>
            </AlertDialogContent>
          </AlertDialog>,
        ),
      );
      expect(document.body.querySelector('[data-slot="alert-dialog-content"]')).toBeNull();
      yield* sdkCall(() => confirmScreen.getByRole("button", { name: "경고 열기" }).click());
      yield* sdkCall(() => expect.element(confirmScreen.getByText("경고 제목")).toBeVisible());
      expect(document.body.querySelector('[data-slot="alert-dialog-overlay"]')).not.toBeNull();
      yield* sdkCall(() => confirmScreen.getByRole("button", { name: "확인" }).click());
      expect(clicks).toEqual(["action"]);
      yield* sdkCall(() =>
        expect
          .poll(() => document.body.querySelector('[data-slot="alert-dialog-content"]'))
          .toBeNull(),
      );

      yield* sdkCall(() => confirmScreen.getByRole("button", { name: "경고 열기" }).click());
      yield* sdkCall(() => confirmScreen.getByRole("button", { name: "취소" }).click());
      expect(clicks).toEqual(["action", "cancel"]);
      yield* sdkCall(() =>
        expect
          .poll(() => document.body.querySelector('[data-slot="alert-dialog-content"]'))
          .toBeNull(),
      );
    }),
  );

  it.live("Dialog opens with close button and respects showCloseButton={false}", () =>
    Effect.gen(function* () {
      const screen = yield* sdkCall(() =>
        render(
          <Dialog>
            <DialogTrigger>대화상자 열기</DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>대화상자 제목</DialogTitle>
                <DialogDescription>대화상자 설명</DialogDescription>
              </DialogHeader>
            </DialogContent>
          </Dialog>,
          { wrapper: Catalog },
        ),
      );
      yield* sdkCall(() => screen.getByRole("button", { name: "대화상자 열기" }).click());
      yield* sdkCall(() => expect.element(screen.getByText("대화상자 제목")).toBeVisible());
      const content = document.body.querySelector('[data-slot="dialog-content"]');
      expect(content?.getAttribute("aria-labelledby")).not.toBeNull();
      const close = content?.querySelector('[data-slot="dialog-close"]');
      expect(close).not.toBeNull();
      yield* sdkCall(() => {
        if (close instanceof HTMLElement) close.click();
      });
      yield* sdkCall(() =>
        expect.poll(() => document.body.querySelector('[data-slot="dialog-content"]')).toBeNull(),
      );

      const footerScreen = yield* sdkCall(() =>
        render(
          <Dialog>
            <DialogTrigger>푸터 열기</DialogTrigger>
            <DialogContent showCloseButton={false}>
              <DialogHeader>
                <DialogTitle>푸터 제목</DialogTitle>
              </DialogHeader>
              <DialogFooter showCloseButton>
                <button type="button">저장</button>
              </DialogFooter>
            </DialogContent>
          </Dialog>,
          { wrapper: Catalog },
        ),
      );
      yield* sdkCall(() => footerScreen.getByRole("button", { name: "푸터 열기" }).click());
      yield* sdkCall(() => expect.element(footerScreen.getByText("저장")).toBeVisible());
      const closes = document.body.querySelectorAll('[data-slot="dialog-close"]');
      expect(closes).toHaveLength(1);
    }),
  );

  it.live("Sheet works in both controlled and uncontrolled modes", () =>
    Effect.gen(function* () {
      const controlled = yield* sdkCall(() => render(<ControlledSheet />, { wrapper: Catalog }));
      yield* sdkCall(() => controlled.getByRole("button", { name: "시트 열기" }).click());
      yield* sdkCall(() => expect.element(controlled.getByText("시트 제목")).toBeVisible());
      expect(
        document.body.querySelector('[data-slot="sheet-content"]')?.getAttribute("data-side"),
      ).toBe("left");
      yield* sdkCall(() => {
        const close = document.body.querySelector('[data-slot="sheet-close"]');
        if (close instanceof HTMLElement) close.click();
      });
      yield* sdkCall(() =>
        expect.poll(() => document.body.querySelector('[data-slot="sheet-content"]')).toBeNull(),
      );

      const uncontrolled = yield* sdkCall(() =>
        render(
          <Sheet>
            <SheetTrigger>기본 열기</SheetTrigger>
            <SheetContent>
              <SheetTitle>기본 제목</SheetTitle>
              <SheetDescription>기본 설명</SheetDescription>
            </SheetContent>
          </Sheet>,
          { wrapper: Catalog },
        ),
      );
      yield* sdkCall(() => uncontrolled.getByRole("button", { name: "기본 열기" }).click());
      yield* sdkCall(() => expect.element(uncontrolled.getByText("기본 제목")).toBeVisible());
      expect(document.body.querySelector('[data-slot="sheet-description"]')).not.toBeNull();
      expect(document.body.querySelector('[data-slot="sheet-overlay"]')).not.toBeNull();
    }),
  );

  it.live("Collapsible, Tabs, Popover, Tooltip, and HoverCard keep their contracts", () =>
    Effect.gen(function* () {
      const collapsible = yield* sdkCall(() =>
        render(
          <Collapsible>
            <CollapsibleTrigger>펼치기</CollapsibleTrigger>
            <CollapsibleContent>
              <div>내용</div>
            </CollapsibleContent>
          </Collapsible>,
        ),
      );
      const trigger = collapsible.getByRole("button", { name: "펼치기" });
      yield* sdkCall(() => expect.element(trigger).toHaveAttribute("aria-expanded", "false"));
      yield* sdkCall(() => trigger.click());
      yield* sdkCall(() => expect.element(collapsible.getByText("내용")).toBeVisible());
      yield* sdkCall(() => expect.element(trigger).toHaveAttribute("data-open", ""));
      yield* sdkCall(() => trigger.click());
      yield* sdkCall(() =>
        expect
          .poll(() => collapsible.container.querySelector('[data-slot="collapsible-content"]'))
          .toBeNull(),
      );

      const mounted = yield* sdkCall(() =>
        render(
          <Collapsible>
            <CollapsibleTrigger>유지</CollapsibleTrigger>
            <CollapsibleContent keepMounted>
              <div>숨김</div>
            </CollapsibleContent>
          </Collapsible>,
        ),
      );
      const kept = mounted.container.querySelector('[data-slot="collapsible-content"]');
      expect(kept?.hasAttribute("hidden")).toBe(true);

      const tabs = yield* sdkCall(() =>
        render(
          <Tabs defaultValue="alpha" orientation="vertical">
            <TabsList aria-label="페이지">
              <TabsTrigger value="alpha">알파</TabsTrigger>
              <div>
                <TabsTrigger value="beta">베타</TabsTrigger>
              </div>
            </TabsList>
            <TabsContent value="alpha">알파 내용</TabsContent>
            <TabsContent value="beta">베타 내용</TabsContent>
          </Tabs>,
        ),
      );
      expect(tabs.container.firstElementChild?.getAttribute("data-orientation")).toBe("vertical");
      yield* sdkCall(() => tabs.getByRole("tab", { name: "베타" }).click());
      yield* sdkCall(() => expect.element(tabs.getByText("베타 내용")).toBeVisible());
      expect(
        tabs.container.querySelector('[data-slot="tabs-content"]')?.matches(TABS_SELECTED_SELECTOR),
      ).toBe(true);

      const popover = yield* sdkCall(() =>
        render(
          <Popover>
            <PopoverTrigger>팝오버 열기</PopoverTrigger>
            <PopoverContent side="top">
              <PopoverHeader>
                <PopoverTitle>팝오버 제목</PopoverTitle>
              </PopoverHeader>
            </PopoverContent>
          </Popover>,
        ),
      );
      yield* sdkCall(() => popover.getByRole("button", { name: "팝오버 열기" }).click());
      yield* sdkCall(() => expect.element(popover.getByText("팝오버 제목")).toBeVisible());
      yield* sdkCall(() => popover.getByRole("button", { name: "팝오버 열기" }).click());
      yield* sdkCall(() =>
        expect.poll(() => document.body.querySelector('[data-slot="popover-content"]')).toBeNull(),
      );

      const tooltip = yield* sdkCall(() =>
        render(
          <TooltipProvider>
            <Tooltip defaultOpen>
              <TooltipTrigger>툴팁 대상</TooltipTrigger>
              <TooltipContent>툴팁 설명</TooltipContent>
            </Tooltip>
          </TooltipProvider>,
        ),
      );
      yield* sdkCall(() => expect.element(tooltip.getByText("툴팁 설명")).toBeVisible());

      const hoverCard = yield* sdkCall(() =>
        render(
          <HoverCard open>
            <HoverCardTrigger render={<button type="button" />}>카드 대상</HoverCardTrigger>
            <HoverCardContent side="top">호버 카드</HoverCardContent>
          </HoverCard>,
        ),
      );
      yield* sdkCall(() => expect.element(hoverCard.getByText("호버 카드")).toBeVisible());
    }),
  );
});
