/**
 * 数字员工头像：`icon:<名>` 是预设头像（`assets/avatars/<名>.webp`），`data:image/...` 是上传的图片；
 * 没设时按名字从预设里取一张，同前缀的名字（acc-ux-…）也长得不一样。
 * 新建表单一打开就随机定一个预设，预览的就是最后保存的。
 */

/** 预设头像：key（文件名去掉后缀）→ 图片地址 */
export const AVATAR_PRESETS: Record<string, string> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../../../assets/avatars/*.webp', { eager: true, query: '?url', import: 'default' }),
  ).map(([path, url]) => [path.split('/').pop()!.replace(/\.webp$/, ''), url]),
);

const PRESET_KEYS = Object.keys(AVATAR_PRESETS);

/** 新建时默认的头像：随机一个预设 */
export function randomAvatar(): string {
  return `icon:${PRESET_KEYS[Math.floor(Math.random() * PRESET_KEYS.length)]}`;
}

/** 没设头像时按名字取的预设 key（整串名字参与，前缀相同也会散开）。 */
export function avatarFallback(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return PRESET_KEYS[h % PRESET_KEYS.length];
}

export function EmployeeAvatar({ avatar, name, size = 28 }: { avatar: string; name: string; size?: number }) {
  const cls = 'shrink-0 rounded-md object-cover';
  if (avatar.startsWith('data:image/')) {
    return <img src={avatar} alt="" className={cls} style={{ width: size, height: size }} />;
  }
  const presetKey = avatar.startsWith('icon:') && AVATAR_PRESETS[avatar.slice(5)] ? avatar.slice(5) : undefined;
  const key = presetKey ?? avatarFallback(name);
  return (
    <img
      src={AVATAR_PRESETS[key]}
      alt=""
      className={cls}
      style={{ width: size, height: size }}
      data-avatar-fallback={presetKey ? undefined : key}
    />
  );
}
