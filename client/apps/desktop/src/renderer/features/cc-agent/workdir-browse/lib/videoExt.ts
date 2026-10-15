/** Chromium 能原生播放的视频容器;其余视频格式走占位卡交系统播放器。 */
export function isPlayableVideoPath(filePath: string): boolean {
  return /\.(mp4|m4v|mov|webm)$/i.test(filePath);
}
