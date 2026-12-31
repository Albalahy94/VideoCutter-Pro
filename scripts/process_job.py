#!/var/www/videocutterpro/venv/bin/python
"""
VideoCutter Pro - Async AI Audio Vocal Separation Worker
Chunked automatic pipeline supporting long videos (20, 30, 60+ minutes) safely
on low-memory CPU servers without timeouts or OOM crashes.

Modes:
  fast  (4-stage, ~4x faster):
    [1] Kim_Vocal_2 (fallback: UVR-MDX-NET-Inst_HQ_3) -> direct vocal isolation
    [2] FFmpeg arnndn (RNNoise, mix=0.6)              -> removes speech-correlated shimmer/reverb
    [3] FFmpeg afftdn (dynamic spectral tracking)     -> strips stationary residual music
    [4] FFmpeg high-pass 135Hz                        -> strips sub-bass / rumble

  ultra (5-stage, max removal including drums/duff/tabla):
    [1] Kim_Vocal_2 (fallback: UVR-MDX-NET-Inst_HQ_3)
    [2] htdemucs_ft (4-stem)
    [3] FFmpeg arnndn (RNNoise, mix=0.6)
    [4] FFmpeg afftdn (dynamic spectral tracking)
    [5] FFmpeg high-pass 135Hz

Long audio (> CHUNK_SECONDS) is automatically split into fixed chunks, processed
one by one to keep RAM/disk usage low, then concatenated seamlessly back into a
single sample-accurate output file.
"""

import argparse
import fcntl
import gc
import json
import logging
import math
import os
import shutil
import subprocess
import sys
import time

# Use 2 threads for CPU speed while keeping batch_size=1 and 120s chunks for safe RAM
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("MKL_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "2")
os.environ.setdefault("TORCH_NUM_THREADS", "2")

# Ensure standard system binaries & FFmpeg are in PATH
if 'PATH' not in os.environ or not os.environ['PATH']:
    os.environ['PATH'] = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
else:
    if '/usr/bin' not in os.environ['PATH']:
        os.environ['PATH'] += ':/usr/bin:/usr/local/bin'

CHUNK_SECONDS = 120  # 2 minutes per chunk to keep peak RAM safely under OOM threshold


def update_status(job_dir, status, progress, step="", error=None, output_file=None,
                  mode=None, chunk=None, total_chunks=None):
    status_file = os.path.join(job_dir, "status.json")
    data = {
        "status": status,
        "progress": progress,
        "step": step,
        "error": error,
        "output_file": output_file,
        "pid": os.getpid(),
        "updated_at": int(time.time()),
    }
    if mode is not None:
        data["mode"] = mode
    if chunk is not None:
        data["chunk"] = chunk
    if total_chunks is not None:
        data["total_chunks"] = total_chunks
    temp_file = status_file + ".tmp"
    with open(temp_file, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(temp_file, status_file)


def get_audio_duration(file_path):
    """Return audio duration in seconds using ffprobe, or 0.0 on failure."""
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        file_path
    ]
    try:
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        if res.returncode == 0 and res.stdout.strip():
            return float(res.stdout.strip())
    except Exception as e:
        print(f"[ffprobe] Warning: could not determine duration: {e}")
    return 0.0


def extract_chunk_wav(input_path, out_wav, start_sec, duration_sec):
    """Extract a stereo 44.1kHz PCM WAV chunk from any audio container (M4A/MP3/WAV)."""
    cmd = [
        "ffmpeg", "-y",
        "-ss", f"{start_sec:.3f}",
        "-i", input_path,
        "-t", f"{duration_sec:.3f}",
        "-vn",
        "-acodec", "pcm_s16le",
        "-ar", "44100",
        "-ac", "2",
        out_wav
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return res.returncode == 0 and os.path.exists(out_wav) and os.path.getsize(out_wav) > 1000


def convert_to_wav(input_path, out_wav):
    """Convert full input audio (M4A/MP3/WAV/etc.) to stereo 44.1kHz PCM WAV."""
    cmd = [
        "ffmpeg", "-y",
        "-i", input_path,
        "-vn",
        "-acodec", "pcm_s16le",
        "-ar", "44100",
        "-ac", "2",
        out_wav
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return res.returncode == 0 and os.path.exists(out_wav) and os.path.getsize(out_wav) > 1000


def concat_wavs(wav_files, out_wav, job_dir):
    """Concatenate processed WAV chunks seamlessly via FFmpeg concat demuxer."""
    if len(wav_files) == 1:
        shutil.copyfile(wav_files[0], out_wav)
        return True

    list_path = os.path.join(job_dir, "chunks_concat.txt")
    with open(list_path, "w", encoding="utf-8") as f:
        for wf in wav_files:
            escaped = wf.replace("'", "'\\''")
            f.write(f"file '{escaped}'\n")

    cmd = [
        "ffmpeg", "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", list_path,
        "-c", "copy",
        out_wav
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        os.remove(list_path)
    except Exception:
        pass
    return res.returncode == 0 and os.path.exists(out_wav) and os.path.getsize(out_wav) > 1000


def run_separator(input_path, output_dir, model_dir, model_filename, stem_hint="vocals", extra_kwargs=None):
    """Run audio-separator with the given model. Returns path to the vocals WAV file."""
    from audio_separator.separator import Separator

    kwargs = {
        "log_level": logging.WARNING,
        "output_dir": output_dir,
        "model_file_dir": model_dir,
        "output_format": "WAV",
    }
    if extra_kwargs:
        kwargs.update(extra_kwargs)

    sep = Separator(**kwargs)
    sep.load_model(model_filename=model_filename)
    output_files = sep.separate(input_path)
    del sep
    gc.collect()

    vocals_file = None
    for f in output_files:
        full_path = os.path.join(output_dir, f) if not os.path.isabs(f) else f
        lower = os.path.basename(full_path).lower()
        if stem_hint in lower:
            vocals_file = full_path
            break

    if not vocals_file and output_files:
        f = output_files[0]
        vocals_file = os.path.join(output_dir, f) if not os.path.isabs(f) else f

    return vocals_file


def apply_rnndn_plus_afftdn(in_wav, out_wav, model_dir,
                            rnn_mix=0.6, nr=20, nf=-35, tn=1, tr=1, ad=0.7):
    """
    Two-stage FFT+RNN denoiser chain:
      Stage A: arnndn (RNNoise) — suppresses speech-correlated shimmer/reverb.
      Stage B: afftdn — dynamic spectral tracking for residual music components.
    """
    rnn_model = os.path.join(model_dir, "rnnoise", "bd.rnnn")

    if os.path.exists(rnn_model):
        af_chain = (
            f"arnndn=m={rnn_model}:mix={rnn_mix},"
            f"afftdn=nr={nr}:nf={nf}:tn={tn}:tr={tr}:ad={ad}"
        )
    else:
        print("[arnndn] RNNoise model not found, using afftdn only.")
        af_chain = f"afftdn=nr={nr}:nf={nf}:tn={tn}:tr={tr}:ad={ad}"

    cmd = [
        "ffmpeg", "-y",
        "-i", in_wav,
        "-af", af_chain,
        "-c:a", "pcm_s16le",
        "-ar", "44100",
        out_wav
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode != 0:
        print(f"[rnndn+afftdn] Warning: filter failed (rc={res.returncode}), copying input.")
        shutil.copyfile(in_wav, out_wav)


def apply_highpass_filter(in_wav, out_wav, freq=135):
    """
    Strips sub-bass / low-frequency percussion & bass resonance below `freq` Hz.
    Preserves human speech clarity while removing low-end rumble and duff thump.
    """
    cmd = [
        "ffmpeg", "-y",
        "-i", in_wav,
        "-af", f"highpass=f={freq}:poles=2",
        "-c:a", "pcm_s16le",
        "-ar", "44100",
        out_wav
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode != 0:
        shutil.copyfile(in_wav, out_wav)


def compress_to_m4a(in_wav, out_m4a, bitrate="192k"):
    """Compress WAV -> AAC M4A (~10x smaller, transparent quality at 192k)."""
    cmd = [
        "ffmpeg", "-y",
        "-i", in_wav,
        "-c:a", "aac",
        "-b:a", bitrate,
        out_m4a
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return res.returncode == 0 and os.path.exists(out_m4a) and os.path.getsize(out_m4a) > 1000


def process_single_chunk(chunk_wav, out_clean_wav, work_dir, model_dir, mode,
                         chunk_idx, total_chunks, job_dir, base_pct, span_pct):
    """Process a single WAV chunk through either 'fast' or 'ultra' pipeline."""
    prefix = f"[الجزء {chunk_idx}/{total_chunks}] " if total_chunks > 1 else ""
    pass1_dir = os.path.join(work_dir, f"c{chunk_idx}_p1")
    pass2_dir = os.path.join(work_dir, f"c{chunk_idx}_p2")
    os.makedirs(pass1_dir, exist_ok=True)
    if mode == "ultra":
        os.makedirs(pass2_dir, exist_ok=True)

    pass1_model = (
        "Kim_Vocal_2.onnx"
        if os.path.exists(os.path.join(model_dir, "Kim_Vocal_2.onnx"))
        else "UVR-MDX-NET-Inst_HQ_3.onnx"
    )

    try:
        # PASS 1 — Kim_Vocal_2 (or Inst_HQ_3 fallback)
        update_status(
            job_dir, "processing",
            int(base_pct + span_pct * 0.05),
            step=f"{prefix}جاري عزل الصوت البشري وإزالة الآلات الموسيقية...",
            mode=mode, chunk=chunk_idx, total_chunks=total_chunks
        )
        print(f"[Chunk {chunk_idx}/{total_chunks}] Pass 1 ({pass1_model}) ...")

        mdx_kwargs = {
            "mdx_params": {
                "hop_length": 1024,
                "segment_size": 256,
                "overlap": 0.25,
                "batch_size": 1,
                "enable_denoise": False,
            }
        }
        vocals_p1 = run_separator(
            input_path=chunk_wav,
            output_dir=pass1_dir,
            model_dir=model_dir,
            model_filename=pass1_model,
            stem_hint="vocals",
            extra_kwargs=mdx_kwargs,
        )
        if not vocals_p1 or not os.path.exists(vocals_p1):
            raise RuntimeError(f"فشل نموذج العزل في الجزء {chunk_idx}.")

        vocals_current = vocals_p1

        # PASS 2 — htdemucs_ft (ultra mode only — removes leftover drums/duff/bass)
        if mode == "ultra":
            update_status(
                job_dir, "processing",
                int(base_pct + span_pct * 0.45),
                step=f"{prefix}جاري تشغيل Demucs لإزالة الإيقاعات والباص المتبقي...",
                mode=mode, chunk=chunk_idx, total_chunks=total_chunks
            )
            print(f"[Chunk {chunk_idx}/{total_chunks}] Pass 2 (htdemucs_ft) ...")

            demucs_kwargs = {
                "output_single_stem": "Vocals",
                "demucs_params": {
                    "segment_size": "Default",
                    "shifts": 1,
                    "overlap": 0.25,
                    "segments_enabled": True,
                }
            }
            vocals_p2 = run_separator(
                input_path=vocals_p1,
                output_dir=pass2_dir,
                model_dir=model_dir,
                model_filename="htdemucs_ft.yaml",
                stem_hint="vocals",
                extra_kwargs=demucs_kwargs,
            )
            if vocals_p2 and os.path.exists(vocals_p2) and os.path.getsize(vocals_p2) > 1000:
                vocals_current = vocals_p2
            else:
                print(f"[Chunk {chunk_idx}/{total_chunks}] Pass 2 fallback to Pass 1 output.")

        # PASS 3 — RNNoise + afftdn (fast, eliminates speech-correlated shimmer)
        update_status(
            job_dir, "processing",
            int(base_pct + span_pct * 0.85),
            step=f"{prefix}جاري مسح بقايا الموسيقى والصدى أثناء الكلام...",
            mode=mode, chunk=chunk_idx, total_chunks=total_chunks
        )
        print(f"[Chunk {chunk_idx}/{total_chunks}] Pass 3 (RNNoise + afftdn) ...")

        denoised_wav = os.path.join(work_dir, f"c{chunk_idx}_denoised.wav")
        apply_rnndn_plus_afftdn(
            vocals_current, denoised_wav, model_dir,
            rnn_mix=0.6, nr=20, nf=-35, tn=1, tr=1, ad=0.7
        )

        # PASS 4 — High-pass 135Hz (strips sub-bass & low percussion rumble)
        update_status(
            job_dir, "processing",
            int(base_pct + span_pct * 0.94),
            step=f"{prefix}جاري تنقية الترددات المنخفضة (Bass/Rumble)...",
            mode=mode, chunk=chunk_idx, total_chunks=total_chunks
        )
        print(f"[Chunk {chunk_idx}/{total_chunks}] Pass 4 (highpass 135Hz) ...")
        apply_highpass_filter(denoised_wav, out_clean_wav, freq=135)

        if not os.path.exists(out_clean_wav) or os.path.getsize(out_clean_wav) < 1000:
            raise RuntimeError(f"فشل إنتاج الملف الصافي للجزء {chunk_idx}.")

    finally:
        # Immediately free intermediate chunk files to keep RAM/disk usage minimal
        for d in [pass1_dir, pass2_dir]:
            shutil.rmtree(d, ignore_errors=True)
        for f in [os.path.join(work_dir, f"c{chunk_idx}_denoised.wav")]:
            try:
                if os.path.exists(f):
                    os.remove(f)
            except Exception:
                pass
        gc.collect()


def main():
    parser = argparse.ArgumentParser(description="AI Separation Job Worker — Chunked Pipeline")
    parser.add_argument("--job_dir", required=True)
    parser.add_argument("--stem", default="vocals", choices=["vocals", "instrumental", "both"])
    parser.add_argument("--model", default="auto")
    parser.add_argument("--mode", default="ultra", choices=["fast", "ultra"])
    args = parser.parse_args()

    job_dir = os.path.abspath(args.job_dir)
    if not os.path.isdir(job_dir):
        print(f"Error: Job dir does not exist: {job_dir}")
        sys.exit(1)

    input_files = [f for f in os.listdir(job_dir) if f.startswith("input.")]
    if not input_files:
        update_status(job_dir, "failed", 0, error="Input audio file not found.")
        sys.exit(1)

    input_path = os.path.join(job_dir, input_files[0])
    model_dir = os.environ.get("AI_MODELS_DIR", "/var/www/videocutterpro/models")
    work_dir = os.path.join(job_dir, "chunks_work")
    os.makedirs(model_dir, exist_ok=True)
    os.makedirs(work_dir, exist_ok=True)

    mode = args.mode

    # Serialize AI jobs via file lock so concurrent requests never trigger Linux OOM killer
    lock_path = os.path.join(os.path.dirname(job_dir), ".ai_worker.lock")
    lock_fh = open(lock_path, "w")
    try:
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            update_status(
                job_dir, "processing", 5,
                step="في انتظار انتهاء مهمة عزل أخرى جارية حالياً لحماية ذاكرة السيرفر...",
                mode=mode
            )
            print("[Queue] Another AI job is running; waiting for lock ...")
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)

        duration = get_audio_duration(input_path)
        print(f"[Job] Input: {input_path}, duration={duration:.1f}s, mode={mode}")

        # Split long audio (> 5 min) into CHUNK_SECONDS chunks
        if duration > CHUNK_SECONDS + 15:
            total_chunks = int(math.ceil(duration / CHUNK_SECONDS))
        else:
            total_chunks = 1

        clean_chunk_paths = []
        progress_start = 5
        progress_end = 90
        chunk_span = (progress_end - progress_start) / total_chunks

        for idx in range(total_chunks):
            chunk_num = idx + 1
            base_pct = progress_start + idx * chunk_span
            chunk_in_wav = os.path.join(work_dir, f"c{chunk_num}_in.wav")
            chunk_clean_wav = os.path.join(work_dir, f"c{chunk_num}_clean.wav")

            if total_chunks == 1:
                ok = convert_to_wav(input_path, chunk_in_wav)
            else:
                start_sec = idx * CHUNK_SECONDS
                seg_dur = min(CHUNK_SECONDS, max(0.5, duration - start_sec))
                update_status(
                    job_dir, "processing", int(base_pct),
                    step=f"[الجزء {chunk_num}/{total_chunks}] جاري تجهيز المقطع للمعالجة...",
                    mode=mode, chunk=chunk_num, total_chunks=total_chunks
                )
                ok = extract_chunk_wav(input_path, chunk_in_wav, start_sec, seg_dur)

            if not ok:
                raise RuntimeError(f"فشل تجهيز مسار الصوت للجزء {chunk_num}/{total_chunks}.")

            process_single_chunk(
                chunk_wav=chunk_in_wav,
                out_clean_wav=chunk_clean_wav,
                work_dir=work_dir,
                model_dir=model_dir,
                mode=mode,
                chunk_idx=chunk_num,
                total_chunks=total_chunks,
                job_dir=job_dir,
                base_pct=base_pct,
                span_pct=chunk_span,
            )

            # Remove raw chunk input immediately to save disk space
            try:
                os.remove(chunk_in_wav)
            except Exception:
                pass

            clean_chunk_paths.append(chunk_clean_wav)

        # Merge all processed chunks seamlessly
        merged_wav = os.path.join(job_dir, "clean_vocals_merged.wav")
        if total_chunks > 1:
            update_status(
                job_dir, "processing", 91,
                step=f"جاري دمج الأجزاء المعزولة ({total_chunks} أجزاء) بسلاسة...",
                mode=mode, chunk=total_chunks, total_chunks=total_chunks
            )
            print(f"[Merge] Concatenating {total_chunks} chunks ...")
        if not concat_wavs(clean_chunk_paths, merged_wav, job_dir):
            raise RuntimeError("فشل دمج الأجزاء الصوتية المعزولة.")

        # Clean up chunk work directory
        shutil.rmtree(work_dir, ignore_errors=True)

        # Compress final merged WAV -> M4A 192k
        update_status(
            job_dir, "processing", 95,
            step="جاري ضغط الصوت النهائي لتسريع التنزيل...",
            mode=mode
        )
        print("[Compress] WAV -> M4A 192k ...")

        final_m4a = os.path.join(job_dir, "clean_vocals.m4a")
        if compress_to_m4a(merged_wav, final_m4a):
            print(f"[Compress] M4A: {os.path.getsize(final_m4a):,} bytes")
            try:
                os.remove(merged_wav)
            except Exception:
                pass
            final_output = final_m4a
        else:
            print("[Compress] M4A failed, using WAV fallback")
            final_output = merged_wav

        update_status(
            job_dir, "completed", 100,
            step="اكتمل عزل الصوت بالكامل! تمت إزالة الموسيقى والإيقاعات والصدى.",
            output_file=os.path.basename(final_output),
            mode=mode
        )
        print("Job completed successfully!")

    except Exception as e:
        error_msg = f"خطأ أثناء العزل: {str(e)}"
        print(f"Job failed: {error_msg}")
        update_status(job_dir, "failed", 0, error=error_msg, mode=mode)
        sys.exit(1)
    finally:
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
            lock_fh.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
