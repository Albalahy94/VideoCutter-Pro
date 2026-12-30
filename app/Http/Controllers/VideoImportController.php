<?php

namespace App\Http\Controllers;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;

class VideoImportController extends Controller
{
    /**
     * Get Python binary path.
     */
    private function getPythonBin(): string
    {
        $pythonCandidates = [
            base_path('venv/bin/python'),
            '/var/www/videocutterpro/venv/bin/python',
            base_path('venv/Scripts/python.exe'),
            'python3',
            'python'
        ];

        foreach ($pythonCandidates as $cand) {
            if (str_starts_with($cand, '/') || str_contains($cand, ':\\')) {
                if (file_exists($cand)) {
                    return $cand;
                }
            }
        }

        return 'python3';
    }

    /**
     * Format duration in seconds to HH:MM:SS or MM:SS.
     */
    private function formatDuration(int|float $durationSec): string
    {
        $sec = max(0, (int) round($durationSec));
        $hours = intdiv($sec, 3600);
        $minutes = intdiv($sec % 3600, 60);
        $seconds = $sec % 60;
        return $hours > 0
            ? sprintf('%d:%02d:%02d', $hours, $minutes, $seconds)
            : sprintf('%02d:%02d', $minutes, $seconds);
    }

    /**
     * Optional cookies.txt path for yt-dlp (if user configured legitimate session cookies).
     */
    private function getCookiesPath(): ?string
    {
        $envPath = env('YTDLP_COOKIES_FILE');
        if ($envPath && is_file($envPath) && filesize($envPath) > 0) {
            return $envPath;
        }
        $default = storage_path('app/ytdlp_cookies.txt');
        if (is_file($default) && filesize($default) > 0) {
            return $default;
        }
        return null;
    }

    /**
     * Lightweight HTML scan for direct <video>, <source>, .m3u8, or .mp4 links on a plain webpage.
     * Does NOT bypass CAPTCHAs, anti-bot gates, or DRM.
     */
    private function scanWebpageForVideos(string $url): array
    {
        try {
            $ctx = stream_context_create([
                'http' => [
                    'timeout' => 10,
                    'ignore_errors' => true,
                    'header' => "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36\r\nAccept: text/html\r\n",
                ],
                'ssl' => ['verify_peer' => true, 'verify_peer_name' => true],
            ]);
            $html = @file_get_contents($url, false, $ctx);
            if (!$html || strlen($html) < 50) {
                return [];
            }

            $found = [];
            $seen = [];

            // Match direct video/HLS URLs in src attributes or inline strings
            $patterns = [
                '/<(?:video|source)[^>]+src=["\']([^"\']+)["\']/i',
                '/(https?:\/\/[^\s"\'<>]+\.(?:m3u8|mp4|webm)(?:\?[^\s"\'<>]*)?)/i',
            ];

            $parsedBase = parse_url($url);
            $origin = ($parsedBase['scheme'] ?? 'https') . '://' . ($parsedBase['host'] ?? '');

            foreach ($patterns as $pattern) {
                if (preg_match_all($pattern, $html, $matches)) {
                    foreach ($matches[1] as $raw) {
                        $candidate = html_entity_decode(trim($raw), ENT_QUOTES);
                        if (str_starts_with($candidate, '//')) {
                            $candidate = ($parsedBase['scheme'] ?? 'https') . ':' . $candidate;
                        } elseif (str_starts_with($candidate, '/')) {
                            $candidate = $origin . $candidate;
                        }
                        if (!preg_match('/^https?:\/\//i', $candidate)) {
                            continue;
                        }
                        $lower = strtolower(parse_url($candidate, PHP_URL_PATH) ?? '');
                        if (!str_ends_with($lower, '.mp4') && !str_ends_with($lower, '.m3u8') && !str_ends_with($lower, '.webm')) {
                            continue;
                        }
                        if (isset($seen[$candidate])) {
                            continue;
                        }
                        $seen[$candidate] = true;
                        $name = basename($lower) ?: ('فيديو ' . (count($found) + 1));
                        $found[] = [
                            'id' => md5($candidate),
                            'title' => urldecode($name),
                            'url' => $candidate,
                            'duration' => 0,
                            'duration_formatted' => '',
                            'thumbnail' => null,
                            'referer' => $url,
                        ];
                        if (count($found) >= 30) {
                            break 2;
                        }
                    }
                }
            }

            return $found;
        } catch (\Throwable $e) {
            Log::warning('Webpage video scan failed', ['url' => $url, 'error' => $e->getMessage()]);
            return [];
        }
    }

    /**
     * Quick fetch video metadata OR enumerate playlist / multi-video webpage entries.
     */
    public function fetchInfo(Request $request)
    {
        $request->validate([
            'url' => 'required|string|url'
        ]);

        $url = trim($request->input('url'));
        $pythonBin = $this->getPythonBin();
        $escapedUrl = escapeshellarg($url);
        $cookiesArg = '';
        if ($cookies = $this->getCookiesPath()) {
            $cookiesArg = ' --cookies ' . escapeshellarg($cookies);
        }

        // Use --flat-playlist with a safe 50-item cap so playlists/channels return fast
        $cmd = "{$pythonBin} -m yt_dlp --flat-playlist --playlist-end 50 --dump-single-json --skip-download --no-warnings{$cookiesArg} {$escapedUrl} 2>/dev/null";

        $output = [];
        $exitCode = 0;
        putenv('PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
        exec($cmd, $output, $exitCode);

        $rawOutput = trim(implode("\n", $output));
        $firstBrace = strpos($rawOutput, '{');
        $lastBrace = strrpos($rawOutput, '}');
        if ($firstBrace !== false && $lastBrace !== false) {
            $rawOutput = substr($rawOutput, $firstBrace, $lastBrace - $firstBrace + 1);
        }
        $data = json_decode($rawOutput, true);

        // Fallback: scan plain webpage for direct .mp4 / .m3u8 links if yt-dlp returned nothing
        if (!$data || !is_array($data)) {
            $scanned = $this->scanWebpageForVideos($url);
            if (!empty($scanned)) {
                if (count($scanned) === 1) {
                    $item = $scanned[0];
                    return response()->json([
                        'success' => true,
                        'is_playlist' => false,
                        'title' => $item['title'],
                        'duration' => 0,
                        'duration_formatted' => '',
                        'thumbnail' => null,
                        'uploader' => parse_url($url, PHP_URL_HOST) ?: '',
                        'platform' => 'Web Video',
                        'resolved_url' => $item['url'],
                        'referer' => $url,
                    ]);
                }

                return response()->json([
                    'success' => true,
                    'is_playlist' => true,
                    'playlist_title' => parse_url($url, PHP_URL_HOST) ?: 'قائمة فيديوهات',
                    'platform' => 'Web Page',
                    'total_count' => count($scanned),
                    'referer' => $url,
                    'entries' => $scanned,
                ]);
            }

            $errorMsg = 'تعذر استخراج بيانات الفيديو من الرابط. يرجى التأكد من أن الرابط عام وصحيح أو أنه غير محمي بـ DRM/CAPTCHA.';
            if (str_contains($rawOutput, 'Private video')) {
                $errorMsg = 'هذا الفيديو خاص ولا يمكن استيراده.';
            } elseif (str_contains($rawOutput, 'Unsupported URL')) {
                $errorMsg = 'الرابط غير مدعوم مباشرة. يمكنك لصق رابط الفيديو المباشر (.m3u8/.mp4) أو رفع الملف من جهازك.';
            }

            Log::warning('Video fetchInfo failed', ['url' => $url, 'raw' => substr($rawOutput, 0, 500)]);

            return response()->json([
                'success' => false,
                'error' => $errorMsg
            ], 422);
        }

        // Detect playlist / multi-video page returned by yt-dlp
        $rawEntries = $data['entries'] ?? null;
        if (is_array($rawEntries) && count($rawEntries) > 1) {
            $entries = [];
            foreach ($rawEntries as $idx => $entry) {
                if (!is_array($entry)) {
                    continue;
                }
                $entryUrl = $entry['url'] ?? $entry['webpage_url'] ?? null;
                if (!$entryUrl && !empty($entry['id'])) {
                    $extractor = strtolower($data['extractor_key'] ?? $data['extractor'] ?? '');
                    if (str_contains($extractor, 'youtube')) {
                        $entryUrl = 'https://www.youtube.com/watch?v=' . $entry['id'];
                    }
                }
                if (!$entryUrl || !preg_match('/^https?:\/\//i', $entryUrl)) {
                    continue;
                }
                $dur = (float) ($entry['duration'] ?? 0);
                $thumb = $entry['thumbnail'] ?? null;
                if (!$thumb && !empty($entry['thumbnails']) && is_array($entry['thumbnails'])) {
                    $lastThumb = end($entry['thumbnails']);
                    $thumb = $lastThumb['url'] ?? null;
                }
                $entries[] = [
                    'id' => (string) ($entry['id'] ?? $idx),
                    'title' => $entry['title'] ?? ('فيديو ' . ($idx + 1)),
                    'url' => $entryUrl,
                    'duration' => $dur,
                    'duration_formatted' => $dur > 0 ? $this->formatDuration($dur) : '',
                    'thumbnail' => $thumb,
                    'referer' => $url,
                ];
            }

            if (count($entries) > 1) {
                $extractor = strtolower($data['extractor_key'] ?? $data['extractor'] ?? '');
                $platform = match (true) {
                    str_contains($extractor, 'youtube') => 'YouTube',
                    str_contains($extractor, 'tiktok') => 'TikTok',
                    str_contains($extractor, 'facebook') => 'Facebook',
                    str_contains($extractor, 'instagram') => 'Instagram',
                    str_contains($extractor, 'twitter') => 'X / Twitter',
                    default => 'Web Page'
                };

                return response()->json([
                    'success' => true,
                    'is_playlist' => true,
                    'playlist_title' => $data['title'] ?? 'قائمة فيديوهات',
                    'platform' => $platform,
                    'total_count' => count($entries),
                    'referer' => $url,
                    'entries' => $entries,
                ]);
            }
        }

        // Single video (or 1-item playlist)
        $single = (is_array($rawEntries) && count($rawEntries) === 1 && is_array($rawEntries[0]))
            ? array_merge($data, $rawEntries[0])
            : $data;

        $durationSec = (float) ($single['duration'] ?? 0);
        $formattedDuration = $durationSec > 0 ? $this->formatDuration($durationSec) : '00:00';

        $extractor = strtolower($single['extractor_key'] ?? $single['extractor'] ?? '');
        $platform = match (true) {
            str_contains($extractor, 'youtube') => 'YouTube',
            str_contains($extractor, 'tiktok') => 'TikTok',
            str_contains($extractor, 'facebook') => 'Facebook',
            str_contains($extractor, 'instagram') => 'Instagram',
            str_contains($extractor, 'twitter') => 'X / Twitter',
            default => 'Web Video'
        };

        return response()->json([
            'success' => true,
            'is_playlist' => false,
            'title' => $single['title'] ?? 'مقطع فيديو',
            'duration' => $durationSec,
            'duration_formatted' => $formattedDuration,
            'thumbnail' => $single['thumbnail'] ?? null,
            'uploader' => $single['uploader'] ?? $single['channel'] ?? '',
            'platform' => $platform
        ]);
    }

    /**
     * Start async video download job.
     */
    public function startDownload(Request $request)
    {
        $request->validate([
            'url' => 'required|string|url',
            'quality' => 'nullable|string|in:auto,1080p,720p,480p,audio',
            'referer' => 'nullable|string|url',
        ]);

        $url = trim($request->input('url'));
        $quality = $request->input('quality', 'auto');
        $referer = trim((string) $request->input('referer', ''));

        $jobId = 'import_' . bin2hex(random_bytes(8));
        $jobDir = storage_path('app/ai_jobs/imports/' . $jobId);

        if (!file_exists($jobDir)) {
            mkdir($jobDir, 0775, true);
        }

        $statusData = [
            'job_id' => $jobId,
            'status' => 'downloading',
            'progress' => 5,
            'step' => 'تم استلام الرابط، جاري بدء الاتصال بالمنصة...',
            'error' => null,
            'output_file' => null,
            'created_at' => time(),
            'updated_at' => time()
        ];
        file_put_contents($jobDir . '/status.json', json_encode($statusData, JSON_UNESCAPED_UNICODE));

        $pythonBin = $this->getPythonBin();
        $scriptPath = base_path('scripts/download_url_job.py');
        if (!file_exists($scriptPath)) {
            $scriptPath = '/var/www/videocutterpro/scripts/download_url_job.py';
        }

        $escapedJobDir = escapeshellarg($jobDir);
        $escapedUrl = escapeshellarg($url);
        $escapedQuality = escapeshellarg($quality);
        $refererArg = $referer !== '' ? ' --referer ' . escapeshellarg($referer) : '';
        $logFile = escapeshellarg($jobDir . '/download.log');

        $cmd = "nohup {$pythonBin} " . escapeshellarg($scriptPath) . " --job_dir {$escapedJobDir} --url {$escapedUrl} --quality {$escapedQuality}{$refererArg} > {$logFile} 2>&1 &";

        Log::info('Dispatched async video URL download job', ['job_id' => $jobId, 'url' => $url, 'cmd' => $cmd]);
        putenv('PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
        exec($cmd);

        // Clean up old imports older than 30 mins to preserve server disk space
        $this->cleanOldImports();

        return response()->json([
            'success' => true,
            'job_id' => $jobId,
            'status' => 'downloading'
        ]);
    }

    /**
     * Get real-time status of async download job.
     */
    public function getStatus($jobId)
    {
        $jobId = basename($jobId);
        $jobDir = storage_path('app/ai_jobs/imports/' . $jobId);
        $statusFile = $jobDir . '/status.json';

        if (!file_exists($statusFile)) {
            return response()->json(['status' => 'not_found'], 404);
        }

        $content = file_get_contents($statusFile);
        $data = json_decode($content, true);

        if (!$data) {
            return response()->json(['status' => 'downloading', 'progress' => 10]);
        }

        // Watchdog: If status is still active, verify worker process is alive
        if (in_array($data['status'] ?? '', ['downloading', 'processing'])) {
            $pid = $data['pid'] ?? null;
            if ($pid && !file_exists("/proc/{$pid}")) {
                // Check if output file was generated before process ended
                $outputFile = $data['output_file'] ?? null;
                if ($outputFile && file_exists($jobDir . '/' . $outputFile)) {
                    $data['status'] = 'completed';
                    $data['progress'] = 100;
                    $data['step'] = 'اكتمل استيراد الفيديو بنجاح!';
                } else {
                    // Check if any video file was created
                    $files = glob($jobDir . '/*.mp4');
                    if (!empty($files)) {
                        $data['status'] = 'completed';
                        $data['progress'] = 100;
                        $data['output_file'] = basename($files[0]);
                        $data['step'] = 'اكتمل استيراد الفيديو بنجاح!';
                    } else {
                        $data['status'] = 'failed';
                        $data['error'] = 'انقطع اتصال التحميل في السيرفر بشكل غير متوقع.';
                    }
                }
                file_put_contents($statusFile, json_encode($data, JSON_UNESCAPED_UNICODE));
            }
        }

        return response()->json($data);
    }

    /**
     * Download completed video directly to the editor via X-Accel-Redirect.
     */
    public function downloadFile($jobId)
    {
        $jobId = basename($jobId);
        $jobDir = storage_path('app/ai_jobs/imports/' . $jobId);
        $statusFile = $jobDir . '/status.json';

        if (!file_exists($statusFile)) {
            abort(404, 'Job not found');
        }

        $data = json_decode(file_get_contents($statusFile), true);
        if (($data['status'] ?? '') !== 'completed') {
            abort(400, 'Video import is not completed yet');
        }

        $outputFileName = $data['output_file'] ?? null;
        if (!$outputFileName) {
            $files = glob($jobDir . '/*.{mp4,m4a,webm}', GLOB_BRACE);
            if (!empty($files)) {
                $outputFileName = basename($files[0]);
            }
        }

        if (!$outputFileName || !file_exists($jobDir . '/' . $outputFileName)) {
            abort(404, 'Imported video file not found on server');
        }

        $filePath = $jobDir . '/' . $outputFileName;
        $mime = str_ends_with($outputFileName, '.m4a') ? 'audio/mp4' : 'video/mp4';
        $fileSize = filesize($filePath);

        // Serve directly via Nginx X-Accel-Redirect (zero-copy kernel sendfile)
        return response('', 200, [
            'Content-Type' => $mime,
            'Content-Length' => (string) $fileSize,
            'Content-Disposition' => 'attachment; filename="' . rawurlencode($outputFileName) . '"',
            'X-Accel-Redirect' => '/ai-storage-internal/imports/' . $jobId . '/' . $outputFileName,
            'Access-Control-Allow-Origin' => '*',
            'Cross-Origin-Resource-Policy' => 'cross-origin',
            'Accept-Ranges' => 'bytes',
        ]);
    }

    /**
     * Delete import job directory to free server disk space immediately.
     */
    public function cleanupJob($jobId)
    {
        $jobId = basename($jobId);
        $jobDir = storage_path('app/ai_jobs/imports/' . $jobId);

        if (file_exists($jobDir)) {
            $files = glob($jobDir . '/*');
            foreach ($files as $file) {
                if (is_file($file)) @unlink($file);
            }
            @rmdir($jobDir);
            Log::info("Cleaned up video import job to free disk space", ['job_id' => $jobId]);
        }

        return response()->json(['success' => true]);
    }

    /**
     * Automatically purge import directories older than 30 minutes.
     */
    private function cleanOldImports()
    {
        $baseDir = storage_path('app/ai_jobs/imports');
        if (!is_dir($baseDir)) return;

        $now = time();
        $dirs = glob($baseDir . '/*', GLOB_ONLYDIR);
        if (!$dirs) return;

        foreach ($dirs as $dir) {
            if ($now - filemtime($dir) > 1800) {
                $files = glob($dir . '/*');
                foreach ($files as $file) {
                    if (is_file($file)) @unlink($file);
                }
                @rmdir($dir);
            }
        }
    }
}
