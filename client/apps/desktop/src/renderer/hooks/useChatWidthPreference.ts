import { useSyncExternalStore } from 'react';

export type ChatWidthPreference = 'default' | 'standard' | 'wide';

const storageKey = 'beatrice.chat-width';
const changeEvent = 'beatrice-chat-width-changed';

function read(): ChatWidthPreference {
  const value = localStorage.getItem(storageKey);
  return value === 'standard' || value === 'wide' ? value : 'default';
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(changeEvent, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changeEvent, listener);
    window.removeEventListener('storage', listener);
  };
}

export function setChatWidthPreference(value: ChatWidthPreference): void {
  if (value === 'default') localStorage.removeItem(storageKey);
  else localStorage.setItem(storageKey, value);
  window.dispatchEvent(new Event(changeEvent));
}

export function useChatWidthPreference(): ChatWidthPreference {
  return useSyncExternalStore(subscribe, read, () => 'default');
}

export function useChatContentWidth(): number {
  const choice = useChatWidthPreference();
  return choice === 'wide' ? 1200 : choice === 'standard' ? 760 : 914;
}
