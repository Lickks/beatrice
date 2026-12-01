import { useEffect, useState, type ReactNode } from 'react';

import { teamApi } from '../../api';
import { useImageVisibility } from '../attachmentMedia';

// Limit full-video downloads and decoders, even when many cards enter the viewport together.
const pending = [Promise.resolve(), Promise.resolve()];
let nextLane = 0;

function captureFirstFrame(blob: Blob, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const url = URL.createObjectURL(blob);
    const abort = () => finish(() => reject(signal.reason));
    function finish(complete: () => void) {
      signal.removeEventListener('abort', abort);
      video.onloadeddata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      complete();
    }
    video.preload = 'auto';
    video.muted = true;
    video.onloadeddata = () => {
      try {
        if (!video.videoWidth || !video.videoHeight) throw new Error('Video has no frame');
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas unavailable');
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = canvas.toDataURL('image/webp');
        finish(() => resolve(frame));
      } catch (error) {
        finish(() => reject(error));
      }
    };
    video.onerror = () => finish(() => reject(new Error('Video could not be decoded')));
    signal.addEventListener('abort', abort, { once: true });
    video.src = url;
  });
}

export function VideoFirstFrame({ blobId, contentType, fallback }: {
  blobId: string; contentType: string; fallback: ReactNode;
}) {
  const { ref, visible } = useImageVisibility();
  const [frame, setFrame] = useState<string>();
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    const lane = nextLane;
    nextLane = (nextLane + 1) % pending.length;
    pending[lane] = pending[lane].then(async () => {
      if (signal.aborted) return;
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const bytes = await teamApi.readBlob(blobId, signal);
        const type = contentType?.split(';', 1)[0].trim();
        const poster = await captureFirstFrame(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }), signal);
        if (!signal.aborted) setFrame(poster);
      } catch {
        // Keep the file-type icon when fetching or decoding a poster fails.
      } finally {
        clearTimeout(timeout);
      }
    });
    return () => controller.abort();
  }, [blobId, contentType, visible]);

  return (
    <span ref={ref} className="pointer-events-none absolute inset-0 flex items-center justify-center">
      {frame ? <img alt="" data-deliverable-video-frame src={frame} className="size-full object-cover" /> : fallback}
    </span>
  );
}
