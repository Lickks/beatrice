import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { decodeTeamError } from '../api';

export function useAttachmentDownload() {
  const { t } = useTranslation('teamIssues');
  const pending = useRef(false);
  const [downloading, setDownloading] = useState(false);

  async function download(save: () => Promise<boolean>) {
    if (pending.current) return;
    pending.current = true;
    setDownloading(true);
    try {
      if (await save()) toast.success(t('attachment.downloaded'));
    } catch (error) {
      toast.error(decodeTeamError(error).message);
    } finally {
      pending.current = false;
      setDownloading(false);
    }
  }

  return { downloading, download };
}
