import { useEffect, useLayoutEffect } from 'react';

interface SavedStyles {
  scrollX: number;
  scrollY: number;
  htmlOverflow: string;
  htmlOverflowX: string;
  htmlOverflowY: string;
  htmlOverscrollBehavior: string;
  htmlScrollBehavior: string;
  bodyPosition: string;
  bodyTop: string;
  bodyLeft: string;
  bodyRight: string;
  bodyWidth: string;
  bodyOverflow: string;
  bodyOverflowX: string;
  bodyOverflowY: string;
  bodyPaddingRight: string;
  bodyOverscrollBehavior: string;
  bodyBoxSizing: string;
}

let activeLockCount = 0;
let savedState: SavedStyles | null = null;

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function getActiveModalLockCount(): number {
  return activeLockCount;
}

export function resetModalLockStateForTests(): void {
  activeLockCount = 0;
  savedState = null;
}

export function acquireBodyScrollLock(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  let released = false;

  if (activeLockCount === 0) {
    const html = document.documentElement;
    const body = document.body;

    const scrollX =
      window.scrollX ?? window.pageXOffset ?? html.scrollLeft ?? 0;
    const scrollY =
      window.scrollY ?? window.pageYOffset ?? html.scrollTop ?? 0;

    savedState = {
      scrollX,
      scrollY,
      htmlOverflow: html.style.overflow,
      htmlOverflowX: html.style.overflowX,
      htmlOverflowY: html.style.overflowY,
      htmlOverscrollBehavior: html.style.overscrollBehavior,
      htmlScrollBehavior: html.style.scrollBehavior,
      bodyPosition: body.style.position,
      bodyTop: body.style.top,
      bodyLeft: body.style.left,
      bodyRight: body.style.right,
      bodyWidth: body.style.width,
      bodyOverflow: body.style.overflow,
      bodyOverflowX: body.style.overflowX,
      bodyOverflowY: body.style.overflowY,
      bodyPaddingRight: body.style.paddingRight,
      bodyOverscrollBehavior: body.style.overscrollBehavior,
      bodyBoxSizing: body.style.boxSizing,
    };

    const scrollbarWidth = Math.max(
      0,
      (window.innerWidth || 0) - (html.clientWidth || 0)
    );
    const computedPaddingRight =
      typeof window.getComputedStyle === 'function'
        ? parseFloat(window.getComputedStyle(body).paddingRight) || 0
        : 0;

    // Lock html overflow first so any secondary Base UI lock recognizes it and bails out.
    html.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';

    // Fixed-body lock preserves visual scroll offset and prevents iOS Safari background rubber-banding.
    body.style.boxSizing = 'border-box';
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';
    body.style.position = 'fixed';
    body.style.top = scrollY ? `-${scrollY}px` : '0px';
    body.style.left = scrollX ? `-${scrollX}px` : '0px';
    if (!scrollX) {
      body.style.right = '0';
    }
    body.style.width = '100%';
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${computedPaddingRight + scrollbarWidth}px`;
    }
  }

  activeLockCount += 1;

  return () => {
    if (released) return;
    released = true;

    activeLockCount = Math.max(0, activeLockCount - 1);
    if (activeLockCount > 0 || !savedState) {
      return;
    }

    const stateToRestore = savedState;
    savedState = null;

    const html = document.documentElement;
    const body = document.body;

    html.style.overflow = stateToRestore.htmlOverflow;
    html.style.overflowX = stateToRestore.htmlOverflowX;
    html.style.overflowY = stateToRestore.htmlOverflowY;
    html.style.overscrollBehavior = stateToRestore.htmlOverscrollBehavior;

    body.style.position = stateToRestore.bodyPosition;
    body.style.top = stateToRestore.bodyTop;
    body.style.left = stateToRestore.bodyLeft;
    body.style.right = stateToRestore.bodyRight;
    body.style.width = stateToRestore.bodyWidth;
    body.style.overflow = stateToRestore.bodyOverflow;
    body.style.overflowX = stateToRestore.bodyOverflowX;
    body.style.overflowY = stateToRestore.bodyOverflowY;
    body.style.paddingRight = stateToRestore.bodyPaddingRight;
    body.style.overscrollBehavior = stateToRestore.bodyOverscrollBehavior;
    body.style.boxSizing = stateToRestore.bodyBoxSizing;

    // Restore original scroll coordinates immediately without smooth-scroll animation jump.
    html.style.scrollBehavior = 'auto';
    if (typeof window.scrollTo === 'function') {
      window.scrollTo(stateToRestore.scrollX, stateToRestore.scrollY);
    } else {
      html.scrollTop = stateToRestore.scrollY;
      html.scrollLeft = stateToRestore.scrollX;
    }
    html.style.scrollBehavior = stateToRestore.htmlScrollBehavior;
  };
}

export function useViewportScrollLock(active: boolean): void {
  useIsomorphicLayoutEffect(() => {
    if (!active) return;
    return acquireBodyScrollLock();
  }, [active]);
}
