/**
 * 头像编辑入口（数字员工、小队、个人资料共用，照 Multica AvatarUploadControl）：头像本身就是按钮，点开弹层。
 *
 * - 弹层顶部是大预览：鼠标停在（或键盘移到）哪张预设上就预览哪张，点击才选中，所以挑之前能看清。
 * - 头像库只给数字员工（`library`），按系列分页签；库里的图按方形构图画，配不了人的圆形头像。
 * - 「上传图片」默认在这里裁剪（取景框和头像同形）后交出 data URL；个人资料传 `onPickFile` 走主进程的选择和上传。
 */
import { Camera, ImagePlus, RotateCcw } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { Avatar, AVATAR_SIZE_PX, AvatarFace, avatarRadius, type AvatarKind, type AvatarSize } from './Avatar';
import { AvatarCropDialog } from './AvatarCropDialog';
import { AVATAR_PRESETS, AVATAR_SERIES, presetLabel, presetOf, presetValue, type AvatarPreset } from './library';

const PREVIEW_PX = 88;
const CELL_PX = 40;

export function AvatarControl({
  kind,
  name,
  value,
  onChange,
  library,
  onPickFile,
  onReset,
  size = '2xl',
  disabled,
  ariaLabel,
}: {
  kind: AvatarKind;
  name: string;
  value: string;
  /** 选中预设（`preset:…`）或裁剪完的图（data URL） */
  onChange?: (value: string) => void;
  /** 显示头像库（只给数字员工） */
  library?: boolean;
  /** 自己处理「上传图片」（个人资料：主进程选文件并上传），给了就不在这里裁剪 */
  onPickFile?: () => void;
  /** 「恢复默认」；有值时才出现 */
  onReset?: () => void;
  size?: AvatarSize;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const { t } = useTranslation('team');
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<AvatarPreset | null>(null);
  const [series, setSeries] = useState(AVATAR_SERIES[0]);
  const [cropping, setCropping] = useState<File | null>(null);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const current = presetOf(value);
  const shown = hover ?? current;
  const radius = avatarRadius(kind, AVATAR_SIZE_PX[size]);
  const cellRadius = avatarRadius(kind, CELL_PX);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setHover(null);
      setSeries(current?.series ?? AVATAR_SERIES[0]);
    }
  };
  const upload = () => {
    setOpen(false);
    setError('');
    if (onPickFile) onPickFile();
    else fileRef.current?.click();
  };
  const pick = (preset: AvatarPreset) => {
    onChange?.(presetValue(preset));
    setOpen(false);
  };

  return (
    <div className="flex flex-col items-start gap-1">
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={ariaLabel ?? t('avatar.change')}
            data-avatar-control
            className="group relative shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-primary)] disabled:cursor-default"
            style={{ borderRadius: radius }}
          >
            <Avatar kind={kind} name={name} avatar={value} size={size} />
            {!disabled && (
              <span
                aria-hidden
                className="absolute inset-0 flex items-center justify-center bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                style={{ borderRadius: radius }}
              >
                <Camera size={Math.round(AVATAR_SIZE_PX[size] * 0.32)} strokeWidth={1.8} />
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="z-[10001] w-[312px] p-0" data-avatar-popover>
          <div className="flex items-center gap-3 p-3">
            <AvatarFace kind={kind} name={name} avatar={hover ? presetValue(hover) : value} px={PREVIEW_PX} />
            <div className="min-w-0" data-avatar-preview>
              <p className="truncate text-14 font-medium text-[var(--text-primary)]">
                {shown ? presetLabel(shown) : t('avatar.current')}
              </p>
              {shown && (
                <p className="truncate text-12 text-[var(--text-tertiary)]">{t(`avatar.series.${shown.series}`)}</p>
              )}
            </div>
          </div>
          {library && (
            <div className="border-t border-[var(--border-default)]">
              <div role="tablist" aria-label={t('avatar.library')} className="flex gap-1 px-3 pt-2">
                {AVATAR_SERIES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="tab"
                    aria-selected={series === s}
                    onClick={() => setSeries(s)}
                    className={cn(
                      'rounded-md px-2 py-1 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                      series === s && 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]',
                    )}
                  >
                    {t(`avatar.series.${s}`)}
                  </button>
                ))}
              </div>
              <div role="tabpanel" className="grid grid-cols-6 gap-1.5 p-3" onMouseLeave={() => setHover(null)}>
                {AVATAR_PRESETS.filter((p) => p.series === series).map((p) => {
                  const selected = value === presetValue(p);
                  return (
                    <button
                      key={p.key}
                      type="button"
                      aria-label={presetLabel(p)}
                      aria-pressed={selected}
                      onMouseEnter={() => setHover(p)}
                      onFocus={() => setHover(p)}
                      onBlur={() => setHover(null)}
                      onClick={() => pick(p)}
                      className={cn(
                        'outline-none ring-offset-2 ring-offset-[var(--surface-elevated)] focus-visible:ring-2 focus-visible:ring-[var(--text-secondary)]',
                        selected && 'ring-2 ring-[var(--text-primary)]',
                      )}
                      style={{ borderRadius: cellRadius }}
                    >
                      <AvatarFace kind={kind} name="" avatar={presetValue(p)} px={CELL_PX} />
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="border-t border-[var(--border-default)] p-1.5">
            <button
              type="button"
              onClick={upload}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              <ImagePlus size={15} className="shrink-0 text-[var(--text-secondary)]" />
              {t('avatar.upload')}
            </button>
            {onReset && value && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onReset();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <RotateCcw size={15} className="shrink-0 text-[var(--text-secondary)]" />
                {t('avatar.reset')}
              </button>
            )}
          </div>
        </PopoverContent>
      </Popover>
      {!onPickFile && (
        <>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            data-testid="avatar-file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (!file.type.startsWith('image/')) return setError(t('avatar.notImage'));
              setCropping(file);
            }}
          />
          <AvatarCropDialog
            kind={kind}
            file={cropping}
            onCancel={() => setCropping(null)}
            onConfirm={(dataUrl) => {
              setCropping(null);
              onChange?.(dataUrl);
            }}
          />
        </>
      )}
      {error && <span className="text-12 text-[var(--error-fg)]">{error}</span>}
    </div>
  );
}
