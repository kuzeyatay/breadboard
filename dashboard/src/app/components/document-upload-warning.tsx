"use client";

import * as Tooltip from "@radix-ui/react-tooltip";
import { memo } from "react";

export const DocumentUploadWarning = memo(function DocumentUploadWarning({ message }: { message: string }) {
  return (
    <Tooltip.Provider delayDuration={300} skipDelayDuration={0}>
      <Tooltip.Root>
        <Tooltip.Trigger
          type="button"
          aria-label="Upload warning"
          className="ml-1 inline-flex size-3.5 cursor-help items-center justify-center rounded-full border border-amber-400/60 bg-amber-950 text-[10px] font-bold leading-none text-amber-400 focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          !
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            sideOffset={5}
            collisionPadding={8}
            className="z-[65] max-w-60 rounded-md border border-gray-800 bg-gray-900 px-2.5 py-1.5 text-xs text-gray-200 shadow-md"
          >
            {message}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
});
