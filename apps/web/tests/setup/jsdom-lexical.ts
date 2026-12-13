import { afterEach } from 'vitest';
import { configure } from '@testing-library/react';

// Extend vitest's expect with @testing-library/jest-dom matchers (e.g.
// toBeInTheDocument, toHaveTextContent) so jsdom-environment tests can use
// them without importing jest-dom in every test file.
import '@testing-library/jest-dom/vitest';

import { resetPluginsCache } from '../../src/state/projects';

// Failure budget for waitFor/findBy under CI CPU contention — not expected
// duration. Recent Web workspace flakes clustered at 1015–1093ms, so 3s gives
// useful runner slack while staying below Vitest's 5s per-test limit. Keep this
// below the outer test timeout so Testing Library can still print its assertion
// and DOM diagnostics when a wait genuinely fails.
configure({ asyncUtilTimeout: 3_000 });

// The visible-plugins cache is module-level so it survives Home remounts in the
// app (a deliberate perf choice). In tests that persistence would leak a case's
// mocked `/api/plugins` payload into the next case via `listPluginsFresh`, so
// clear it after every case — each test then observes only its own mock.
afterEach(() => {
  resetPluginsCache();
});

// jsdom does not implement geometry for Range/Element, but Lexical's
// `updateDOMSelection` calls `getBoundingClientRect()` on the collapsed
// selection target whenever the editor is the active element (to scroll it
// into view). With a real textarea this never ran; now that HomeHero embeds
// the Lexical contenteditable and we call `editor.focus()`, focused commits
// hit that path and throw `getBoundingClientRect is not a function` inside a
// timer/rAF callback (an uncaught exception that fails the run).
//
// These polyfills are purely additive — they only define geometry methods
// jsdom is missing — so they change no behavior in browsers or node-env
// tests (guarded on `window`). They let the same Lexical editor that already
// powers the project composer be exercised under jsdom on the homepage.

if (typeof window !== 'undefined') {
  // jsdom 31.1 added a real matchMedia evaluated against its default
  // 1024px viewport, so width queries like (max-width: 1080px) suddenly
  // match and components render their collapsed form. The suite was
  // written against the deterministic stub below (wide window, no
  // reduced-motion/dark preference); keep that contract explicitly
  // instead of inheriting jsdom's viewport. Tests that need a matching
  // query stub matchMedia themselves.
  window.matchMedia = (query) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {},
    dispatchEvent: () => false,
  }) as typeof window.matchMedia;
  // jsdom 31.1 added pointer capture, but it throws NotFoundError for
  // synthetic pointerIds (no active pointer), where the previously
  // absent method made `setPointerCapture?.()` a no-op in components.
  // Synthetic events in tests never hold a real pointer, so capture is
  // a no-op here; components' drag logic is driven by the move/up
  // events the tests dispatch.
  if (typeof Element !== 'undefined') {
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
    Element.prototype.hasPointerCapture = () => false;
  }
  // jsdom 31's selector engine no longer tracks :hover from mouseover
  // events (the nwsapi engine did), so `el.matches(':hover')` is always
  // false and every cascade test that hovers an element measures the
  // rest state. Restore the old observable behaviour: track the last
  // mouseover target (hover applies to it and its ancestors, per spec)
  // and answer :hover in matches() from that state. The marker
  // attribute is only present while an element is hovered.
  if (typeof Element !== 'undefined' && typeof document !== 'undefined') {
    let hovered: Element | null = null;
    let markerSyncedFor: Element | null | undefined;
    const syncHoverMarker = () => {
      if (hovered && !hovered.isConnected) hovered = null;
      if (markerSyncedFor === hovered) return;
      markerSyncedFor = hovered;
      for (const el of document.querySelectorAll('[data-od-test-hover]')) {
        if (!hovered || (el !== hovered && !el.contains(hovered))) {
          el.removeAttribute('data-od-test-hover');
        }
      }
      for (let el: Element | null = hovered; el; el = el.parentElement) {
        el.setAttribute('data-od-test-hover', '');
      }
    };
    document.addEventListener('mouseover', (event) => {
      hovered = event.target instanceof Element ? event.target : null;
      syncHoverMarker();
    }, true);
    document.addEventListener('mouseout', (event) => {
      const next = (event as MouseEvent).relatedTarget;
      hovered = next instanceof Element ? next : null;
      syncHoverMarker();
    }, true);
    const nativeMatches = Element.prototype.matches;
    Element.prototype.matches = function (selector: string): boolean {
      if (!selector.includes(':hover')) return nativeMatches.call(this, selector);
      syncHoverMarker();
      return nativeMatches.call(
        this,
        selector.replace(/:hover(?![\w-])/g, '[data-od-test-hover]'),
      );
    };
  }
  const zeroRect = (): DOMRect => ({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    toJSON: () => ({}),
  });

  if (typeof Range !== 'undefined') {
    if (typeof Range.prototype.getBoundingClientRect !== 'function') {
      Range.prototype.getBoundingClientRect = zeroRect;
    }
    if (typeof Range.prototype.getClientRects !== 'function') {
      Range.prototype.getClientRects = (() =>
        Object.assign([], { item: () => null })) as unknown as Range['getClientRects'];
    }
  }

  if (
    typeof Element !== 'undefined' &&
    typeof Element.prototype.scrollIntoView !== 'function'
  ) {
    Element.prototype.scrollIntoView = () => {};
  }
}

// jsdom has no 2D canvas backend, so every `getContext('2d')` call emits a
// "Not implemented" jsdomError on the virtual console. Components that draw
// (SpaceBackground, the kinetic grid, thumbnail rasterization) already treat a
// null context as "no canvas, skip drawing", so return null quietly instead of
// burying real diagnostics under one warning per render. Suites that need a
// drawable canvas still `vi.spyOn(HTMLCanvasElement.prototype, 'getContext')`.
if (typeof window !== 'undefined' && typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.getContext =
    (() => null) as unknown as HTMLCanvasElement['getContext'];
}
