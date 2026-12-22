"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { sameJsonValue } from "../../lib/same-json-value";

// A slug or a file timestamp alone misses link counts, nested reading
// progress and other independently changing fields.
function reuseRows<T>(current: T[], next: T[]): T[] {
  let changed: T[] | undefined;
  for (let i = 0; i < next.length; i++) {
    if (sameJsonValue(current[i], next[i])) {
      changed?.push(current[i]);
    } else {
      changed ??= current.slice(0, i);
      changed.push(next[i]);
    }
  }
  return changed ?? (current.length === next.length ? current : current.slice(0, next.length));
}

export function useGardenDocumentListing<T>(clusterSlug: string, showInternalConceptGraph: boolean) {
  const [documents, setDocuments] = useState<T[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const request = useRef(0);

  const fetchDocuments = useCallback(async () => {
    const id = ++request.current;
    try {
      const params = new URLSearchParams({ clusterSlug });
      if (showInternalConceptGraph) params.set("includeInternalConcepts", "1");
      // The document/folder listing is derived live from the filesystem and
      // changes whenever a folder or note is added, moved, or removed. Never let
      // the browser serve a cached response, or newly created folders and pages
      // (and folders synced in from disk) stay invisible until a hard refresh.
      const res = await fetch(`/api/documents?${params.toString()}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = await res.json();
      if (id !== request.current) return;
      const rows: T[] = Array.isArray(data.documents) ? data.documents : [];
      const paths: string[] = Array.isArray(data.folders) ? data.folders : [];
      setDocuments(current => reuseRows(current, rows));
      setFolders(current => current.length === paths.length &&
        current.every((path, i) => path === paths[i]) ? current : paths);
    } catch {
      // Keep the last successful listing until the next refresh.
    } finally {
      if (id === request.current) setLoadingDocs(false);
    }
  }, [clusterSlug, showInternalConceptGraph]);

  useEffect(() => {
    void fetchDocuments();
    const refreshUnderstanding = () => { void fetchDocuments(); };
    window.addEventListener("focus", refreshUnderstanding);
    return () => {
      request.current++;
      window.removeEventListener("focus", refreshUnderstanding);
    };
  }, [fetchDocuments]);

  return { documents, setDocuments, folders, loadingDocs, fetchDocuments };
}
