import { createContext, useContext, type ReactNode } from 'react';
import type { ChatQuote } from '@/lib/chatQuotes';

/** Backend-owned operations. An absent callback is an unavailable capability. */
export interface ConversationMessageActions {
  copyLinkText?: string;
  addToChat?: () => void;
  fork?: () => Promise<void>;
  rewind?: () => Promise<void>;
  edit?: (text: string) => Promise<void>;
  beginEdit?: () => void;
  delete?: () => Promise<void>;
}

export interface ConversationMessageBackend {
  shareScope: string;
  actions: (clientId: string) => ConversationMessageActions;
  quote: (quote: ChatQuote) => void;
  renderAssistantPrefix?: (clientId: string) => ReactNode;
  renderUserPrefix?: (clientId: string) => ReactNode;
  renderAttachments?: (clientId: string) => ReactNode;
  renderFailure?: (clientId: string) => ReactNode;
  transformMarkdown?: (content: string) => string;
  renderLink?: (href: string, children: ReactNode) => ReactNode;
  renderImage?: (src: string, alt: string) => ReactNode;
}

const Context = createContext<ConversationMessageBackend | null>(null);
export const ConversationMessageBackendProvider = Context.Provider;
export function useConversationMessageBackend() { return useContext(Context); }
