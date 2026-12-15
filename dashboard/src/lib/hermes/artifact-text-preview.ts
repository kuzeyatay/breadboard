// Every Garden imports the artifact viewer, even for an empty conversation.
// Keep the schema graphs out of its initial module graph. Only load the
// requested parser, in parallel with the existing authenticated preview read.
export async function loadStoredArtifactParser(renderer: string) {
  switch (renderer) {
    case "hardware-blueprint":
      return { renderer, parse: (await import("../hardware/schemas.ts")).parseStoredDesign } as const;
    case "parametric-cad":
      return { renderer, parse: (await import("../cad/schemas.ts")).parseStoredCadArtifact } as const;
    case "vimax-production":
      return { renderer, parse: (await import("../vimax/schemas.ts")).parseStoredProduction } as const;
    case "vox-director-production":
      return { renderer, parse: (await import("../vox-director/schemas.ts")).parseStoredProduction } as const;
    case "socials-manager-post":
      return { renderer, parse: (await import("../socials-manager/post-artifact.ts")).parseStoredSocialsPost } as const;
    default:
      return null;
  }
}

// An import cannot be cancelled. Stop waiting on it when its preview is
// closed so Promise.all can release a finished body even if the chunk stalls.
function parserForRead(renderer: string, signal: AbortSignal) {
  const pending = loadStoredArtifactParser(renderer);
  return new Promise<Awaited<typeof pending>>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function readArtifactTextPreview(url: string, renderer: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const [text, parser] = await Promise.all([
    fetch(url, { signal }).then(response => {
      if (!response.ok) throw new Error("Preview unavailable");
      return response.text();
    }),
    parserForRead(renderer, signal),
  ]);
  // Module loading can't be cancelled. A late chunk must never publish an
  // earlier document, even if its response completed before cancellation.
  signal.throwIfAborted();
  return { url, renderer, text, parser };
}

export type ArtifactTextPreview = Awaited<ReturnType<typeof readArtifactTextPreview>>
  | { url: string; renderer: string; text: null; parser: null };
