'use client';

import { useEffect, useRef, useState, type ComponentProps, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';

/** The full-screen viewer for a picture in a chat: an image in an answer, or a found picture in a strip. */
export function ChatImageViewer({ src, alt, onClose, onError }: { src: string; alt: string; onClose: () => void; onError?: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(1);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.showModal();
    return () => {
      dialog.close();
      document.body.style.overflow = previousOverflow;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  // A portal keeps the viewer outside transformed, clipped transcript rows;
  // the native modal supplies focus trapping and makes the page underneath inert.
  return createPortal(
    <dialog
      ref={dialogRef}
      className="chat-image-viewer"
      aria-label={alt || 'Image viewer'}
      data-selection-exclude
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== 'Tab') return;
        const controls = event.currentTarget.querySelectorAll<HTMLButtonElement>('button');
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
    >
      <div className="chat-image-viewer-toolbar">
        <button type="button" onClick={() => setZoomed(value => !value)} aria-pressed={zoomed}>
          {zoomed ? 'Fit to screen' : 'Zoom in'}
        </button>
        <button type="button" onClick={onClose} aria-label="Close image viewer" autoFocus>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path strokeLinecap="round" d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <div
        className="chat-image-viewer-stage"
        data-zoomed={zoomed}
        onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={onError}
          style={{ '--chat-image-aspect-ratio': aspectRatio } as CSSProperties}
          onLoad={(event) => {
            const image = event.currentTarget;
            if (image.naturalHeight) setAspectRatio(image.naturalWidth / image.naturalHeight);
          }}
        />
      </div>
    </dialog>,
    document.body,
  );
}

interface FigureProps {
  src: string;
  alt: string;
  caption?: string;
  source?: string;
  href?: string | null;
  /** Smaller preview when a website blocks the original. */
  thumbnail?: string;
  /** Higher resolution version offered by a found picture. */
  full?: string | null;
  fit?: 'cover' | 'contain';
  width?: number;
  height?: number;
  eager?: boolean;
  onOpen?: () => void;
}

/** One presentation for Garden diagrams, found photos and Markdown image blocks. */
export function ChatFigure({
  src, alt, caption = alt, source, href, thumbnail, full, fit = 'contain', width, height, eager = false, onOpen,
}: FigureProps) {
  const [preview, setPreview] = useState(src);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [fullFailed, setFullFailed] = useState(false);
  const description = alt || caption;
  const label = description ? `Enlarge image: ${description}` : 'Enlarge image';
  const words = (
    <>
      {caption ? <span className="bb-figure-caption">{caption}</span> : null}
      {source ? <span className="bb-figure-source">{source}</span> : null}
    </>
  );
  return (
    <figure className="bb-figure" data-selection-exclude>
      {preview ? (
        <button
          type="button"
          className="bb-figure-frame bb-figure-enlarge cursor-zoom-in"
          aria-busy={!loaded}
          aria-haspopup="dialog"
          aria-label={label}
          title="Click to enlarge"
          onClick={onOpen ?? (() => setOpen(true))}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={preview}
            alt={description}
            className="chat-markdown-image max-w-full cursor-zoom-in"
            style={{ objectFit: fit }}
            width={width}
            height={height}
            loading={eager ? 'eager' : 'lazy'}
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={() => setLoaded(true)}
            onError={() => setPreview(preview === src && thumbnail && thumbnail !== src ? thumbnail : '')}
          />
        </button>
      ) : (
        <button type="button" className="bb-figure-frame" disabled={!src} onClick={() => setPreview(src)}>
          {src ? 'Retry image' : 'Image unavailable'}
        </button>
      )}
      {caption || source || href ? (
        <figcaption>
          {href ? (
            <a className="bb-figure-link" href={href} target={/^\/(?!\/)/.test(href) || href.startsWith('#') ? undefined : '_blank'}
              rel="noopener noreferrer" title={source ? `Open ${source}` : 'Open the source'}>
              {caption || source ? words : 'Open source'}
            </a>
          ) : words}
        </figcaption>
      ) : null}
      {open && preview ? (
        <ChatImageViewer src={full && !fullFailed ? full : preview} alt={description} onClose={() => setOpen(false)}
          onError={full && !fullFailed ? () => setFullFailed(true) : undefined} />
      ) : null}
    </figure>
  );
}

/** An image embedded in prose, a list or a table cannot contain block markup. */
export default function ChatMarkdownImage({ alt, src }: ComponentProps<'img'>) {
  const [open, setOpen] = useState(false);
  const imageSrc = typeof src === 'string' ? src : undefined;
  const label = alt?.trim() ? `Enlarge image: ${alt}` : 'Enlarge image';

  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        alt={alt ?? ''}
        src={imageSrc}
        className="chat-markdown-image max-w-full rounded-xl my-3"
        // Mounted messages may initially be hidden in a restored tab.
        loading="eager"
        decoding="async"
        role={imageSrc ? 'button' : undefined}
        tabIndex={imageSrc ? 0 : undefined}
        aria-label={imageSrc ? label : undefined}
        aria-haspopup={imageSrc ? 'dialog' : undefined}
        title={imageSrc ? 'Click to enlarge' : undefined}
        onClick={(event) => {
          if (!imageSrc) return;
          // Linked Markdown images should preview without following the link.
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.click();
        }}
      />
      {open && imageSrc ? <ChatImageViewer key={imageSrc} src={imageSrc} alt={alt ?? ''} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
