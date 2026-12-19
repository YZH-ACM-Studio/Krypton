import { useEffect, useState } from 'react';

export const BREAKPOINTS = Object.freeze({
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
  '3xl': 1920,
} as const);

function matchMediaOf(query: string): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }
  return window.matchMedia(query);
}

export function useMediaQuery(query: string, fallback = false): boolean {
  const [matches, setMatches] = useState(() => matchMediaOf(query)?.matches ?? fallback);

  useEffect(() => {
    const media = matchMediaOf(query);
    if (!media) {
      setMatches(fallback);
      return undefined;
    }
    const onChange = (event: MediaQueryListEvent) => {
      setMatches(event.matches);
    };
    setMatches(media.matches);
    media.addEventListener('change', onChange);
    return () => {
      media.removeEventListener('change', onChange);
    };
  }, [fallback, query]);

  return matches;
}

export function useBreakpoint(bp: keyof typeof BREAKPOINTS, fallback = false): boolean {
  return useMediaQuery(`(min-width: ${BREAKPOINTS[bp]}px)`, fallback);
}
