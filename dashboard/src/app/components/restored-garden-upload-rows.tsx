"use client";

import type { RestoredGardenUpload } from "./use-garden-restored-uploads";
import { loadingIconMotion } from "./loading-icon-motion";

export function RestoredGardenUploadRows({ uploads }: { uploads: RestoredGardenUpload[] }) {
  if (uploads.length === 0) return null;
  return (
    <div className="border-b border-gray-800/70 py-1" data-testid="restored-uploads">
      {uploads.map(upload => (
        <div key={upload.requestId} className="flex w-full items-center gap-2.5 px-3 py-2">
          {upload.resume ? (
            <span className="h-4 w-4 shrink-0 text-center text-amber-400" aria-hidden="true">Ⅱ</span>
          ) : upload.error ? (
            <span className="h-4 w-4 shrink-0 text-center text-red-400" aria-hidden="true">!</span>
          ) : (
            <span {...loadingIconMotion} className="h-4 w-4 shrink-0 motion-safe:animate-spin rounded-full border-2 border-gray-700 border-t-gray-400" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs text-gray-300">{upload.filename}</span>
            <span role="status" className={`block truncate text-[11px] ${upload.error ? "text-red-400" : "text-gray-500"}`}>
              {upload.resume ? "Upload interrupted. Your file is saved." : upload.error || (upload.step ? `Uploading. ${upload.step}` : "Uploading.")}
            </span>
          </span>
          {upload.resume && (
            <button type="button" onClick={upload.resume} aria-label={`Resume upload of ${upload.filename}`}
              className="shrink-0 rounded-md border border-gray-700 px-2 py-0.5 text-[11px] font-medium text-gray-200 hover:border-gray-500 hover:text-white">
              Resume
            </button>
          )}
          {upload.discard && (
            <button type="button" onClick={upload.discard} aria-label={`Discard kept upload of ${upload.filename}`}
              className="shrink-0 p-0.5 text-xs text-gray-500 hover:text-white">
              Discard
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
