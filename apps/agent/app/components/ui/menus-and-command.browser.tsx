import { it } from "@effect/vitest";
import { Cause, Effect } from "effect";
import { render } from "vitest-browser-react";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, vi } from "vite-plus/test";
import "../../app.css";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "./combobox";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "./select";

const sdkCall = Effect.fn("MenusBrowserTest.sdkCall")(<A,>(call: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(call()),
    catch: (cause) => new Cause.UnknownError(cause),
  }),
);

describe("DropdownMenu, Select, Combobox, and Command", () => {
  it.live("DropdownMenu selects items and toggles checkbox items", () =>
    Effect.gen(function* () {
      const picks: string[] = [];
      const menu = yield* sdkCall(() =>
        render(
          <DropdownMenu>
            <DropdownMenuTrigger>메뉴 열기</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => picks.push("alpha")}>Alpha</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => picks.push("beta")}>Beta</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>,
        ),
      );
      yield* sdkCall(() => menu.getByRole("button", { name: "메뉴 열기" }).click());
      yield* sdkCall(() => menu.getByRole("menuitem", { name: "Alpha" }).click());
      expect(picks).toEqual(["alpha"]);

      const changes: boolean[] = [];
      const checkMenu = yield* sdkCall(() =>
        render(
          <DropdownMenu defaultOpen>
            <DropdownMenuTrigger>체크 열기</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuCheckboxItem
                checked={false}
                onCheckedChange={(checked) => changes.push(checked)}
              >
                Check Alpha
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>,
        ),
      );
      yield* sdkCall(() =>
        checkMenu.getByRole("menuitemcheckbox", { name: "Check Alpha" }).click(),
      );
      expect(changes).toEqual([true]);
    }),
  );

  it.live("Select notifies onValueChange when choosing an option", () =>
    Effect.gen(function* () {
      const picked: Array<string | null> = [];
      const screen = yield* sdkCall(() =>
        render(
          <Select value="alpha" onValueChange={(value) => picked.push(value)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel>Model</SelectLabel>
                <SelectItem value="alpha">Alpha</SelectItem>
                <SelectItem value="beta">Beta</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>,
        ),
      );
      yield* sdkCall(() => {
        const trigger = screen.container.querySelector('[data-slot="select-trigger"]');
        if (trigger instanceof HTMLElement) trigger.click();
      });
      yield* sdkCall(() => screen.getByRole("option", { name: "Beta" }).click());
      expect(picked).toEqual(["beta"]);
    }),
  );

  it.live("Combobox filters by label, selects an item, and shows empty state", () =>
    Effect.gen(function* () {
      const picks: string[] = [];
      const screen = yield* sdkCall(() =>
        render(
          <Combobox
            itemToLabel={(value: string) => (value === "alpha" ? "Alpha" : "Beta")}
            onValueChange={(value) => {
              if (value !== null) picks.push(value);
            }}
          >
            <ComboboxInput aria-label="pick" />
            <ComboboxContent>
              <ComboboxEmpty>맞는 항목이 없습니다.</ComboboxEmpty>
              <ComboboxList>
                <ComboboxItem value="alpha" label="Alpha">
                  Alpha
                </ComboboxItem>
                <ComboboxItem value="beta" label="Beta">
                  Beta
                </ComboboxItem>
              </ComboboxList>
            </ComboboxContent>
          </Combobox>,
        ),
      );

      yield* sdkCall(() => {
        const trigger = screen.container.querySelector('[data-slot="combobox-trigger"]');
        if (trigger instanceof HTMLElement) trigger.click();
      });
      const input = screen.getByRole("combobox", { name: "pick" });
      yield* sdkCall(() => userEvent.fill(input, "be"));
      yield* sdkCall(() =>
        expect.element(screen.getByRole("option", { name: "Beta" })).toBeVisible(),
      );
      yield* sdkCall(() => screen.getByRole("option", { name: "Beta" }).click());
      expect(picks).toEqual(["beta"]);
      yield* sdkCall(() => expect.element(input).toHaveValue("Beta"));

      yield* sdkCall(() => {
        const trigger = screen.container.querySelector('[data-slot="combobox-trigger"]');
        if (trigger instanceof HTMLElement) trigger.click();
      });
      yield* sdkCall(() => userEvent.fill(input, "zzz"));
      yield* sdkCall(() => expect.element(screen.getByText("맞는 항목이 없습니다.")).toBeVisible());
    }),
  );

  it.live("Command navigates with keyboard, filters items, and names CommandDialog", () =>
    Effect.gen(function* () {
      const onSelectAlpha = vi.fn<() => void>();
      const onSelectBeta = vi.fn<() => void>();
      const screen = yield* sdkCall(() =>
        render(
          <Command>
            <CommandInput aria-label="명령 검색" />
            <CommandList>
              <CommandEmpty>결과 없음</CommandEmpty>
              <CommandItem value="alpha" label="alpha" onSelect={onSelectAlpha}>
                alpha
              </CommandItem>
              <CommandItem value="beta" label="beta" onSelect={onSelectBeta}>
                beta
              </CommandItem>
              <CommandItem value="gamma" label="gamma" disabled>
                gamma
              </CommandItem>
            </CommandList>
          </Command>,
        ),
      );

      const input = screen.getByRole("combobox", { name: "명령 검색" });
      yield* sdkCall(() => input.click());
      yield* sdkCall(() => userEvent.keyboard("{ArrowDown}{Enter}"));
      expect(onSelectBeta).toHaveBeenCalledTimes(1);
      expect(onSelectAlpha).not.toHaveBeenCalled();

      yield* sdkCall(() => userEvent.fill(input, "alp"));
      yield* sdkCall(() => expect.element(screen.getByText("alpha")).toBeVisible());
      yield* sdkCall(() => userEvent.fill(input, "xyz"));
      yield* sdkCall(() => expect.element(screen.getByText("결과 없음")).toBeVisible());

      const dialog = yield* sdkCall(() =>
        render(
          <CommandDialog open title="팔레트" description="명령을 검색하세요">
            <Command>
              <CommandInput aria-label="검색" />
              <CommandList>
                <CommandItem value="only" label="only">
                  only
                </CommandItem>
              </CommandList>
            </Command>
          </CommandDialog>,
        ),
      );
      yield* sdkCall(() =>
        expect
          .poll(() => document.body.querySelector('[data-slot="dialog-content"]'))
          .not.toBeNull(),
      );
      const title = dialog.container.querySelector('[data-slot="dialog-title"]');
      const content = document.body.querySelector('[data-slot="dialog-content"]');
      expect(content?.getAttribute("aria-labelledby")).toBe(title?.getAttribute("id"));
      expect(content?.querySelector('[data-slot="dialog-close"]')).toBeNull();
    }),
  );
});
