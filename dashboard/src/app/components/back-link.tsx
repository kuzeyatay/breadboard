'use client';

import Link from 'next/link';
import { ChevronLeft } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { backLabelFor, consumeBackTo, resolveBackHref, subscribeToTrail } from '@/lib/nav-history';

interface Props {
  /** Where to go when this tab has no recorded previous page (deep link, reload). */
  fallbackHref: string;
  fallbackLabel: string;
  className?: string;
  iconOnly?: boolean;
  /**
   * Ignore the trail and always go to `fallbackHref`. For a page that is a
   * destination rather than a step, reached from anywhere and sitting under one
   * obvious parent. Without it, a sibling page visited from here becomes this
   * page's back target the moment the browser's own back button returns the
   * user, since that does not unwind the trail.
   */
  fixed?: boolean;
}

const DEFAULT_CLASS =
  'text-gray-500 hover:text-white transition-colors text-sm flex items-center gap-1.5 shrink-0';

/**
 * A back control that returns to the page the user actually arrived from,
 * falling back to a fixed parent when the trail cannot answer.
 */
export default function BackLink({
  fallbackHref,
  fallbackLabel,
  className,
  iconOnly = false,
  fixed = false,
}: Props) {
  const pathname = usePathname();

  // The trail is read relative to wherever we are standing, so a route change
  // has to produce a fresh snapshot even when the trail itself is unchanged.
  const getSnapshot = useCallback(
    () => (fixed ? fallbackHref : resolveBackHref(`${pathname}${window.location.search}`, fallbackHref)),
    [fallbackHref, fixed, pathname],
  );
  const getServerSnapshot = useCallback(() => fallbackHref, [fallbackHref]);

  const href = useSyncExternalStore(subscribeToTrail, getSnapshot, getServerSnapshot);
  const [pendingBack, setPendingBack] = useState<{
    pathname: string;
    href: string;
  } | null>(null);
  const renderedHref = pendingBack?.pathname === pathname ? pendingBack.href : href;
  const label =
    renderedHref === fallbackHref
      ? fallbackLabel
      : backLabelFor(renderedHref, fallbackLabel);

  return (
    <Link
      href={renderedHref}
      onNavigate={() => {
        // Consuming the trail synchronously exposes the destination's own back
        // target. Keep rendering the link that was followed until usePathname
        // confirms that this page has actually been left.
        setPendingBack({ pathname, href: renderedHref });
        consumeBackTo(renderedHref);
      }}
      className={className ?? (iconOnly ? 'browser-toolbar-button' : DEFAULT_CLASS)}
      aria-label={iconOnly ? label : undefined}
      title={iconOnly ? label : undefined}
    >
      <ChevronLeft size={16} aria-hidden="true" />
      {!iconOnly && label}
    </Link>
  );
}
