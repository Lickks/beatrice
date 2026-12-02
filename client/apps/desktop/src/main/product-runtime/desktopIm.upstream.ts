import { im, registerTelegramBotConfigIpc, startImOrchestrators, telegramIm } from '../im';
import { setTelegramRemoteSource } from '../device-link/telegramRemoteControl';

export { feishuIm, wechatIm, startImConnection, stopImConnection } from '../im';
export { createFeishuDesktopConfirmNotifier } from '../im/desktopConfirmNoticeWiring.js';

export function initDesktopIm(): void {
  im.registerIpc();
  registerTelegramBotConfigIpc();
  setTelegramRemoteSource(telegramIm);
  startImOrchestrators();
}
