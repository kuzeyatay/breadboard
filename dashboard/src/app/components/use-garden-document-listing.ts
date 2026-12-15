"use client";

import { useCallback, useEffect, useState } from "react";

export function useGardenDocumentListing<T>(clusterSlug: string, showInternalConceptGraph: boolean) {
  const [documents, setDocuments] = useState<T[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(true);

  const fetchDocuments = useCallback(async () => {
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
      const rows: T[] = Array.isArray(data.documents) ? data.documents : [];
      const paths: string[] = Array.isArray(data.folders) ? data.folders : [];
      // Avoid rerendering the workspace on every focus of an empty Garden.
      // Nonempty rows can change in place on disk, including nested reading
      // progress, so always apply a fresh listing even if the slugs match.
      setDocuments(current => !current.length && !rows.length ? current : rows);
      setFolders(current => current.length === paths.length &&
        current.every((path, i) => path === paths[i]) ? current : paths);
    } catch {
      // Keep the last successful listing until the next refresh.
    } finally {
      setLoadingDocs(false);
    }
  }, [clusterSlug, showInternalConceptGraph]);

  useEffect(() => {
    void fetchDocuments();
    const refreshUnderstanding = () => { void fetchDocuments(); };
    window.addEventListener("focus", refreshUnderstanding);
    return () => window.removeEventListener("focus", refreshUnderstanding);
  }, [fetchDocuments]);

  return { documents, setDocuments, folders, loadingDocs, fetchDocuments };
}
