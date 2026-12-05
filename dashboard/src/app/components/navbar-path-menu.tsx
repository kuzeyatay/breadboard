"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState, type MouseEventHandler } from "react";
import { navbarDirectory } from "@/lib/navbar-directories";
import type { PathItem } from "@/lib/navbar-path";
import styles from "./navbar-path.module.css";

type LinkProps = {
  onClick: MouseEventHandler<HTMLAnchorElement>;
  "data-navigation-progress"?: "ignore";
};

function DirectoryItems({ directory, child, linkProps }: {
  directory: ReturnType<typeof navbarDirectory>;
  child?: PathItem;
  linkProps: LinkProps;
}) {
  const load = directory?.load;
  const [loaded, setLoaded] = useState<PathItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!load) return;
    const request = new AbortController();
    load(request.signal).then(items => {
      if (!request.signal.aborted) setLoaded(items);
    }).catch(() => {
      if (!request.signal.aborted) setFailed(true);
    });
    return () => request.abort();
  }, [load, attempt]);

  const items = loaded ?? directory?.items ?? [];
  // A shared garden or an attachment may be reachable from the trail even
  // when it is outside the user's own library.
  const entries = child && !items.some(item => item.href === child.href) ? [child, ...items] : items;
  return <>
    {entries.map(item => <Menu.Item asChild key={item.href} textValue={item.label}>
      <a {...linkProps} className={styles.menuItem} href={item.href}
        aria-current={item.href === child?.href ? "location" : undefined}>{item.label}</a>
    </Menu.Item>)}
    {load && !loaded && (failed
      ? <Menu.Item className={styles.menuItem} onSelect={event => {
          event.preventDefault();
          setFailed(false);
          setAttempt(n => n + 1);
        }}>Couldn’t load locations. Retry</Menu.Item>
      : <div className={styles.menuStatus} role="status">Loading…</div>)}
    {loaded && entries.length === 0 && <div className={styles.menuStatus} role="status">{directory?.empty}</div>}
  </>;
}

export default function NavbarPathMenu({ parent, child, linkProps }: {
  parent?: PathItem;
  child?: PathItem;
  linkProps: LinkProps;
}) {
  const href = parent?.href;
  const workspace = child?.href.startsWith("/gardens/") ?? false;
  const directory = useMemo(() => navbarDirectory(href, workspace), [href, workspace]);
  if (!directory && !child) return null;
  const name = parent ? `Locations in ${parent.label}` : "Breadboard locations";
  return <Menu.Root modal={false}>
    <Menu.Trigger asChild>
      <button type="button" className={styles.menuTrigger} aria-label={name} title={name}>
        {!parent && <span className={styles.brand}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
            <rect x="2" y="4" width="20" height="16" rx="3" strokeWidth="1.6" />
            <path d="M5 12h14" strokeWidth="1.4" />
            <path d="M6 8.5h12m-12 7h12" strokeWidth="1.8" strokeLinecap="round" strokeDasharray="2 3" />
          </svg>
          Breadboard
        </span>}
        <span className={styles.arrowBox}><ChevronRight className={styles.chevron} aria-hidden="true" /></span>
      </button>
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content aria-label={name} className={styles.menu} align="start"
        sideOffset={9} collisionPadding={8}>
        <DirectoryItems directory={directory} child={child} linkProps={linkProps} />
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}
