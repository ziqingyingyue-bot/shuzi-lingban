// 語音發送共享庫 —— 薄轉發層（唯一實現在 voice-core.js）。
//
// 為什麼保留這個文件：src/bridge.js 與若干測試都 import 它。讓各模塊**共用同一份**
// 音頻解析與 ffprobe 探測邏輯，避免"兩份實現各自演化"——那正是行為漂移的高發區。
// 獨立工具（上級 voice-tool/ 裡的 voice-gui.mjs 與 voice-cli.mjs）經
// `../qq-bridge/src/voice-core.js` 引同一份實現，同樣不復制代碼。
export {
  AUDIO_EXTS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_SECONDS,
  isAudioFile,
  formatBytes,
  formatDuration,
  listAudioFiles,
  resolveAudioSource,
  safeJoinLibrary,
  probeAudio,
  inspectAudio,
  describeAudio,
  parseTargetKey,
  sanitizeUploadName,
  uniqueLibraryPath,
  VOLUME_MIN,
  VOLUME_MAX,
  LOUDNESS_TARGETS,
  resolveAudioProcessing,
  resolveFfmpeg,
  processAudioVolume,
  cleanupTemp
} from './voice-core.js';