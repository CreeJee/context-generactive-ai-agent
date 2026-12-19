/**
 * Globals the @ui-sdk primitives read while binding to the DOM: element classes for
 * `instanceof` checks and MutationObserver for watching control changes. Browsers always
 * define them, but the jsdom test harnesses in this app install only the globals each file
 * lists, so rendering a ui-sdk part there would throw on the first undefined class.
 *
 * This module runs once at import: where the host already defines a name it does nothing,
 * and where the class is still missing it installs an inert fallback so the primitive's
 * checks degrade instead of throwing. It never replaces an existing global.
 */

// A ui-sdk host reads these globals as constructors; this module's fallbacks keep that shape.
type DomConstructor = abstract new (...args: readonly never[]) => object;

const elementClasses = [
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLSelectElement",
  "HTMLButtonElement",
  "HTMLFieldSetElement",
  "HTMLLabelElement",
  "HTMLFormElement",
  "HTMLMeterElement",
  "HTMLOutputElement",
  "HTMLProgressElement",
] as const;

const realClasses = {
  HTMLInputElement: globalThis.HTMLInputElement,
  HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
  HTMLSelectElement: globalThis.HTMLSelectElement,
  HTMLButtonElement: globalThis.HTMLButtonElement,
  HTMLFieldSetElement: globalThis.HTMLFieldSetElement,
  HTMLLabelElement: globalThis.HTMLLabelElement,
  HTMLFormElement: globalThis.HTMLFormElement,
  HTMLMeterElement: globalThis.HTMLMeterElement,
  HTMLOutputElement: globalThis.HTMLOutputElement,
  HTMLProgressElement: globalThis.HTMLProgressElement,
} satisfies Partial<Record<(typeof elementClasses)[number], DomConstructor>>;

for (const name of elementClasses) {
  if (name in globalThis) {
    continue;
  }
  const realClass = realClasses[name];
  const fallback =
    realClass ??
    function FallbackElement() {
      // ui-sdk only probes these classes with instanceof; a marker constructor keeps that a
      // safe (false) answer where the real class is unavailable.
    };
  Object.defineProperty(globalThis, name, {
    value: fallback,
    configurable: true,
    writable: true,
  });
}

if (globalThis.MutationObserver === undefined) {
  const realObserver = globalThis.MutationObserver;
  const fallback =
    realObserver ??
    class FallbackObserver {
      observe(): void {
        // The jsdom harness loses live DOM updates; the primitives fall back to
        // checking on their own events.
      }
      disconnect(): void {
        // Nothing was observed.
      }
      takeRecords(): [] {
        return [];
      }
    };
  Object.defineProperty(globalThis, "MutationObserver", {
    value: fallback,
    configurable: true,
    writable: true,
  });
}
