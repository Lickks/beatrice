import { parseTeamProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { decodeTeamError } from '../api';
import { AttachmentImage, attachmentRef } from '../comments/attachmentImage';

/** Team media never enters xdt-file or the Solo media protocol. */
export function TeamConversationMedia({ chatId, url, kind = 'image' }: { chatId: string; url: string; kind?: string }) {
  const { t } = useTranslation('team');
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    setSrc(null); setError(null);
    if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(url) || /^https?:\/\//i.test(url)) setSrc(url);
    else if (!url.startsWith('attachment://')) {
      const ref = parseTeamProcessMediaUrl(url);
      if ((url.startsWith('team-media:') && !ref) || (ref && ref.chatId !== chatId) || (!ref && /^[a-z][a-z\d+.-]*:/i.test(url))) {
        setError(t('state.error'));
        return () => { active = false; };
      }
      void window.electronAPI.team.readConversationFile({ chatId, path: ref?.path ?? url }).then((file) => { if (active) setSrc(file.dataUrl); }, (failure) => { if (active) setError(decodeTeamError(failure).message); });
    }
    return () => { active = false; };
  }, [chatId, url]);
  if (url.startsWith('attachment://')) return <AttachmentImage src={attachmentRef(url.slice('attachment://'.length))} alt="" />;
  if (error) return <p className="text-13 text-[var(--text-tertiary)]">{error}</p>;
  if (!src) return <span className="text-13 text-[var(--text-tertiary)]">{t('state.loading')}</span>;
  if (kind === 'video') return <video controls src={src} className="max-h-96 max-w-full rounded-lg" />;
  if (kind === 'audio') return <audio controls src={src} />;
  return <><button type="button" className="self-start" onClick={() => setOpen(true)}><img src={src} alt="" className="max-h-96 max-w-full rounded-lg" /></button>{open && <ImageLightbox src={src} onClose={() => setOpen(false)} />}</>;
}
