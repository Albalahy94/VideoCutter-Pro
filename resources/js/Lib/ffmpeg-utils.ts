import { FFmpeg } from '@ffmpeg/ffmpeg'
import { toBlobURL, fetchFile } from '@ffmpeg/util'
import JSZip from 'jszip'
import type { Segment, ProcessingMode, AspectRatio, TransitionType, ProjectFile, VisualFilter, Overlay, AudioPreset, VocalIsolationMode, ExportResolution, ExportFormat, ExportBitrate, ExportedResult } from '../types'
import { secondsToTime } from './time-utils'
import { transcribeVideo, convertToSRT } from './transcription-service'

let ffmpegInstance: FFmpeg | null = null
let ffmpegLoaded = false
let isMultiThreaded = false
let loadPromise: Promise<FFmpeg> | null = null

const transcriptionCache = new Map<string, any[]>();

/** Hardened version of toBlobURL that forces MIME types and avoids Vite proxying */
async function forceToBlobURL(url: string, mimeType: string): Promise<string> {
  console.log(`[FFMPEG] Force loading: ${url} as ${mimeType}`);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Fetch failed: ${response.status} ${response.statusText}`);
    const data = await response.blob();
    const blob = new Blob([data], { type: mimeType });
    return URL.createObjectURL(blob);
  } catch (err) {
    console.warn(`[FFMPEG] Failed to fetch ${url} locally. Trying direct fallback...`);
    return toBlobURL(url, mimeType);
  }
}

export async function getFFmpeg(
  onLog?: (msg: string) => void,
  onProgress?: (pct: number) => void,
  forceST = false
): Promise<FFmpeg> {
  const isIsolated = typeof window !== 'undefined' && window.crossOriginIsolated;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  console.log('[FFMPEG] getFFmpeg. isLoaded:', ffmpegLoaded, 'isIsolated:', isIsolated, 'origin:', origin, 'forceST:', forceST);
  
  if (ffmpegInstance && ffmpegLoaded) return ffmpegInstance
  if (loadPromise && !forceST) return loadPromise;
  loadPromise = (async () => {
    const canUseMT = typeof SharedArrayBuffer !== 'undefined' && isIsolated && !forceST;
    try {
      const ffmpeg = new FFmpeg()
      if (onLog) ffmpeg.on('log', ({ message }) => onLog(message))

      isMultiThreaded = canUseMT;
      
      const assetPath = canUseMT
        ? 'https://unpkg.com/@ffmpeg/core-mt@0.12.6/dist/esm'
        : 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm';

      onProgress?.(10);
      const coreURL = await toBlobURL(`${assetPath}/ffmpeg-core.js`, 'text/javascript');
      onProgress?.(30);
      const wasmURL = await toBlobURL(`${assetPath}/ffmpeg-core.wasm`, 'application/wasm');
      
      const loadConfig: any = { 
        coreURL,
        wasmURL
      };

      if (canUseMT) {
        onProgress?.(50);
        loadConfig.workerURL = await toBlobURL(`${assetPath}/ffmpeg-core.worker.js`, 'text/javascript');
      }

      await ffmpeg.load(loadConfig);
      ffmpegInstance = ffmpeg
      ffmpegLoaded = true
      if (onProgress) onProgress(100);
      return ffmpeg
    } catch (err) {
      console.error('[FFMPEG] Load error:', err);
      if (canUseMT && !forceST) {
        return getFFmpeg(onLog, onProgress, true);
      }
      loadPromise = null
      throw err
    }
  })()

  return loadPromise
}

export function resetFFmpeg() {
  ffmpegInstance = null
  ffmpegLoaded = false
}

interface VideoMetadata {
  width: number
  height: number
  duration: number
  aspectRatio: number
}

async function probeMetadata(ffmpeg: FFmpeg, inputName: string): Promise<VideoMetadata> {
  let output = ''
  const logHandler = ({ message }: { message: string }) => { output += message + '\n' }
  ffmpeg.on('log', logHandler)
  await ffmpeg.exec(['-i', inputName])
  ffmpeg.off('log', logHandler)

  const res = output.match(/Stream #.*Video:.* (\d+)x(\d+)/)
  const dur = output.match(/Duration: (\d+):(\d+):(\d+\.\d+)/)
  let w = 0, h = 0, d = 0;
  if (res) { w = parseInt(res[1]); h = parseInt(res[2]); }
  if (dur) { d = parseInt(dur[1]) * 3600 + parseInt(dur[2]) * 60 + parseFloat(dur[3]); }
  return { width: w, height: h, duration: d, aspectRatio: w / (h || 1) }
}

function getFilterString(targetRatio: number, meta: VideoMetadata): string {
  const targetWidth = targetRatio > 1 ? 1920 : 1080;
  const targetHeight = Math.round(targetWidth / targetRatio);
  const tw = Math.round(targetWidth / 10);
  const th = Math.round(targetHeight / 10);

  return `[0:v]split=2[bg][fg];` +
         `[bg]scale=${tw}:${th}:force_original_aspect_ratio=increase,crop=${tw}:${th},boxblur=2:1,scale=${targetWidth}:${targetHeight}[bg_out];` +
         `[fg]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease[fg_out];` +
         `[bg_out][fg_out]overlay=(W-w)/2:(H-h)/2,format=yuv420p[outv]`
}

import { renderCanvasSequence } from './canvas-renderer';

export function buildAudioFilter(
  videoSpeed: number,
  audioBoost: number,
  noiseReduction: boolean,
  vocalIsolation: VocalIsolationMode,
  audioPreset: AudioPreset
): string {
  let aFilter = `aresample=async=1,atempo=${videoSpeed},volume=${audioBoost},asetpts=PTS-STARTPTS`;
  if (noiseReduction) {
    aFilter = `afftdn=nf=-25,${aFilter}`;
  }

  if (vocalIsolation === 'remove_music') {
    // Server AI pipeline already runs Kim_Vocal_2 + RNNoise + afftdn + highpass=135Hz.
    // Keep only a light presence boost so residual shimmer is never amplified.
    aFilter = `equalizer=f=3000:width_type=h:width=1800:g=1.5,${aFilter}`;
  } else if (vocalIsolation === 'isolate_vocals') {
    // Music stem (already isolated cleanly by AI engine)
    aFilter = `${aFilter}`;
  }

  if (audioPreset === 'podcast') {
    aFilter = `compand=0.3|0.3:1|1:-90/-60|-60/-40|-40/-30|-20/-20:6:0:-90:0.2,${aFilter}`;
  } else if (audioPreset === 'cinema') {
    aFilter = `bass=g=5,treble=g=3,${aFilter}`;
  } else if (audioPreset === 'studio') {
    aFilter = `equalizer=f=3000:width_type=h:width=1500:g=3,compand=0.2|0.2:1|1:-70/-50|-50/-30|-20/-10:6:0:-70:0.1,${aFilter}`;
  }

  return aFilter;
}

export async function processVideo(
  projectFiles: ProjectFile[],
  segments: Segment[],
  mode: ProcessingMode,
  aspectRatio: AspectRatio,
  transition: TransitionType,
  videoSpeed: number,
  audioBoost: number,
  totalDuration: number,
  onProgress: (step: string, pct: number) => void,
  onLog: (msg: string) => void,
  includeSubtitles = false,
  visualFilter: VisualFilter = 'none',
  noiseReduction = false,
  backgroundMusic: File | null = null,
  bgMusicVolume = 0.3,
  overlays: Overlay[] = [],
  audioPreset: AudioPreset = 'normal',
  vocalIsolation: VocalIsolationMode = 'none',
  exportResolution: ExportResolution = 'original',
  exportFormat: ExportFormat = 'mp4',
  exportBitrate: ExportBitrate = 'auto'
): Promise<ExportedResult | null> {
  const outputFiles: { name: string; blob: Blob | null }[] = [];
  const subtitleFiles: { name: string; content: string }[] = [];
  const isRtl = typeof document !== 'undefined' && (document.documentElement.dir === 'rtl' || document.documentElement.lang === 'ar');

  const outputExt = exportFormat === 'webm' ? 'webm' : 'mp4';

  // Resolution mapping
  const resolutionMap: Record<ExportResolution, string> = {
    'original': '',
    '1080p': 'scale=-2:1080',
    '720p':  'scale=-2:720',
    '480p':  'scale=-2:480',
    '360p':  'scale=-2:360',
  };
  const scaleFilter = resolutionMap[exportResolution];

  // Bitrate mapping
  const bitrateMap: Record<ExportBitrate, string> = {
    'auto':   '',
    'high':   '-b:v 10M -maxrate 12M -bufsize 24M',
    'medium': '-b:v 5M  -maxrate 6M  -bufsize 12M',
    'low':    '-b:v 1.5M -maxrate 2M -bufsize 4M',
  };
  const bitrateFlags = bitrateMap[exportBitrate];

  // SMART ENGINE SELECTION Logic
  const activeEffects: string[] = [];
  if (Math.abs(videoSpeed - 1.0) > 0.01) activeEffects.push(isRtl ? 'السرعة' : 'Speed');
  if (Math.abs(audioBoost - 1.0) > 0.01) activeEffects.push(isRtl ? 'تعلية الصوت' : 'Audio Boost');
  if (aspectRatio && aspectRatio !== 'original') activeEffects.push(isRtl ? 'الأبعاد' : 'Aspect Ratio');
  
  const vTransition = String(transition || 'none').trim().toLowerCase();
  if (vTransition !== 'none' && vTransition !== '') activeEffects.push(isRtl ? 'الانتقالات' : 'Transitions');
  
  const vFilter = String(visualFilter || 'none').trim().toLowerCase();
  const validFilters = ['grayscale', 'sepia', 'vintage', 'warm', 'cool'];
  if (validFilters.includes(vFilter)) activeEffects.push(isRtl ? 'الفلتر' : 'Filter');
  
  if (noiseReduction === true) activeEffects.push(isRtl ? 'تقليل الضوضاء' : 'Noise Reduction');
  if (backgroundMusic) activeEffects.push(isRtl ? 'الموسيقى' : 'Background Music');
  if (overlays && overlays.length > 0) activeEffects.push(isRtl ? 'النصوص/العناصر' : 'Overlays');
  
  const vAudioPreset = String(audioPreset || 'normal').trim().toLowerCase();
  if (vAudioPreset !== 'normal' && vAudioPreset !== '') activeEffects.push(isRtl ? 'محسن الصوت' : 'Audio Preset');
  
  const vVocalIso = String(vocalIsolation || 'none').trim().toLowerCase();
  if (vVocalIso !== 'none' && vVocalIso !== '') activeEffects.push(isRtl ? 'عزل الصوت' : 'Vocal Isolation');
  
  const vRes = String(exportResolution || 'original').trim().toLowerCase();
  if (vRes !== 'original' && vRes !== '') activeEffects.push(isRtl ? 'الدقة' : 'Resolution');
  
  const vBitrate = String(exportBitrate || 'auto').trim().toLowerCase();
  if (vBitrate !== 'auto' && vBitrate !== '') activeEffects.push(isRtl ? 'الجودة' : 'Bitrate');
  
  const vFormat = String(exportFormat || 'mp4').trim().toLowerCase();
  if (vFormat !== 'mp4' && vFormat !== '') activeEffects.push(isRtl ? 'الصيغة' : 'Format');

  const hasEffects = activeEffects.length > 0;
  const isPureCut = !hasEffects;

  // Use Canvas ONLY if we need complex composition (Transitions, Text Overlays, etc)
  const isVocalIsoActive = vocalIsolation && vocalIsolation !== 'none';
  const useCanvas = !isVocalIsoActive && (
    (mode === 'merge' || mode === 'exclude') 
      ? (transition !== 'none' || overlays.length > 0 || visualFilter !== 'none') 
      : (overlays.length > 0)
  );

  // Helper to generate subtitles and zip them if needed
  const handleFinalDelivery = async (blobs: { name: string, blob: Blob }[]): Promise<ExportedResult> => {
    const finalSubtitleFiles: { name: string; content: string }[] = [...subtitleFiles];
    
    if (includeSubtitles && projectFiles.length > 0 && finalSubtitleFiles.length === 0) {
      try {
        const pFile = projectFiles[0];
        const fullTranscript = await getFullTranscription(pFile);
        const srt = convertToSRT(fullTranscript);
        
        const srtName = blobs.length === 1 
          ? blobs[0].name.replace(/\.[^/.]+$/, "") + ".srt"
          : "subtitles.srt";
          
        finalSubtitleFiles.push({ name: srtName, content: srt });
      } catch (e) { 
        console.error('Transcription error', e); 
        onLog(isRtl ? '⚠️ فشل إنشاء الترجمة: ' + e : '⚠️ Subtitle generation failed: ' + e);
      }
    }

    const totalCount = blobs.length + finalSubtitleFiles.length;
    let finalResult: ExportedResult;
    
    if (totalCount === 1 && blobs.length === 1) {
      const b = blobs[0].blob;
      const name = blobs[0].name;
      const url = downloadFile(b, name);
      finalResult = {
        name,
        blob: b,
        size: b.size,
        url,
        isZip: false,
        filesCount: 1,
        createdAt: Date.now()
      };
    } else if (totalCount > 1) {
      onProgress(isRtl ? 'جاري تجميع الملفات...' : 'Preparing zip...', 95);
      const zip = new JSZip();
      blobs.forEach(f => zip.file(f.name, f.blob));
      finalSubtitleFiles.forEach(s => zip.file(s.name, s.content));
      
      const content = await zip.generateAsync({ type: 'blob' }, (metadata) => {
         onProgress(isRtl ? `جاري ضغط الملفات... ${metadata.percent.toFixed(0)}%` : `Zipping... ${metadata.percent.toFixed(0)}%`, 95 + (metadata.percent * 0.05));
      });
      const zipName = `VideoCutterPro_Export_${Date.now()}.zip`;
      const url = downloadFile(content, zipName);
      finalResult = {
        name: zipName,
        blob: content,
        size: content.size,
        url,
        isZip: true,
        filesCount: totalCount,
        createdAt: Date.now()
      };
    } else {
      throw new Error('No output files generated');
    }
    onProgress(isRtl ? 'اكتمل العمل!' : 'Work complete!', 100);
    return finalResult;
  };

  const getFullTranscription = async (pFile: ProjectFile) => {
    if (transcriptionCache.has(pFile.id)) {
      return transcriptionCache.get(pFile.id)!;
    }
    onProgress(isRtl ? 'جاري استخراج الصوت للترجمة الكاملة...' : 'Extracting audio for full transcription...', 92);
    const audioFile = await extractAudio(pFile.file);
    onProgress(isRtl ? 'جاري تفريغ الفيديو بالذكاء الاصطناعي...' : 'AI Transcription of full video in progress...', 94);
    const transcript = await transcribeVideo(audioFile);
    transcriptionCache.set(pFile.id, transcript);
    return transcript;
  };

  // Background Processing Protection
  const lockId = `vcpro_processing_${Date.now()}`;
  const vFilterValue = String(visualFilter || 'none');
  const debugPrefix = hasEffects ? `[${activeEffects.join('+')} / Val:${vFilterValue}] ` : '[Fast] ';
  
  return await navigator.locks.request(lockId, async () => {
    if (useCanvas) {
      onProgress(debugPrefix + (isRtl ? 'جاري معالجة الفيديو بنظام الجودة العالية...' : 'Processing video with high quality engine...'), 5);
      try {
        if (mode === 'merge' || mode === 'exclude' || segments.length === 1) {
          const finalBlob = await renderCanvasSequence(projectFiles, segments, aspectRatio, videoSpeed, audioBoost, (msg, pct) => {
              const scaledPct = 5 + ((pct / 100) * 85);
              onProgress(msg || (isRtl ? 'جاري المعالجة (نظام الجودة)...' : 'Processing (Quality Engine)...'), Math.round(scaledPct));
           }, visualFilter, overlays);
          return await handleFinalDelivery([{ name: 'processed_video.mp4', blob: finalBlob! }]);
        } else if (mode === 'split') {
          for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            onProgress(isRtl ? `جاري معالجة المقطع ${i + 1}...` : `Processing segment ${i + 1}...`, Math.round(5 + (i / segments.length) * 90));
            
            const pFile = projectFiles.find(p => p.id === seg.fileId);
            const baseName = pFile?.file.name.split('.')[0] || 'video';
            const outName = `${baseName}_part${i + 1}.${outputExt}`;

            const segBlob = await renderCanvasSequence(projectFiles, [seg], aspectRatio, videoSpeed, audioBoost, (msg, pct) => {
               const basePct = 5 + (i / segments.length) * 85;
               const currentSegPct = (pct / 100) * (85 / segments.length);
               onProgress(msg || (isRtl ? `جاري معالجة المقطع ${i + 1}...` : `Processing segment ${i + 1}...`), Math.round(basePct + currentSegPct));
            }, visualFilter, overlays);
            
            outputFiles.push({ name: outName, blob: segBlob });
          }
          return await handleFinalDelivery(outputFiles as { name: string, blob: Blob }[]);
        }
      } catch (err) {
        console.error('[CanvasRenderError]', err);
        onProgress(isRtl ? 'فشل العرض السريع، جاري التحويل للمحرك التقليدي...' : 'Fast render failed, switching to legacy engine...', 0);
      }
    }

    const ffmpeg = await getFFmpeg();
    onProgress(isRtl ? 'جاري تحضير الملفات...' : 'Preparing files...', 5);
    
    const fileToFFName = new Map<string, string>();
    const activeFFFiles: string[] = [];
    
    for (let i = 0; i < projectFiles.length; i++) {
      const pFile = projectFiles[i];
      const rawName = `raw_${pFile.id.slice(0, 8)}.${pFile.file.name.split('.').pop()}`;
      await ffmpeg.writeFile(rawName, await fetchFile(pFile.file));
      fileToFFName.set(pFile.id, rawName);
      activeFFFiles.push(rawName);
    }

    let bgmFFName = '';
    if (backgroundMusic) {
      bgmFFName = `bgm_${Date.now()}.mp3`;
      await ffmpeg.writeFile(bgmFFName, await fetchFile(backgroundMusic));
      activeFFFiles.push(bgmFFName);
    }

    // AI Audio Separation Engine (Chunked Server Queue: long videos up to 60 min)
    if (vocalIsolation === 'remove_music') {
      // ===== GUARD: Generous safety cap — server auto-chunks audio into 5-min pieces =====
      const totalSegsDuration = segments.reduce((sum, seg) => sum + Math.max(0, seg.end - seg.start), 0);
      const MAX_AI_DURATION_SECONDS = 60 * 60; // 60 minutes max (auto-chunked on server)
      if (totalSegsDuration > MAX_AI_DURATION_SECONDS) {
        const totalMin = Math.round(totalSegsDuration / 60);
        throw new Error(
          isRtl
            ? `مجموع مدة المقاطع (${totalMin} دقيقة) يتجاوز الحد الأقصى الحالي لعزل الصوت بالذكاء الاصطناعي (60 دقيقة). يرجى تقسيم الفيديو إلى جزأين أو تقليل مدة المقاطع.`
            : `Total segments duration (${totalMin} min) exceeds the AI vocal isolation limit (max 60 min). Please split the video into two parts.`
        );
      }

      // Use 'fast' mode (Kim_Vocal_2 + RNNoise + afftdn + highpass 135Hz, ~4x faster) for long videos (>15 min)
      // and 'ultra' mode (adds htdemucs_ft 4-stem for drums/duff/bass) for shorter videos.
      const aiMode: 'fast' | 'ultra' = totalSegsDuration > 15 * 60 ? 'fast' : 'ultra';
      // =====================================================================

      const labelMsg = isRtl
        ? (totalSegsDuration > 5 * 60
            ? 'جاري تجهيز مسار الصوت وتقسيمه لمعالجة الفيديوهات الطويلة على مراحل...'
            : 'جاري تجهيز مسار الصوت ونزع الموسيقى والدفوف والطبول...')
        : 'Preparing audio & eliminating music via chunked AI pipeline...';

      onProgress(labelMsg, 8);

      const cleanedBySignature = new Map<string, string>();
      const neededFiles = projectFiles.filter(pf => segments.some(s => s.fileId === pf.id));

      for (let i = 0; i < neededFiles.length; i++) {
        const pFile = neededFiles[i];
        const rawName = fileToFFName.get(pFile.id)!;
        const fileSig = `${pFile.file.size}_${pFile.file.lastModified}_${pFile.file.name}`;

        // Reuse already-cleaned muxed video if an identical file was already processed in this export
        if (cleanedBySignature.has(fileSig)) {
          fileToFFName.set(pFile.id, cleanedBySignature.get(fileSig)!);
          onProgress(isRtl ? `تم إعادة استخدام الصوت المعزول للملف ${i + 1} تلقائياً.` : `Reusing separated audio for duplicate file ${i + 1}.`, 25);
          continue;
        }

        const m4aExtractName = `audio_ext_${i}_${Date.now()}.m4a`;
        const wavExtractName = `audio_ext_${i}_${Date.now()}.wav`;

        try {
          // Determine the maximum timestamp needed for this file's segments
          const fileSegs = segments.filter(s => s.fileId === pFile.id);
          const maxEnd = fileSegs.length > 0 ? Math.max(...fileSegs.map(s => s.end)) : 0;

          // Extract compressed M4A 192k stereo 44.1kHz (~7x smaller than WAV!)
          // 30 min = ~43MB instead of ~303MB, avoiding upload limits & browser OOM.
          onProgress(isRtl ? `جاري استخراج وضغط مسار الصوت للملف ${i + 1}...` : `Extracting compressed audio track for file ${i + 1}...`, 10);

          let uploadFileName = 'input.m4a';
          let uploadMime = 'audio/mp4';
          let extractedPath = m4aExtractName;

          const m4aArgs = (maxEnd > 0)
            ? ['-i', rawName, '-t', maxEnd.toString(), '-vn', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', m4aExtractName]
            : ['-i', rawName, '-vn', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', m4aExtractName];

          await ffmpeg.exec(m4aArgs);
          let rawAudioData: Uint8Array | null = null;
          try {
            const read = await ffmpeg.readFile(m4aExtractName);
            if (read instanceof Uint8Array && read.byteLength > 1000) {
              rawAudioData = read;
            }
          } catch {
            rawAudioData = null;
          }
          await ffmpeg.deleteFile(m4aExtractName).catch(() => {});

          // Fallback to WAV if AAC encoder failed in WASM
          if (!rawAudioData) {
            uploadFileName = 'input.wav';
            uploadMime = 'audio/wav';
            extractedPath = wavExtractName;
            const wavArgs = (maxEnd > 0)
              ? ['-i', rawName, '-t', maxEnd.toString(), '-vn', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', wavExtractName]
              : ['-i', rawName, '-vn', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', wavExtractName];
            await ffmpeg.exec(wavArgs);
            rawAudioData = (await ffmpeg.readFile(wavExtractName)) as Uint8Array;
            await ffmpeg.deleteFile(wavExtractName).catch(() => {});
          }
          void extractedPath;

          const audioBlob = new Blob([rawAudioData], { type: uploadMime });

          // 1. Resilient Upload with auto-retry up to 5 attempts
          let job_id: string | null = null;
          const maxUploadAttempts = 5;
          for (let upAttempt = 1; upAttempt <= maxUploadAttempts; upAttempt++) {
            try {
              const uploadMsg = upAttempt > 1
                ? (isRtl ? `جاري إعادة رفع مسار الصوت إلى السيرفر (محاولة ${upAttempt} من ${maxUploadAttempts})...` : `Retrying audio upload (attempt ${upAttempt} of ${maxUploadAttempts})...`)
                : (isRtl ? 'جاري رفع مسار الصوت وبدء عزل الموسيقى بالذكاء الاصطناعي...' : 'Uploading audio to background AI separation queue...');
              onProgress(uploadMsg, 12);

              const formData = new FormData();
              formData.append('audio', audioBlob, uploadFileName);
              formData.append('stem', 'vocals');
              formData.append('model', 'UVR-MDX-NET-Inst_HQ_3.onnx');
              formData.append('mode', aiMode);

              const startResp = await fetch('/api/ai/separate-audio-async', {
                method: 'POST',
                body: formData,
              });

              if (!startResp.ok) {
                throw new Error(`HTTP ${startResp.status}`);
              }

              const data = await startResp.json();
              job_id = data.job_id;
              if (job_id) break;
            } catch (upErr: any) {
              console.warn(`[Upload Attempt ${upAttempt} Failed]:`, upErr);
              if (upAttempt === maxUploadAttempts) {
                throw new Error(isRtl ? 'تعذر رفع مسار الصوت إلى السيرفر بسبب انقطاع الاتصال. يرجى التحقق من الإنترنت وإعادة المحاولة.' : 'Failed to upload audio due to network disconnection.');
              }
              onProgress(isRtl ? 'انقطع الاتصال مؤقتاً أثناء الرفع، جاري الانتظار وإعادة المحاولة تلقائياً...' : 'Temporary connection drop during upload, waiting to auto-retry...', 12);
              await new Promise(r => setTimeout(r, 3000));
            }
          }

          if (!job_id) {
            throw new Error(isRtl ? 'لم يتم استلام معرف المهمة من خادم الذكاء الاصطناعي.' : 'Invalid job ID from AI server.');
          }

          // 2. Resilient Polling: Never aborts on internet disconnection!
          // Uses inactivity timeout (20 min with zero progress) + 3h hard ceiling so long videos finish safely.
          const startTime = Date.now();
          let lastActivityTime = Date.now();
          let lastProgressValue = -1;
          let lastUpdatedAt = 0;
          const maxTotalWaitMs = 3 * 60 * 60 * 1000; // 3 hours hard ceiling
          const maxIdleMs = 20 * 60 * 1000; // 20 minutes without any progress update
          let isDone = false;
          let currentJobProgress = 5;

          while (!isDone) {
            if (Date.now() - startTime > maxTotalWaitMs) {
              throw new Error(isRtl ? 'تجاوزت معالجة الذكاء الاصطناعي الحد الزمني الأقصى.' : 'AI separation exceeded maximum time limit.');
            }
            if (Date.now() - lastActivityTime > maxIdleMs) {
              throw new Error(isRtl ? 'توقف السيرفر عن تحديث تقدم المعالجة لفترة طويلة.' : 'AI separation stalled without progress.');
            }

            await new Promise(res => setTimeout(res, 2500));

            let job: any = null;
            try {
              const statusResp = await fetch(`/api/ai/job-status/${job_id}`);
              if (statusResp.ok) {
                job = await statusResp.json();
              }
            } catch (netErr) {
              console.warn('[Network fluctuation during status poll]:', netErr);
              const exportPct = Math.round(12 + (currentJobProgress / 100) * 10);
              onProgress(isRtl 
                ? 'انقطع اتصال الإنترنت مؤقتاً، السيرفر يواصل المعالجة وجاري انتظار عودة الاتصال...' 
                : 'Temporary network loss, server continues processing. Waiting to reconnect...', 
                exportPct
              );
              await new Promise(res => setTimeout(res, 3000));
              continue;
            }

            if (!job) continue;

            if (job.status === 'completed') {
              isDone = true;
              break;
            }

            if (job.status === 'failed') {
              throw new Error(job.error || (isRtl ? 'فشلت معالجة الصوت في السيرفر.' : 'Server separation failed.'));
            }

            const newProg = job.progress ?? currentJobProgress;
            const newUpdated = job.updated_at ?? 0;
            if (newProg !== lastProgressValue || (newUpdated && newUpdated !== lastUpdatedAt)) {
              lastActivityTime = Date.now();
              lastProgressValue = newProg;
              lastUpdatedAt = newUpdated;
            }

            currentJobProgress = newProg;
            const exportPct = Math.round(12 + (currentJobProgress / 100) * 10);
            const stepText = job.step || (isRtl ? `جاري عزل الصوت ومسح الدفوف بالذكاء الاصطناعي... ${currentJobProgress}%` : `AI Separating... ${currentJobProgress}%`);
            onProgress(stepText, exportPct);
          }

          // 3. Resilient Download via Fetch + ReadableStream
          // Switched from XHR to Fetch API to avoid HTTP/2 RST_STREAM issues.
          // XHR onerror fires when the HTTP/2 stream is reset mid-transfer, even if
          // the server sent HTTP 200. Fetch ReadableStream is more resilient and allows
          // reading chunks incrementally without the XHR abort problem.
          // POST is used to bypass IDM/download managers that only intercept GET requests.
          let separatedAudioBlob: Blob | null = null;
          const maxDlAttempts = 5;
          const downloadUrl = `/api/ai/job-download/${job_id}`;

          for (let attempt = 1; attempt <= maxDlAttempts; attempt++) {
            try {
              const attemptPrefix = attempt > 1 
                ? (isRtl ? `[محاولة ${attempt} من ${maxDlAttempts}] ` : `[Attempt ${attempt}/${maxDlAttempts}] `)
                : '';

              separatedAudioBlob = await (async (): Promise<Blob> => {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 300000); // 5 min timeout

                let response: Response;
                try {
                  response = await fetch(downloadUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ request: 'stream' }),
                    signal: controller.signal,
                  });
                } catch (fetchErr: any) {
                  clearTimeout(timeoutId);
                  if (fetchErr?.name === 'AbortError') {
                    throw new Error('Audio stream transfer timed out');
                  }
                  throw new Error(`Network error during audio stream transfer: ${fetchErr?.message || ''}`);
                }

                if (!response.ok) {
                  clearTimeout(timeoutId);
                  throw new Error(`HTTP ${response.status}: ${response.statusText || 'Invalid audio stream response'}`);
                }

                // Read the response body as a ReadableStream for real-time progress
                const contentLength = response.headers.get('Content-Length');
                const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;
                const reader = response.body?.getReader();

                if (!reader) {
                  clearTimeout(timeoutId);
                  // Fallback: read entire blob at once if streaming not supported
                  const blob = await response.blob();
                  return blob;
                }

                const chunks: Uint8Array[] = [];
                let loadedBytes = 0;

                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(value);
                    loadedBytes += value.byteLength;

                    // Progress update
                    if (totalBytes > 0) {
                      const loadedMB = (loadedBytes / (1024 * 1024)).toFixed(1);
                      const totalMB = (totalBytes / (1024 * 1024)).toFixed(1);
                      const pct = Math.min(99, Math.round((loadedBytes / totalBytes) * 100));
                      const progressVal = 22 + Math.round((pct / 100) * 3);
                      const msg = isRtl
                        ? `${attemptPrefix}جاري استلام مسار الصوت النقي... ${pct}% (${loadedMB} / ${totalMB} ميجابايت)`
                        : `${attemptPrefix}Downloading clean vocal track... ${pct}% (${loadedMB} / ${totalMB} MB)`;
                      onProgress(msg, progressVal);
                    } else {
                      const loadedMB = (loadedBytes / (1024 * 1024)).toFixed(1);
                      onProgress(
                        isRtl ? `${attemptPrefix}جاري استلام مسار الصوت... (${loadedMB} ميجابايت)` : `${attemptPrefix}Downloading vocal track... (${loadedMB} MB)`,
                        22
                      );
                    }
                  }
                } finally {
                  clearTimeout(timeoutId);
                  reader.releaseLock();
                }

                // Reassemble chunks into a single Blob
                const contentType = response.headers.get('Content-Type') || 'application/octet-stream';
                return new Blob(chunks, { type: contentType });
              })();

              if (separatedAudioBlob && separatedAudioBlob.size > 1000) {
                break;
              }
            } catch (dlErr: any) {
              const errDetail = dlErr?.message || 'Network error';
              console.warn(`[Download Attempt ${attempt} Failed]:`, dlErr);
              if (attempt === maxDlAttempts) {
                throw new Error(isRtl ? `تعذر استلام مسار الصوت المعزول (${errDetail}). يرجى التحقق من سرعة الإنترنت وإعادة المحاولة.` : `Failed to download isolated audio (${errDetail}). Please check connection and retry.`);
              }
              onProgress(isRtl ? `تذبذب في الاتصال أثناء التنزيل (${errDetail})، جاري إعادة المحاولة تلقائياً [${attempt}/${maxDlAttempts}]...` : `Network hiccup during download (${errDetail}), retrying [${attempt}/${maxDlAttempts}]...`, 22);
              await new Promise(r => setTimeout(r, 3000));
            }
          }

          if (!separatedAudioBlob) {
            throw new Error(isRtl ? 'ملف الصوت المعزول فارغ أو تعذر تحميله.' : 'Isolated audio file is empty.');
          }

          const isM4a = separatedAudioBlob.type.includes('mp4') || separatedAudioBlob.type.includes('m4a');
          const ext = isM4a ? 'm4a' : 'wav';
          const cleanStemName = `stem_clean_${i}_${Date.now()}.${ext}`;
          await ffmpeg.writeFile(cleanStemName, await fetchFile(separatedAudioBlob));
          activeFFFiles.push(cleanStemName);

          // Replace audio in raw file with the clean AI stem
          const cleanMuxedName = `clean_mux_${i}_${Date.now()}.mp4`;
          onProgress(isRtl ? 'جاري دمج مسار الصوت النقي مع الفيديو...' : 'Muxing clean AI audio into video...', 23);
          await ffmpeg.exec([
            '-i', rawName,
            '-i', cleanStemName,
            '-c:v', 'copy',
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-c:a', 'aac',
            '-b:a', '192k',
            cleanMuxedName
          ]);

          fileToFFName.set(pFile.id, cleanMuxedName);
          cleanedBySignature.set(fileSig, cleanMuxedName);
          activeFFFiles.push(cleanMuxedName);
          onProgress(isRtl ? 'تم عزل الصوت ومسح الموسيقى والدف بنجاح 100%!' : 'AI separation completed successfully!', 25);
        } catch (aiErr: any) {
          console.error('[AI Separation Error]', aiErr);
          const errorMsg = aiErr?.message || (isRtl ? 'تعذر إتمام عزل الصوت بالذكاء الاصطناعي.' : 'AI Vocal Isolation failed.');
          throw new Error(errorMsg);
        }
      }
    }

    const durationToSeconds = (timeStr: string) => {
      const [h, m, s] = timeStr.split(':').map(parseFloat);
      return (h * 3600) + (m * 60) + s;
    };

    try {
      if (mode === 'split') {
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          const pFile = projectFiles.find(p => p.id === seg.fileId);
          let segDuration = seg.end - seg.start;
          if (segDuration <= 0) {
            if (pFile && pFile.duration > seg.start) {
              segDuration = pFile.duration - seg.start;
            } else {
              throw new Error(isRtl ? `مدة المقطع ${i + 1} غير صالحة (0 ثانية). يرجى التأكد من تشغيل الفيديو واختيار مدة المقطع.` : `Invalid segment ${i + 1} duration (0s).`);
            }
          }
          const inputName = fileToFFName.get(seg.fileId)!;
          const baseName = pFile?.file.name.split('.')[0] || 'video';

          const basePct = Math.round(20 + (i / segments.length) * 70);
          
          const args = [
            '-ss', seg.start.toString(), 
            '-i', inputName,
            '-t', segDuration.toString(), 
            '-fflags', '+genpts+discardcorrupt', 
            '-map_metadata', '-1'
          ];
          
          const segmentLogHandler = ({ message }: { message: string }) => {
            console.log('[FFmpeg]', message);
            const timeMatch = message.match(/time=\s*(\d{2}:\d{2}:\d{2}\.\d{2})/);
            if (timeMatch) {
              const elapsed = durationToSeconds(timeMatch[1]);
              const segPct = Math.min(99, (elapsed / segDuration) * 100);
              const totalPct = basePct + Math.round((segPct / 100) * (70 / segments.length));
              onProgress(debugPrefix + (isRtl ? `معالجة المقطع ${i + 1}... (${Math.round(segPct)}%)` : `Processing segment ${i + 1}... (${Math.round(segPct)}%)`), totalPct);
            }
          };
          ffmpeg.on('log', segmentLogHandler);
          
          if (bgmFFName) args.push('-stream_loop', '-1', '-i', bgmFFName);

          if (!hasEffects) {
            args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero', '-map_metadata', '-1');
          } else {
            // Build base video filter with aspect ratio conversion
            const isLargeFile = pFile && pFile.file.size > 300 * 1024 * 1024;
            const targetW = isLargeFile ? 720 : 1080;
            const targetH = Math.round(targetW * (16/9));
            const squareS = isLargeFile ? 720 : 1080;

            let vFilter: string;
            if (aspectRatio === 'shorts') {
              vFilter = `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=black,setpts=${1/videoSpeed}*(PTS-STARTPTS),format=yuv420p`;
            } else if (aspectRatio === 'square') {
              vFilter = `scale=${squareS}:${squareS}:force_original_aspect_ratio=decrease,pad=${squareS}:${squareS}:(ow-iw)/2:(oh-ih)/2:color=black,setpts=${1/videoSpeed}*(PTS-STARTPTS),format=yuv420p`;
            } else {
              vFilter = `scale='trunc(iw/2)*2:trunc(ih/2)*2',setpts=${1/videoSpeed}*(PTS-STARTPTS)`;
            }

            // Apply visual color filters
            if (visualFilter === 'grayscale') vFilter += `,hue=s=0`;
            if (visualFilter === 'sepia') vFilter += `,colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131`;
            if (visualFilter === 'vintage') vFilter += `,curves=vintage`;
            if (visualFilter === 'warm') vFilter += `,hue=h=5:s=1.1`;
            if (visualFilter === 'cool') vFilter += `,hue=h=-5:s=1.1`;

            const aFilter = buildAudioFilter(videoSpeed, audioBoost, noiseReduction, vocalIsolation, audioPreset);

            if (bgmFFName) {
              const complexFilter = `[0:v]${vFilter}[out_v];[0:a]${aFilter}[v_a];[1:a]volume=${bgMusicVolume}[bg_a];[v_a][bg_a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[out_a]`;
              args.push('-filter_complex', complexFilter, '-map', '[out_v]', '-map', '[out_a]');
            } else {
              args.push('-vf', vFilter, '-af', aFilter);
            }

            args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-avoid_negative_ts', 'make_zero');
            if (bitrateFlags) args.push(...bitrateFlags.split(' ').filter(Boolean));
          }

          const outName = `${baseName}_part${i + 1}.${outputExt}`;
          args.push(outName);
          
          try {
            onProgress(debugPrefix + (isRtl ? `بدء معالجة المقطع ${i + 1}...` : `Starting segment ${i + 1}...`), basePct);
            await ffmpeg.exec(args);
          } finally {
            ffmpeg.off('log', segmentLogHandler);
          }
          
          const data = await ffmpeg.readFile(outName);
          const segBlob = new Blob([data], { type: outputExt === 'webm' ? 'video/webm' : 'video/mp4' });
          await ffmpeg.deleteFile(outName).catch(() => {});

          // Generate per-segment subtitles if requested
          if (includeSubtitles && pFile) {
            try {
              onProgress(isRtl ? `جاري إعداد ترجمة المقطع ${i + 1}...` : `Preparing subtitles for segment ${i + 1}...`, Math.round(basePct + 2));
              const fullTranscript = await getFullTranscription(pFile);
              
              // Filter and offset for this specific segment
              const segTranscript = fullTranscript
                .filter((t: any) => t.start < seg.end && t.end > seg.start)
                .map((t: any) => ({
                  ...t,
                  start: Math.max(0, t.start - seg.start),
                  end: Math.min(seg.end - seg.start, t.end - seg.start)
                }))
                .filter((t: any) => t.end > t.start);

              if (segTranscript.length > 0) {
                const srt = convertToSRT(segTranscript);
                const srtName = outName.replace(/\.[^/.]+$/, '') + '.srt';
                subtitleFiles.push({ name: srtName, content: srt });
              }
            } catch (e) {
              console.error('Segment subtitle error', e);
            }
          }

          outputFiles.push({ name: outName, blob: segBlob });
        }
      }
      else if (mode === 'merge' || mode === 'exclude') {
        let finalSegments = segments;
        if (mode === 'exclude' && projectFiles.length > 0) {
          const kept = [];
          let cursor = 0;
          const activeFileId = projectFiles[0].id;
          const activeFileMeta = await probeMetadata(ffmpeg, fileToFFName.get(activeFileId)!);
          const sorted = [...segments].sort((a, b) => a.start - b.start);
          for (const s of sorted) {
            if (s.start > cursor) kept.push({ fileId: activeFileId, start: cursor, end: s.start });
            cursor = s.end;
          }
          if (cursor < activeFileMeta.duration) kept.push({ fileId: activeFileId, start: cursor, end: activeFileMeta.duration });
          finalSegments = kept as Segment[];
        }

        onProgress(isRtl ? 'جاري دمج المقاطع...' : 'Merging segments...', 50);
        const manifestLines = [];
        const aFilter = buildAudioFilter(videoSpeed, audioBoost, noiseReduction, vocalIsolation, audioPreset);

        for (let i = 0; i < finalSegments.length; i++) {
          const seg = finalSegments[i];
          const inputName = fileToFFName.get(seg.fileId)!;
          const partName = `p_${i}.ts`;
          const segDuration = seg.end - seg.start;

          if (!hasEffects) {
            await ffmpeg.exec(['-ss', seg.start.toString(), '-to', seg.end.toString(), '-i', inputName, '-c', 'copy', '-map_metadata', '-1', partName]);
          } else {
            const pArgs = [
              '-ss', seg.start.toString(),
              '-i', inputName,
              '-t', segDuration.toString(),
              '-vf', `setpts=${1/videoSpeed}*(PTS-STARTPTS)`,
              '-af', aFilter,
              '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-pix_fmt', 'yuv420p',
              '-c:a', 'aac',
              partName
            ];
            await ffmpeg.exec(pArgs);
          }
          manifestLines.push(`file ${partName}`);
          activeFFFiles.push(partName);
        }

        await ffmpeg.writeFile('list.txt', manifestLines.join('\n'));
        const outMerged = bgmFFName ? 'merged_temp.mp4' : `output.${outputExt}`;
        await ffmpeg.exec(['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', outMerged]);

        let finalOutName = `output.${outputExt}`;
        if (bgmFFName) {
          onProgress(isRtl ? 'جاري دمج الموسيقى الخلفية...' : 'Mixing background music...', 85);
          const complexFilter = `[0:a]volume=1[v_a];[1:a]volume=${bgMusicVolume}[bg_a];[v_a][bg_a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[out_a]`;
          await ffmpeg.exec([
            '-i', outMerged,
            '-stream_loop', '-1', '-i', bgmFFName,
            '-filter_complex', complexFilter,
            '-map', '0:v', '-map', '[out_a]',
            '-c:v', 'copy', '-c:a', 'aac',
            finalOutName
          ]);
          await ffmpeg.deleteFile(outMerged).catch(() => {});
        }

        const data = await ffmpeg.readFile(finalOutName);
        outputFiles.push({ 
          name: `VideoCutterPro_Merged_${Date.now()}.${outputExt}`, 
          blob: new Blob([data], { type: outputExt === 'webm' ? 'video/webm' : 'video/mp4' }) 
        });
        await ffmpeg.deleteFile(finalOutName).catch(() => {});
      }

      return await handleFinalDelivery(outputFiles as { name: string, blob: Blob }[]);
    } catch (err: any) {
      console.error('[ProcessError]', err);
      throw new Error(err.message || 'Error processing video');
    } finally {
      for (const ffName of activeFFFiles) await ffmpeg.deleteFile(ffName).catch(() => {});
      await ffmpeg.deleteFile('list.txt').catch(() => {});
      if (bgmFFName) await ffmpeg.deleteFile(bgmFFName).catch(() => {});
    }
  });
}

function downloadFile(blob: Blob, name: string): string {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Do NOT revoke immediately! Keep URL alive for re-download / preview
  return url;
}

export async function extractFrame(file: File, time: number): Promise<string> {
  const ffmpeg = await getFFmpeg();
  const inputName = 'thumb_in.' + file.name.split('.').pop();
  await ffmpeg.writeFile(inputName, await fetchFile(file));
  await ffmpeg.exec(['-ss', time.toString(), '-i', inputName, '-vframes', '1', '-q:v', '2', 'out.jpg']);
  const data = await ffmpeg.readFile('out.jpg');
  await ffmpeg.deleteFile(inputName).catch(() => {});
  return URL.createObjectURL(new Blob([data], { type: 'image/jpeg' }));
}

export async function extractAudio(file: File): Promise<File> {
  const ffmpeg = await getFFmpeg();
  const name = file.name || 'video.mp4';
  const inputName = 'audio_in.' + name.split('.').pop();
  const outputName = 'audio_out.mp3';

  await ffmpeg.writeFile(inputName, await fetchFile(file));
  await ffmpeg.exec(['-i', inputName, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', outputName]);

  const data = await ffmpeg.readFile(outputName);
  await ffmpeg.deleteFile(inputName).catch(() => {});
  await ffmpeg.deleteFile(outputName).catch(() => {});

  return new File([data], 'audio.mp3', { type: 'audio/mpeg' });
}

export async function detectSilence(
  file: File,
  duration: number,
  thresholdDB = -30,
  minSilenceDuration = 1.2,
  maxSegmentDuration = 59,
  onProgress?: (msg: string) => void
): Promise<{ start: number; end: number }[]> {
  const ffmpeg = await getFFmpeg();
  const inputName = `silence_in_${Date.now()}.${file.name.split('.').pop()}`;
  await ffmpeg.writeFile(inputName, await fetchFile(file));

  const logs: string[] = [];
  const logHandler = ({ message }: { message: string }) => {
    if (message.includes('silence_')) logs.push(message);
    if (onProgress) onProgress(message);
  };

  ffmpeg.on('log', logHandler);

  await ffmpeg.exec([
    '-i', inputName,
    '-vn',
    '-af', `silencedetect=noise=${thresholdDB}dB:d=${minSilenceDuration}`,
    '-f', 'null', '-'
  ]);

  ffmpeg.off('log', logHandler);
  await ffmpeg.deleteFile(inputName).catch(() => {});

  const segments: { start: number; end: number }[] = [];
  let lastSilenceEnd = 0;

  for (const line of logs) {
    const startMatch = line.match(/silence_start: (\d+\.?\d*)/);
    const endMatch = line.match(/silence_end: (\d+\.?\d*)/);

    if (startMatch) {
      const silenceStart = parseFloat(startMatch[1]);
      if (silenceStart > lastSilenceEnd + 0.1) {
        segments.push({ start: lastSilenceEnd, end: silenceStart });
      }
    } else if (endMatch) {
      lastSilenceEnd = parseFloat(endMatch[1]);
    }
  }

  if (lastSilenceEnd < duration - 0.5) segments.push({ start: lastSilenceEnd, end: duration });

  const validSegments = segments.filter(seg => (seg.end - seg.start) >= 1.0);
  if (validSegments.length === 0 && duration > 0) validSegments.push({ start: 0, end: duration });

  const finalSegments: { start: number; end: number }[] = [];
  for (const seg of validSegments) {
    let currentStart = seg.start;
    while (seg.end - currentStart > maxSegmentDuration) {
      finalSegments.push({ start: currentStart, end: currentStart + maxSegmentDuration });
      currentStart += maxSegmentDuration;
    }
    if (seg.end - currentStart >= 1.0) finalSegments.push({ start: currentStart, end: seg.end });
  }

  return finalSegments;
}
