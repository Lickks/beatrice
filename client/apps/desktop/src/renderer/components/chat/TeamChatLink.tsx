import { useNavigate } from 'react-router-dom';
import { activateInlineLinkFromKeyboard } from './linkInteraction';

export const TEAM_CHAT_LINK_SOURCE = 'beatrice://team/[\\w-]{1,128}/chat/[\\w-]{1,128}(?:\\?message=(?:[\\w:.-]|%[0-9A-Fa-f]{2}){1,3072})?';
export function teamChatLinkRoute(href: string): string | null {
  if (/[\r\n]/.test(href)) return null;
  const match = /^beatrice:\/\/team\/([\w-]{1,128})\/chat\/([\w-]{1,128})(?:\?message=((?:[\w:.-]|%[0-9A-Fa-f]{2}){1,3072}))?$/.exec(href);
  if (!match) return null;
  let clientId: string | undefined;
  try { clientId = match[3] === undefined ? undefined : decodeURIComponent(match[3]); } catch { return null; }
  if (clientId !== undefined && (/[\r\n]/.test(clientId) || !/^[\w:.-]{1,1024}$/.test(clientId))) return null;
  return `/team/${match[1]}/chat?session=${match[2]}${clientId ? `&message=${encodeURIComponent(clientId)}` : ''}`;
}
export function TeamChatLink({ href, children }: { href: string; children: React.ReactNode }) {
  const navigate = useNavigate();
  const route = teamChatLinkRoute(href);
  if (!route) return <span>{children}</span>;
  return <a href={href} className="text-[var(--text-link)] underline underline-offset-2" onKeyDown={activateInlineLinkFromKeyboard} onClick={(event) => { event.preventDefault(); navigate(route); }}>{children}</a>;
}
