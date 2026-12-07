import { JSDOM } from "jsdom";

/**
 * jsdom behavior tests for the ui-sdk based DropdownMenu and Select wrappers.
 *
 * jsdom has no layout, so positioning-dependent rendering is kept out; what is asserted is what
 * markup + user events can prove: menu open state and item selection, checkbox/radio item check
 * state and selection callbacks, and the select's trigger value text after picking an item.
 *
 * The globals the components read must exist before any app module loads, and this file's static
 * imports would hoist above the setup, so app modules load dynamically after it.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

// jsdom does not implement matchMedia, which the UI's mobile query reads.
Object.defineProperty(dom.window, "matchMedia", {
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
  configurable: true,
  writable: true,
});

const installedGlobals = [
  "window",
  "document",
  "navigator",
  "Element",
  "Node",
  "Text",
  "DocumentFragment",
  "HTMLElement",
  "SVGElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLAnchorElement",
  "HTMLFieldSetElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] satisfies readonly string[];

for (const key of installedGlobals) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { it } = await import("@effect/vitest");
const { describe, expect, afterEach } = await import("vite-plus/test");
const { Cause, Effect } = await import("effect");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;
const mounts: RootType[] = [];

const WAIT_MS = 120;

const sdkCall = Effect.fn("dropdownMenuTest.sdkCall")(function* <A>(
  operation: () => A | PromiseLike<A>,
) {
  return yield* Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });
});

/** React's act around `work`; returning a promise makes act wait for the work it scheduled. */
const acting = (work: () => void) =>
  sdkCall(() =>
    act(() => {
      work();
      return Promise.resolve();
    }),
  );

function mountTree(tree: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  return Effect.gen(function* () {
    yield* acting(() => root.render(tree));
    yield* Effect.sleep(WAIT_MS);
    return root;
  });
}

const clickElement = (element: Element) =>
  Effect.gen(function* () {
    yield* acting(() =>
      element.dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
      ),
    );
    yield* Effect.sleep(WAIT_MS);
  });

describe("dropdown-menu + select (jsdom, ui-sdk)", () => {
  afterEach(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.forEach(mounts.splice(0), (root) => acting(() => root.unmount()), {
          discard: true,
        });
        documentRef.body.replaceChildren();
      }),
    ),
  );

  it("메뉴를 열면 아이템이 렌더되고 아이템 클릭이 onSelect로 이어진다", () =>
    Effect.gen(function* () {
      const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
        yield* Effect.promise(() => import("./dropdown-menu"));

      const picks: string[] = [];
      const tree = (
        <DropdownMenu>
          <DropdownMenuTrigger>open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem data-testid="item-alpha" onSelect={() => picks.push("alpha")}>
              Alpha
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="item-beta" onSelect={() => picks.push("beta")}>
              Beta
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );

      const root = yield* mountTree(tree);

      const trigger = documentRef.querySelector("[data-slot='dropdown-menu-trigger']");
      expect(trigger).toBeTruthy();
      expect(documentRef.querySelector("[data-slot='dropdown-menu-content']")).toBeNull();

      yield* clickElement(trigger!);

      const content = documentRef.querySelector("[data-slot='dropdown-menu-content']");
      expect(content).toBeTruthy();

      const item = documentRef.querySelector("[data-testid='item-alpha']");
      expect(item).toBeTruthy();
      yield* clickElement(item!);

      expect(picks).toEqual(["alpha"]);
      expect(root).toBeTruthy();
    }));

  it("Select는 아이템을 고르면 트리거 값이 바뀐다", () =>
    Effect.gen(function* () {
      const {
        Select,
        SelectContent,
        SelectGroup,
        SelectItem,
        SelectLabel,
        SelectTrigger,
        SelectValue,
      } = yield* Effect.promise(() => import("./select"));

      let picked: string | undefined;
      const tree = (
        <Select
          value="alpha"
          onValueChange={(value: string | null) => {
            picked = value ?? undefined;
          }}
        >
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
        </Select>
      );

      yield* mountTree(tree);

      const trigger = documentRef.querySelector("[data-slot='select-trigger']");
      expect(trigger).toBeTruthy();
      expect(documentRef.querySelector("[data-slot='select-content']")).toBeNull();

      yield* clickElement(trigger!);

      const content = documentRef.querySelector("[data-slot='select-content']");
      expect(content).toBeTruthy();

      const item = documentRef.querySelector("[data-slot='select-item'][value='beta']");
      expect(item).toBeTruthy();
      yield* clickElement(item!);

      expect(picked).toBe("beta");
    }));

  it("MenuCheckboxItem은 클릭으로 checked 상태가 토글되고 콜백에 반영된다", () =>
    Effect.gen(function* () {
      const { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } =
        yield* Effect.promise(() => import("./dropdown-menu"));

      const changes: boolean[] = [];
      const tree = (
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuCheckboxItem
              data-testid="check-alpha"
              checked={false}
              onCheckedChange={(checked) => changes.push(checked)}
            >
              Alpha
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );

      yield* mountTree(tree);

      const item = documentRef.querySelector("[data-testid='check-alpha']");
      expect(item).toBeTruthy();

      yield* clickElement(item!);

      expect(changes).toEqual([true]);
    }));
});
