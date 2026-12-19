import { it } from "@effect/vitest";
import { Cause, Effect } from "effect";
import { Field as FieldGroupPrimitive } from "@ui-sdk/react/field";
import { render } from "vitest-browser-react";
import { describe, expect } from "vite-plus/test";
import "../../app.css";
import { Field, FieldError, FieldLabel, FieldLegend, FieldSeparator } from "./field";
import { Label } from "./label";
import { Progress, ProgressLabel, ProgressValue } from "./progress";
import { Switch } from "./switch";
import { Toggle, toggleVariants } from "./toggle";

const sdkCall = Effect.fn("ControlsBrowserTest.sdkCall")(<A,>(call: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(call()),
    catch: (cause) => new Cause.UnknownError(cause),
  }),
);

const DATA_INVALID_SELECTOR = "[data-invalid]";
const GROUP_DATA_DISABLED_DESCENDANT_SELECTOR =
  ":is(:where(.group):where([data-disabled=true]), :where(.group):where([data-disabled]:not([data-disabled=false]))) *";
const GROUP_FIELD_DATA_DISABLED_DESCENDANT_SELECTOR =
  ":is(:where(.group\\/field):where([data-disabled=true]), :where(.group\\/field):where([data-disabled]:not([data-disabled=false]))) *";

describe("Field, Switch, Toggle, and Progress", () => {
  it.live("Field preserves slots, orientation, label htmlFor, legend, and separator", () =>
    Effect.gen(function* () {
      const screen = yield* sdkCall(() =>
        render(
          <Field orientation="horizontal">
            <FieldLegend>제목</FieldLegend>
            <FieldLabel htmlFor="field-name">이름</FieldLabel>
            <input id="field-name" />
            <FieldSeparator>구분선</FieldSeparator>
          </Field>,
        ),
      );
      const field = screen.container.querySelector('[data-slot="field"]');
      expect(field?.getAttribute("data-orientation")).toBe("horizontal");
      expect(field?.getAttribute("role")).toBe("group");
      expect(screen.container.querySelector('[data-slot="field-label"]')?.getAttribute("for")).toBe(
        "field-name",
      );
      expect(
        screen.container.querySelector('[data-slot="field-legend"]')?.getAttribute("data-variant"),
      ).toBe("legend");
      const separator = screen.container.querySelector('[data-slot="field-separator"]');
      expect(separator?.getAttribute("data-content")).toBe("true");
      expect(separator?.querySelector('[data-slot="field-separator-content"]')?.textContent).toBe(
        "구분선",
      );

      const emptySep = yield* sdkCall(() => render(<FieldSeparator />));
      expect(
        emptySep.container
          .querySelector('[data-slot="field-separator"]')
          ?.getAttribute("data-content"),
      ).toBe("false");
      expect(emptySep.container.querySelector('[data-slot="field-separator-content"]')).toBeNull();
    }),
  );

  it.live("FieldError dedupes identical errors, lists distinct ones, and prefers children", () =>
    Effect.gen(function* () {
      const deduped = yield* sdkCall(() =>
        render(
          <FieldError
            errors={[{ message: "형식이 잘못됐습니다" }, { message: "형식이 잘못됐습니다" }]}
          />,
        ),
      );
      const error = deduped.container.querySelector('[data-slot="field-error"]');
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toBe("형식이 잘못됐습니다");

      const multiple = yield* sdkCall(() =>
        render(<FieldError errors={[{ message: "첫 번째 오류" }, { message: "두 번째 오류" }]} />),
      );
      const items = multiple.container.querySelectorAll('[data-slot="field-error"] li');
      expect(items).toHaveLength(2);
      expect(items[0]?.textContent).toBe("첫 번째 오류");
      expect(items[1]?.textContent).toBe("두 번째 오류");

      const overridden = yield* sdkCall(() =>
        render(<FieldError errors={[{ message: "무시됨" }]}>직접 쓴 오류</FieldError>),
      );
      expect(overridden.container.querySelector('[data-slot="field-error"]')?.textContent).toBe(
        "직접 쓴 오류",
      );

      const empty = yield* sdkCall(() => render(<FieldError errors={[]} />));
      expect(empty.container.querySelector('[data-slot="field-error"]')).toBeNull();
    }),
  );

  it.live("Field and Label match compiled invalid and disabled group selectors", () =>
    Effect.gen(function* () {
      const invalid = yield* sdkCall(() => render(<Field invalid />));
      const invalidRoot = invalid.container.querySelector('[data-slot="field"]');
      expect(invalidRoot?.getAttribute("data-invalid")).toBe("");
      expect(invalidRoot?.matches(DATA_INVALID_SELECTOR)).toBe(true);

      const disabledField = yield* sdkCall(() =>
        render(
          <Field disabled>
            <FieldLabel>라벨</FieldLabel>
          </Field>,
        ),
      );
      expect(
        disabledField.container
          .querySelector('[data-slot="field-label"]')
          ?.matches(GROUP_FIELD_DATA_DISABLED_DESCENDANT_SELECTOR),
      ).toBe(true);

      const disabledGroup = yield* sdkCall(() =>
        render(
          <FieldGroupPrimitive className="group" disabled>
            <Label>그룹 라벨</Label>
          </FieldGroupPrimitive>,
        ),
      );
      expect(
        disabledGroup.container
          .querySelector("label")
          ?.matches(GROUP_DATA_DISABLED_DESCENDANT_SELECTOR),
      ).toBe(true);
    }),
  );

  it.live("Switch toggles state and respects controlled checked prop", () =>
    Effect.gen(function* () {
      const changes: boolean[] = [];
      const screen = yield* sdkCall(() =>
        render(
          <Switch
            size="sm"
            aria-label="autosave"
            onCheckedChange={(checked) => changes.push(checked)}
          />,
        ),
      );
      const control = screen.getByRole("switch", { name: "autosave" });
      yield* sdkCall(() => expect.element(control).toHaveAttribute("aria-checked", "false"));
      yield* sdkCall(() => expect.element(control).toHaveAttribute("data-size", "sm"));
      expect(screen.container.querySelector('[data-slot="switch-thumb"]')).not.toBeNull();

      yield* sdkCall(() => control.click());
      expect(changes).toEqual([true]);
      yield* sdkCall(() => expect.element(control).toHaveAttribute("aria-checked", "true"));
      yield* sdkCall(() => expect.element(control).toHaveAttribute("data-checked", ""));

      const controlled = yield* sdkCall(() =>
        render(<Switch checked onCheckedChange={() => {}} aria-label="locked" />),
      );
      yield* sdkCall(() =>
        expect
          .element(controlled.getByRole("switch", { name: "locked" }))
          .toHaveAttribute("aria-checked", "true"),
      );
    }),
  );

  it.live("Toggle presses and Progress reports determinate and indeterminate values", () =>
    Effect.gen(function* () {
      const toggleScreen = yield* sdkCall(() =>
        render(
          <Toggle variant="outline" size="sm" aria-label="favorite">
            go
          </Toggle>,
        ),
      );
      const toggle = toggleScreen.getByRole("button", { name: "favorite" });
      expect(toggleVariants({ variant: "outline", size: "sm" })).toContain("border-input");
      yield* sdkCall(() => expect.element(toggle).toHaveAttribute("aria-pressed", "false"));
      yield* sdkCall(() => toggle.click());
      yield* sdkCall(() => expect.element(toggle).toHaveAttribute("aria-pressed", "true"));
      yield* sdkCall(() => expect.element(toggle).toHaveAttribute("data-pressed", ""));

      const progressScreen = yield* sdkCall(() =>
        render(
          <Progress value={40} aria-label="downloading model">
            <ProgressLabel>Model</ProgressLabel>
            <ProgressValue />
          </Progress>,
        ),
      );
      const bar = progressScreen.getByRole("progressbar");
      yield* sdkCall(() => expect.element(bar).toHaveAttribute("aria-valuenow", "40"));
      yield* sdkCall(() => expect.element(progressScreen.getByText("Model")).toBeVisible());
      yield* sdkCall(() => expect.element(progressScreen.getByText("40%")).toBeVisible());

      const indeterminate = yield* sdkCall(() =>
        render(
          <Progress value={null} aria-label="pending model">
            <ProgressLabel>Pending</ProgressLabel>
          </Progress>,
        ),
      );
      const pendingBar = indeterminate.container.querySelector('[data-slot="progress"]');
      expect(pendingBar?.hasAttribute("data-indeterminate")).toBe(true);
      expect(pendingBar?.hasAttribute("aria-valuenow")).toBe(false);
    }),
  );
});
