#!/var/www/videocutterpro/venv/bin/python
"""
VideoCutter Pro - Async Video Downloader & URL Importer Worker
Supports:
  - 1800+ platforms via yt-dlp (YouTube, TikTok, Facebook, Instagram, X, etc.)
  - Optional cookies.txt for login/age-restricted videos the user owns
  - Alternate YouTube player_client fallback when default extraction fails
  - Optional --referer header for embedded HLS (.m3u8) / direct MP4 streams
  - Direct FFmpeg fallback for .m3u8 / .mp4 / .webm URLs when yt-dlp cannot extract them
  - Automatic H.264/AAC web compatibility check & exact ffprobe duration
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time

# Ensure system paths & FFmpeg/ffprobe are in PATH
if 'PATH' not in os.environ or not os.environ['PATH']:
    os.environ['PATH'] = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
else:
    if '/usr/bin' not in os.environ['PATH']:
        os.environ['PATH'] += ':/usr/bin:/usr/local/bin'

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

last_update_time = 0


def sanitize_filename(name):
    name = re.sub(r'[\\/*?:"<>|]', "", name)
    return name.strip()[:100]


def get_cookies_file():
    env_path = os.environ.get("YTDLP_COOKIES_FILE", "").strip()
    if env_path and os.path.isfile(env_path) and os.path.getsize(env_path) > 0:
        return env_path
    default_path = "/var/www/videocutterpro/storage/app/ytdlp_cookies.txt"
    if os.path.isfile(default_path) and os.path.getsize(default_path) > 0:
        return default_path
    return None


def update_status(job_dir, status, progress, step="", error=None, output_file=None,
                  title=None, duration=None, file_size=None, speed=None, eta=None):
    global last_update_time
    now = time.time()
    if status not in ("completed", "failed") and progress not in (5, 10, 95, 100) and (now - last_update_time < 0.8):
        return

    last_update_time = now
    status_file = os.path.join(job_dir, "status.json")

    existing = {}
    if os.path.exists(status_file):
        try:
            with open(status_file, "r", encoding="utf-8") as rf:
                existing = json.load(rf)
        except Exception:
            pass

    data = {
        "status": status,
        "progress": progress,
        "step": step or existing.get("step", ""),
        "error": error,
        "output_file": output_file or existing.get("output_file"),
        "title": title or existing.get("title"),
        "duration": duration if (duration is not None and duration > 0) else existing.get("duration", 0),
        "file_size": file_size or existing.get("file_size"),
        "speed": speed or existing.get("speed"),
        "eta": eta or existing.get("eta"),
        "pid": os.getpid(),
        "updated_at": int(now)
    }

    temp_file = status_file + ".tmp"
    with open(temp_file, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(temp_file, status_file)


def get_file_metadata(file_path):
    """Extract exact duration and video codec via ffprobe."""
    duration = 0.0
    vcodec = "unknown"
    try:
        dur_cmd = [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            file_path
        ]
        res = subprocess.run(dur_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15)
        if res.returncode == 0 and res.stdout.strip():
            duration = float(res.stdout.strip())
    except Exception as e:
        print(f"ffprobe duration error: {e}")

    try:
        codec_cmd = [
            "ffprobe", "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=codec_name",
            "-of", "default=noprint_wrappers=1:nokey=1",
            file_path
        ]
        res = subprocess.run(codec_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15)
        if res.returncode == 0 and res.stdout.strip():
            vcodec = res.stdout.strip().lower()
    except Exception as e:
        print(f"ffprobe codec error: {e}")

    return duration, vcodec


def ensure_web_compatible_h264(in_file, job_dir):
    """Convert non-H.264 video (VP9/AV1/HEVC) to web-standard H.264+AAC MP4."""
    duration, vcodec = get_file_metadata(in_file)
    print(f"Source file info: Codec={vcodec}, Duration={duration}s")

    if vcodec in ("h264", "avc", "avc1") or in_file.endswith(".m4a"):
        return in_file, duration

    print(f"Transcoding {vcodec} to web-standard H.264...")
    update_status(
        job_dir,
        status="processing",
        progress=95,
        step="جاري تهيئة ترميز الفيديو ليتوافق 100% مع المتصفح (H.264)..."
    )

    out_h264 = os.path.join(job_dir, "web_compat_" + os.path.basename(in_file))
    transcode_cmd = [
        "ffmpeg", "-y",
        "-i", in_file,
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "22",
        "-c:a", "aac",
        "-b:a", "192k",
        "-movflags", "+faststart",
        out_h264
    ]

    res = subprocess.run(transcode_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode == 0 and os.path.exists(out_h264) and os.path.getsize(out_h264) > 1000:
        os.remove(in_file)
        os.rename(out_h264, in_file)
        duration, _ = get_file_metadata(in_file)
        print("Transcoding completed successfully!")
    else:
        print(f"Transcoding failed (code {res.returncode}), using original.")

    return in_file, duration


def make_progress_hook(job_dir):
    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            downloaded = d.get("downloaded_bytes") or 0
            speed_str = d.get("_speed_str", "").strip()
            eta_str = d.get("_eta_str", "").strip()

            if total > 0:
                pct = int((downloaded / total) * 75) + 15
                step = f"جاري تحميل الفيديو... {pct}% ({speed_str} - متبقي {eta_str})"
            else:
                pct = min(85, 20 + int(downloaded / (1024 * 1024)))
                step = f"جاري تحميل الفيديو... ({speed_str})"

            update_status(
                job_dir,
                status="downloading",
                progress=pct,
                step=step,
                speed=speed_str,
                eta=eta_str,
                file_size=downloaded
            )
        elif d.get("status") == "finished":
            update_status(
                job_dir,
                status="processing",
                progress=92,
                step="اكتمل التحميل، جاري فحص وتنسيق ملف الفيديو للمحرر..."
            )
    return hook


def is_direct_stream_url(url):
    lower = url.lower().split("?")[0]
    return any(lower.endswith(ext) for ext in (".m3u8", ".mp4", ".webm", ".mov", ".mkv", ".m4a", ".mp3"))


def download_via_ffmpeg(url, out_path, referer=None, audio_only=False):
    """Fallback direct downloader using FFmpeg for HLS (.m3u8) and direct MP4/WebM links."""
    headers = f"User-Agent: {DEFAULT_UA}\r\n"
    if referer:
        headers += f"Referer: {referer}\r\n"

    cmd = ["ffmpeg", "-y", "-headers", headers, "-i", url]
    if audio_only:
        cmd += ["-vn", "-c:a", "aac", "-b:a", "192k", out_path]
    else:
        cmd += ["-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", out_path]

    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=1800)
    if res.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 1000:
        return True

    # Retry without aac_adtstoasc (in case stream isn't MPEG-TS AAC)
    if not audio_only:
        cmd_retry = ["ffmpeg", "-y", "-headers", headers, "-i", url, "-c", "copy", "-movflags", "+faststart", out_path]
        res2 = subprocess.run(cmd_retry, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=1800)
        return res2.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 1000

    return False


def classify_error(err_str):
    low = err_str.lower()
    if "drm" in low or "widevine" in low or "protected" in low:
        return "هذا الفيديو محمي بنظام DRM ولا يمكن تحميله. يرجى رفع الملف من جهازك مباشرة."
    if "private video" in low or "sign in" in low or "login" in low or "cookies" in low:
        return "الفيديو خاص أو يتطلب تسجيل دخول (يمكن تفعيل ملف cookies.txt على السيرفر للمحتوى المسموح لك به)."
    if "confirm you're not a bot" in low or "captcha" in low or "cloudflare" in low:
        return "الموقع يفرض تحقق حماية (CAPTCHA/Bot check) يمنع التحميل التلقائي. يرجى تحميل الفيديو يدوياً ورفعه للمحرر."
    if "video unavailable" in low or "not found" in low or "404" in low:
        return "الفيديو غير متوفر أو تم حذفه من المنصة."
    if "unsupported url" in low:
        return "هذا الرابط غير مدعوم مباشرة. جرّب لصق رابط البث المباشر (.m3u8 / .mp4) أو رفع الملف من جهازك."
    if "403" in low or "forbidden" in low:
        return "الموقع رفض التحميل (403 Forbidden) — قد يحتاج رابط الصفحة الأصلي (Referer) أو يكون محمياً."
    return f"خطأ أثناء التحميل: {err_str[:160]}"


def main():
    parser = argparse.ArgumentParser(description="Async Video URL Downloader")
    parser.add_argument("--job_dir", required=True)
    parser.add_argument("--url", required=True)
    parser.add_argument("--quality", default="auto", choices=["auto", "1080p", "720p", "480p", "audio"])
    parser.add_argument("--referer", default="")
    args = parser.parse_args()

    job_dir = os.path.abspath(args.job_dir)
    os.makedirs(job_dir, exist_ok=True)
    update_status(job_dir, "processing", 10, step="جاري فحص رابط الفيديو والاتصال بالمنصة...")

    import yt_dlp

    quality = args.quality
    expected_ext = "m4a" if quality == "audio" else "mp4"
    referer = args.referer.strip() or None
    cookies_file = get_cookies_file()
    is_youtube = ("youtube.com" in args.url.lower()) or ("youtu.be" in args.url.lower())

    if quality == "1080p":
        format_selector = "bestvideo[height<=1080][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=1080][vcodec^=avc]+bestaudio/bestvideo[height<=1080]+bestaudio/best[height<=1080][ext=mp4]/best"
    elif quality == "720p":
        format_selector = "bestvideo[height<=720][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=720][vcodec^=avc]+bestaudio/bestvideo[height<=720]+bestaudio/best[height<=720][ext=mp4]/best"
    elif quality == "480p":
        format_selector = "bestvideo[height<=480][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=480][vcodec^=avc]+bestaudio/bestvideo[height<=480]+bestaudio/best[height<=480][ext=mp4]/best"
    elif quality == "audio":
        format_selector = "bestaudio[ext=m4a]/bestaudio/best"
    else:
        format_selector = "bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[vcodec^=avc]+bestaudio/bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[ext=mp4]/best"

    out_template = os.path.join(job_dir, "output.%(ext)s")

    http_headers = {"User-Agent": DEFAULT_UA}
    if referer:
        http_headers["Referer"] = referer

    base_opts = {
        "format": format_selector,
        "outtmpl": out_template,
        "merge_output_format": expected_ext,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "progress_hooks": [make_progress_hook(job_dir)],
        "remote_components": ["ejs:github"],
        "socket_timeout": 30,
        "retries": 10,
        "fragment_retries": 10,
        "http_headers": http_headers,
    }
    if cookies_file:
        base_opts["cookiefile"] = cookies_file

    info = None
    final_file = None
    last_err = None

    # Attempt 1: Standard yt-dlp extraction
    # Attempt 2 (YouTube only): Alternate player_client fallback
    attempts = [dict(base_opts)]
    if is_youtube:
        alt_opts = dict(base_opts)
        alt_opts["extractor_args"] = {"youtube": {"player_client": ["android", "ios", "web"]}}
        attempts.append(alt_opts)

    for idx, opts in enumerate(attempts):
        try:
            step_msg = (
                "جاري استخراج بيانات الفيديو..."
                if idx == 0
                else "جاري المحاولة باستخدام عميل بديل لليوتيوب..."
            )
            update_status(job_dir, "processing", 15, step=step_msg)
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(args.url, download=True)
            last_err = None
            break
        except Exception as e:
            last_err = e
            print(f"[yt-dlp attempt {idx + 1} failed]: {e}")

    # Find file produced by yt-dlp
    if last_err is None:
        candidate_main = os.path.join(job_dir, f"output.{expected_ext}")
        if os.path.exists(candidate_main):
            final_file = candidate_main
        else:
            candidates = [
                f for f in os.listdir(job_dir)
                if f.startswith("output.") and not f.endswith(".tmp") and not f.endswith(".json")
            ]
            if candidates:
                final_file = os.path.join(job_dir, candidates[0])

    # Attempt 3: Direct FFmpeg fallback for .m3u8 / .mp4 / .webm URLs
    if not final_file and is_direct_stream_url(args.url):
        update_status(job_dir, "downloading", 35, step="جاري تحميل البث المباشر باستخدام FFmpeg...")
        ff_out = os.path.join(job_dir, f"output.{expected_ext}")
        if download_via_ffmpeg(args.url, ff_out, referer=referer, audio_only=(quality == "audio")):
            final_file = ff_out
            last_err = None
            print("[FFmpeg fallback] Direct stream downloaded successfully.")

    if not final_file or not os.path.exists(final_file):
        err_msg = classify_error(str(last_err or "تعذر العثور على ملف الفيديو بعد انتهاء التحميل."))
        print(f"Error: {last_err}")
        update_status(job_dir, "failed", 0, error=err_msg)
        sys.exit(1)

    try:
        title = (info or {}).get("title") or os.path.splitext(os.path.basename(args.url.split("?")[0]))[0] or "Imported_Video"
        raw_duration = (info or {}).get("duration", 0) or 0

        final_file, exact_duration = ensure_web_compatible_h264(final_file, job_dir)
        if not exact_duration and raw_duration:
            exact_duration = raw_duration

        file_size = os.path.getsize(final_file)
        clean_title = sanitize_filename(title) or "imported_video"
        target_named_file = os.path.join(job_dir, f"{clean_title}.{expected_ext}")

        if os.path.exists(target_named_file) and target_named_file != final_file:
            os.remove(target_named_file)
        if target_named_file != final_file:
            os.rename(final_file, target_named_file)
            final_file = target_named_file

        update_status(
            job_dir,
            status="completed",
            progress=100,
            step="اكتمل استيراد الفيديو بنجاح! جاري إرساله للمحرر...",
            output_file=os.path.basename(final_file),
            title=title,
            duration=round(exact_duration, 2),
            file_size=file_size
        )
        print(f"Success: {final_file} with duration={exact_duration}s")

    except Exception as e:
        err_msg = classify_error(str(e))
        print(f"Post-download error: {e}")
        update_status(job_dir, "failed", 0, error=err_msg)
        sys.exit(1)


if __name__ == "__main__":
    main()
