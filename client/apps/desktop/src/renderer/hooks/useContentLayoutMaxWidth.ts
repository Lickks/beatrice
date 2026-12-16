// Modified by the Beatrice project.
import { useWideChatWidth } from './useChatLayoutPreference';

/** Width for a work area inside its own pane. In Standard, use the page's existing cap. */
export function useContentLayoutMaxWidth() {
  const percent = useWideChatWidth();
  if (percent === null) return undefined;
  return `min(100%, max(42rem, ${percent}%))`;
}
