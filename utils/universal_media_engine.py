#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
=============================================================================
CYBER AGENT PRO — UNIVERSAL MULTIMODAL MEDIA ENGINE (v6.0)
Architecture-Grade Media Inspection: Audio, Image, Video, YouTube
- High-Performance Gemini Native Multimodal API (Audio/Vision)
- Local Fallback: whisper (tiny/base) + imageio_ffmpeg
- Standardized JSON Envelope: status, media_type, summary, data, artifacts
- Zero stdout pollution: all diagnostics routed to sys.stderr
=============================================================================
"""

import sys
import os
import re
import json
import time
import base64
import argparse
import urllib.request
import urllib.error
from pathlib import Path

# Redirect any unbuffered diagnostic text
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")

def _log(msg: str):
    """Log diagnostic information to stderr only to keep stdout clean for JSON."""
    sys.stderr.write(f"[{time.strftime('%H:%M:%S')}] [MediaEngine] {msg}\n")
    sys.stderr.flush()

# -----------------------------------------------------------------------------
# Configuration & API Key Pool
# -----------------------------------------------------------------------------
def get_gemini_api_keys():
    """Retrieve Gemini API keys from environment or .env file."""
    keys = []
    # 1. Environment variables
    raw_keys = os.environ.get("GEMINI_API_KEYS", "") or os.environ.get("GEMINI_API_KEY", "")
    if raw_keys:
        for k in raw_keys.split(","):
            k = k.strip()
            if k and k not in keys:
                keys.append(k)

    # 2. Check .env file in project root
    if not keys:
        try:
            root_dir = Path(__file__).resolve().parent.parent
            env_file = root_dir / ".env"
            if env_file.exists():
                for line in env_file.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if line.startswith("GEMINI_API_KEYS=") or line.startswith("GEMINI_API_KEY="):
                        val = line.split("=", 1)[1].strip().strip('"').strip("'")
                        for k in val.split(","):
                            k = k.strip()
                            if k and k not in keys:
                                keys.append(k)
        except Exception as e:
            _log(f"Error reading .env: {e}")

    return keys

# -----------------------------------------------------------------------------
# Gemini Native Multimodal REST Client (urllib.request with retry & key rotation)
# -----------------------------------------------------------------------------
def call_gemini_multimodal(parts, system_instruction=None, model="gemini-3-flash-preview", timeout=90, thinking_level="MEDIUM"):
    """
    Call Gemini Native Multimodal API with image/audio/YouTube video parts.
    Handles rate-limiting (429/503) with key rotation and Native Thinking across Gemini 3 models.
    """
    keys = get_gemini_api_keys()
    if not keys:
        _log("No Gemini API keys found. Skipping native API call.")
        return None

    base_request_body = {
        "contents": [{
            "role": "user",
            "parts": parts
        }],
        "generationConfig": {
            "temperature": 0.3,
            "maxOutputTokens": 16384
        }
    }
    if system_instruction:
        base_request_body["systemInstruction"] = {
            "parts": [{"text": system_instruction}]
        }

    # Try models in order of visual/audio reasoning capability (v8.4: fast-pivot off daily-exhausted models!)
    candidate_models = ["gemini-3.6-flash", "gemini-3-flash-preview", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite"]

    for candidate_model in candidate_models:
        req_body = json.loads(json.dumps(base_request_body))
        if thinking_level and re.match(r"^gemini-3(?:\.\d+)?-flash(?:-lite)?(?:-preview)?$", candidate_model):
            req_body["generationConfig"]["thinkingConfig"] = {"thinkingLevel": thinking_level}
        body_bytes = json.dumps(req_body).encode("utf-8")

        daily_429_hits = 0
        for attempt in range(len(keys)):
            api_key = keys[attempt % len(keys)]
            endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{candidate_model}:generateContent?key={api_key}"
            req = urllib.request.Request(
                endpoint,
                data=body_bytes,
                headers={"Content-Type": "application/json"}
            )
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    resp_data = json.loads(resp.read().decode("utf-8"))
                    cands = resp_data.get("candidates", [])
                    if cands and "content" in cands[0]:
                        parts_out = cands[0]["content"].get("parts", [])
                        non_thought = [p.get("text", "") for p in parts_out if "text" in p and not p.get("thought")]
                        text_parts = non_thought if non_thought else [p.get("text", "") for p in parts_out if "text" in p]
                        full_text = "\n".join(text_parts).strip()
                        if full_text:
                            return full_text
            except urllib.error.HTTPError as he:
                err_body = ""
                try:
                    err_body = he.read().decode("utf-8", errors="ignore")
                except Exception:
                    pass
                if he.code == 503:
                    _log(f"HTTP 503 on {candidate_model} -> fast-pivot to next model")
                    break
                if he.code == 429:
                    if re.search(r"per\s+day|per-day|PerDay|daily|limit:\s*20\b", err_body, re.I):
                        daily_429_hits += 1
                        if daily_429_hits >= 2:
                            _log(f"Daily RPD exhausted on {candidate_model} -> fast-pivot to next model")
                            break
                    wait_sec = min(1.5, 0.4 * (attempt + 1))
                    _log(f"HTTP 429 on {candidate_model}. Rotating key (attempt {attempt+1}), waiting {wait_sec:.1f}s...")
                    time.sleep(wait_sec)
                    continue
                if he.code == 500:
                    time.sleep(1)
                    continue
                else:
                    _log(f"HTTP {he.code} on {candidate_model}: {he.reason}")
                    break
            except Exception as ex:
                _log(f"Request error on {candidate_model}: {ex}")
                time.sleep(1)
                continue

    return None

# -----------------------------------------------------------------------------
# Audio Processing (Native Gemini Multimodal + Local Whisper Fallback)
# -----------------------------------------------------------------------------
def compress_audio_mono(audio_path, max_duration_sec=None):
    """Compress audio to mono 16kHz MP3 to fit within Gemini API base64 limits."""
    try:
        import imageio_ffmpeg
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        import subprocess

        audio_path = Path(audio_path)
        out_path = audio_path.parent / f"{audio_path.stem}_mono16k.mp3"

        cmd = [
            ffmpeg_exe, "-y",
            "-i", str(audio_path),
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-b:a", "48k"
        ]
        if max_duration_sec:
            cmd.extend(["-t", str(max_duration_sec)])
        cmd.append(str(out_path))

        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45)
        if res.returncode == 0 and out_path.exists():
            return out_path
    except Exception as e:
        _log(f"FFmpeg audio compression failed: {e}")
    return audio_path

def transcribe_audio(audio_path, focus_query=None):
    """
    Transcribe and analyze audio.
    1. Try Gemini Native Multimodal API (< 15MB inline base64).
    2. Fallback to local whisper (tiny model with hard timeout).
    """
    p = Path(audio_path)
    if not p.exists():
        return {
            "status": "error",
            "media_type": "audio",
            "summary": f"Audio file not found: {p}",
            "data": None,
            "artifacts": [],
            "error": "FILE_NOT_FOUND"
        }

    file_size_mb = p.stat().st_size / (1024 * 1024)
    target_audio = p

    # If file is larger than 8MB, compress with ffmpeg
    if file_size_mb > 8.0:
        _log(f"Audio file is {file_size_mb:.1f}MB. Compressing with FFmpeg...")
        compressed = compress_audio_mono(p)
        if compressed and compressed.exists():
            target_audio = compressed
            file_size_mb = target_audio.stat().st_size / (1024 * 1024)

    prompt = (
        f"Transcribe and analyze this audio file thoroughly. "
        f"Focus query: {focus_query if focus_query else 'Provide a complete verbatim transcription with speaker labels and timestamps if applicable.'}\n"
        f"Ensure exact proper nouns, numbers, names, and key statements are transcribed with 100% precision."
    )

    # 1. Primary: Local Whisper (prefer 'base' for noisy speech precision, fallback to 'tiny')
    try:
        _log("Running local Whisper (model: base -> tiny)...")
        import whisper
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            try:
                whisper_model = whisper.load_model("base")
                w_src = "local_whisper_base"
            except Exception:
                whisper_model = whisper.load_model("tiny")
                w_src = "local_whisper_tiny"
            res = whisper_model.transcribe(str(target_audio))
            full_text = res.get("text", "").strip()
            segments = [{"start": s["start"], "end": s["end"], "text": s["text"]} for s in res.get("segments", [])]
            # Validate non-empty & non-degenerate transcription before skipping native audio fallback
            words = re.findall(r"[A-Za-z0-9]{2,}", full_text)
            if full_text and len(full_text) >= 12 and len(words) >= 3:
                _log(f"Local Whisper ({w_src}) transcription successful ({len(full_text)} chars).")
                summary = full_text[:280] + ("..." if len(full_text) > 280 else "")
                return {
                    "status": "ok",
                    "media_type": "audio",
                    "summary": summary,
                    "data": {
                        "transcript": full_text,
                        "segments": segments[:30],
                        "source": w_src,
                        "focus_query": focus_query
                    },
                    "artifacts": [str(target_audio)],
                    "error": None
                }
            _log(f"Local Whisper returned low-signal/short text ({len(full_text)} chars); escalating to Gemini Native Audio.")
    except Exception as we:
        _log(f"Local Whisper transcription failed: {we}. Falling back to Gemini Native Multimodal API.")

    # 2. Fallback: Gemini Native Multimodal API if <= 15MB
    if file_size_mb <= 15.0:
        try:
            _log(f"Sending {target_audio.name} ({file_size_mb:.2f}MB) to Gemini Native Multimodal API...")
            with open(target_audio, "rb") as af:
                b64_audio = base64.b64encode(af.read()).decode("utf-8")

            mime_type = "audio/mp3"
            if p.suffix.lower() == ".wav":
                mime_type = "audio/wav"
            elif p.suffix.lower() in (".m4a", ".aac"):
                mime_type = "audio/mp4"

            parts = [
                {"inline_data": {"mime_type": mime_type, "data": b64_audio}},
                {"text": prompt}
            ]
            transcript = call_gemini_multimodal(parts, system_instruction="You are an expert audio transcription and analysis system.", model="gemini-3.1-flash-lite")
            if transcript:
                _log("Gemini Native Audio transcription successful.")
                summary = transcript[:280] + ("..." if len(transcript) > 280 else "")
                return {
                    "status": "ok",
                    "media_type": "audio",
                    "summary": summary,
                    "data": {
                        "transcript": transcript,
                        "source": "gemini_native_multimodal",
                        "focus_query": focus_query
                    },
                    "artifacts": [str(target_audio)],
                    "error": None
                }
        except Exception as e:
            _log(f"Gemini native audio call failed: {e}.")

    return {
        "status": "error",
        "media_type": "audio",
        "summary": "Audio transcription failed with both Whisper and Gemini API",
        "data": None,
        "artifacts": [str(target_audio)],
        "error": "ALL_TRANSCRIPTION_ENGINES_FAILED"
    }

# -----------------------------------------------------------------------------
# Image Processing (Native Gemini Vision API with Dynamic Focus Query)
# -----------------------------------------------------------------------------
def inspect_image(image_path, focus_query=None):
    """
    Inspect an image using Gemini Vision Native API with dynamic focus query.
    Extracts OCR text, tabular data, diagrams, object positions, or specific queries.
    """
    p = Path(image_path)
    if not p.exists():
        return {
            "status": "error",
            "media_type": "image",
            "summary": f"Image file not found: {p}",
            "data": None,
            "artifacts": [],
            "error": "FILE_NOT_FOUND"
        }

    try:
        with open(p, "rb") as img_f:
            b64_img = base64.b64encode(img_f.read()).decode("utf-8")

        mime_type = "image/png"
        if p.suffix.lower() in (".jpg", ".jpeg"):
            mime_type = "image/jpeg"
        elif p.suffix.lower() == ".webp":
            mime_type = "image/webp"

        prompt = (
            f"Carefully analyze this image in high fidelity.\n"
            f"CRITICAL COORDINATE & ORIENTATION GROUNDING: Before counting objects, measuring distances, or reading board/chart/diagram positions (such as chess boards, grid maps, XY plots, or geometric charts), first explicitly identify and ground the coordinate axes and boundary labels (e.g. ranks 1 to 8 and files a to h on chess boards, X/Y axes origins and directions). Verify the exact perspective/orientation (e.g. Black vs White view, top-to-bottom vs bottom-to-top) so coordinates and directions are not mirrored or inverted.\n"
            f"Focus Query: {focus_query if focus_query else 'Provide exhaustive OCR transcription of all text, diagram relationships, visual structures, tables, and numerical data.'}\n"
            f"Provide precise, factual details without hallucinating. Extract all numbers, coordinates, labels, or text verbatim."
        )

        parts = [
            {"inline_data": {"mime_type": mime_type, "data": b64_img}},
            {"text": prompt}
        ]

        analysis = call_gemini_multimodal(
            parts,
            system_instruction="You are an expert computer vision and OCR perception engine. Verify every coordinate, row, label, and number step by step before answering.",
            model="gemini-3-flash-preview",
            thinking_level="HIGH"
        )

        if not analysis:
            # Fallback without high thinking overhead
            analysis = call_gemini_multimodal(parts, model="gemini-3.1-flash-lite", thinking_level="LOW")

        if analysis:
            summary = analysis[:280] + ("..." if len(analysis) > 280 else "")
            return {
                "status": "ok",
                "media_type": "image",
                "summary": summary,
                "data": {
                    "analysis": analysis,
                    "focus_query": focus_query,
                    "file": str(p)
                },
                "artifacts": [str(p)],
                "error": None
            }
        else:
            return {
                "status": "error",
                "media_type": "image",
                "summary": "Gemini Vision API returned empty response",
                "data": None,
                "artifacts": [str(p)],
                "error": "API_EMPTY_RESPONSE"
            }
    except Exception as e:
        _log(f"Image inspection failed: {e}")
        return {
            "status": "error",
            "media_type": "image",
            "summary": f"Image inspection error: {str(e)}",
            "data": None,
            "artifacts": [str(p)],
            "error": str(e)
        }

# -----------------------------------------------------------------------------
# Video Processing (Audio Extraction + FFmpeg Keyframes + Vision Timeline)
# -----------------------------------------------------------------------------
def inspect_video(video_path_or_url, focus_query=None, max_frames=6, timestamps=None, output_dir=None):
    """
    Lightweight 2-branch video processing:
    Branch 1: Extract audio track -> Transcribe via Gemini/Whisper.
    Branch 2: Extract representative keyframes -> Inspect visual state via Gemini Vision.
    Combine both branches into a synchronized multimodal timeline.
    """
    base_dir = Path(__file__).resolve().parent.parent
    if not output_dir:
        output_dir = base_dir / "output" / "video_frames"
    else:
        output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    local_file = Path(video_path_or_url)
    is_url = "http://" in str(video_path_or_url) or "https://" in str(video_path_or_url)

    if is_url:
        # v8.4 Fast Stream-Seek Frame Grabber: when exact timestamps are given for a remote/YouTube URL,
        # resolve the direct video stream via yt-dlp & seek directly with ffmpeg (works on ANY length video in ~3s without downloading!)
        if timestamps and len(timestamps) > 0:
            try:
                import subprocess, base64
                from PIL import Image
                import shutil
                ffmpeg_exe = shutil.which("ffmpeg")
                if not ffmpeg_exe:
                    try:
                        import imageio_ffmpeg
                        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
                    except Exception:
                        ffmpeg_exe = None
                ytdlp_exe = shutil.which("yt-dlp")
                if ffmpeg_exe and ytdlp_exe:
                    url_proc = subprocess.run(
                        [ytdlp_exe, "-f", "best[height<=720][vcodec!=none]/bestvideo[height<=720]/best", "-g", str(video_path_or_url)],
                        capture_output=True, text=True, timeout=25
                    )
                    stream_urls = [u.strip() for u in (url_proc.stdout or "").splitlines() if u.strip().startswith("http")]
                    if stream_urls:
                        stream_url = stream_urls[0]
                        grabbed_files = []
                        vision_parts = []
                        for ts_val in timestamps[:max_frames]:
                            ts_f = max(0.0, float(ts_val))
                            out_img = output_dir / f"yt_frame_{int(time.time())}_{int(ts_f)}s.jpg"
                            # v8.6 Accurate Seek: coarse pre-seek -ss (ts-2) BEFORE -i + exact post-seek -ss offset AFTER -i
                            # prevents keyframe snapping 1-2.5s early into previous menu/transition frames!
                            pre_seek = max(0.0, ts_f - 2.0)
                            post_seek = ts_f - pre_seek
                            ff = subprocess.run(
                                [ffmpeg_exe, "-y", "-ss", f"{pre_seek:.3f}", "-i", stream_url, "-ss", f"{post_seek:.3f}", "-frames:v", "1", "-q:v", "2", str(out_img)],
                                capture_output=True, timeout=25
                            )
                            if (ff.returncode != 0 or not out_img.exists() or out_img.stat().st_size <= 1000) and pre_seek > 0:
                                # Fallback to direct fast seek if stream server rejects two-stage seek
                                subprocess.run(
                                    [ffmpeg_exe, "-y", "-ss", str(ts_f), "-i", stream_url, "-frames:v", "1", "-q:v", "2", str(out_img)],
                                    capture_output=True, timeout=25
                                )
                            if out_img.exists() and out_img.stat().st_size > 1000:
                                grabbed_files.append(str(out_img))
                                with open(out_img, "rb") as fimg:
                                    b64 = base64.b64encode(fimg.read()).decode("utf-8")
                                vision_parts.append({"inline_data": {"mime_type": "image/jpeg", "data": b64}})
                                vision_parts.append({"text": f"[Exact frame extracted at timestamp t={ts_f}s]"})
                        if grabbed_files:
                            vision_parts.append({
                                "text": f"Carefully inspect these exact video frame(s) extracted at timestamps {timestamps[:max_frames]}s.\nFocus Query: {focus_query or 'Describe all visible on-screen text, labels, game/track names, objects, numbers, and scene details verbatim.'}\nDo not guess — report exactly what is visible in the frame."
                            })
                            vis_ans = call_gemini_multimodal(
                                vision_parts,
                                system_instruction="You are an expert visual frame inspector. Report exact on-screen text, game/UI labels, objects, and numbers.",
                                thinking_level="HIGH"
                            ) or ""
                            return {
                                "status": "ok",
                                "media_type": "video_frames",
                                "summary": f"Extracted {len(grabbed_files)} exact video frame(s) at {timestamps[:max_frames]}s. {vis_ans[:220]}",
                                "data": {
                                    "visual_timeline": vis_ans,
                                    "keyframes": grabbed_files,
                                    "timestamps": timestamps[:max_frames],
                                    "focus_query": focus_query
                                },
                                "artifacts": grabbed_files,
                                "error": None
                            }
            except Exception as fast_err:
                _log(f"Fast stream-seek fallback to download: {fast_err}")

        _log(f"Downloading video from URL: {video_path_or_url}")
        import yt_dlp
        ydl_opts = {
            'format': 'best[height<=720]/best',
            'outtmpl': str(output_dir / f'downloaded_{int(time.time())}.%(ext)s'),
            'quiet': True,
            'max_filesize': 80 * 1024 * 1024
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(video_path_or_url, download=True)
                downloaded_file = ydl.prepare_filename(info)
                local_file = Path(downloaded_file)
        except Exception as ye:
            return {
                "status": "error",
                "media_type": "video",
                "summary": f"Failed to download video stream: {ye}",
                "data": None,
                "artifacts": [],
                "error": str(ye)
            }

    if not local_file.exists():
        return {
            "status": "error",
            "media_type": "video",
            "summary": f"Video file not found: {local_file}",
            "data": None,
            "artifacts": [],
            "error": "FILE_NOT_FOUND"
        }

    extracted_artifacts = [str(local_file)]

    # Branch 1: Audio Extraction & Transcription
    audio_transcript = ""
    try:
        import imageio_ffmpeg
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        import subprocess

        audio_tmp = output_dir / f"{local_file.stem}_audio.mp3"
        cmd_audio = [
            ffmpeg_exe, "-y",
            "-i", str(local_file),
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-b:a", "48k",
            str(audio_tmp)
        ]
        sub_res = subprocess.run(cmd_audio, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=40)
        if sub_res.returncode == 0 and audio_tmp.exists():
            extracted_artifacts.append(str(audio_tmp))
            audio_res = transcribe_audio(audio_tmp, focus_query=focus_query)
            if audio_res.get("status") == "ok" and audio_res.get("data"):
                audio_transcript = audio_res["data"].get("transcript", "")
    except Exception as ae:
        _log(f"Video audio extraction failed: {ae}")

    # Branch 2: Keyframe Extraction & Contact Sheet Vision Analysis
    vision_analysis = ""
    frame_files = []
    contact_sheet_files = []
    try:
        import imageio_ffmpeg
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        import subprocess
        from PIL import Image, ImageDraw

        # 1. Determine video duration
        video_duration = 30.0
        try:
            probe_cmd = [ffmpeg_exe, "-i", str(local_file)]
            pr = subprocess.run(probe_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15)
            dur_m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", pr.stderr)
            if dur_m:
                video_duration = int(dur_m.group(1)) * 3600 + int(dur_m.group(2)) * 60 + float(dur_m.group(3))
        except Exception:
            pass

        # 2. Sample up to 18 timestamps (1 frame/sec for short clips, or evenly spaced)
        if not timestamps:
            if video_duration <= 18:
                timestamps = [float(s) for s in range(1, max(2, int(video_duration) + 1))]
            else:
                step = (video_duration - 1.0) / 17.0
                timestamps = [round(0.5 + i * step, 1) for i in range(18)]

        # Extract frames
        extracted_frame_objs = []
        for i, ts in enumerate(timestamps[:18]):
            frame_img = output_dir / f"frame_{i+1}_t{int(ts)}.jpg"
            cmd_frame = [
                ffmpeg_exe, "-y",
                "-ss", str(ts),
                "-i", str(local_file),
                "-frames:v", "1",
                "-q:v", "2",
                str(frame_img)
            ]
            subprocess.run(cmd_frame, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
            if frame_img.exists():
                frame_files.append(str(frame_img))
                extracted_artifacts.append(str(frame_img))
                try:
                    img = Image.open(str(frame_img)).convert("RGB")
                    extracted_frame_objs.append((ts, img))
                except Exception:
                    pass

        # 3. Assemble into Contact Sheets (3x3 grid, up to 9 frames per sheet)
        vision_parts = []
        if extracted_frame_objs:
            tile_w, tile_h = 480, 270
            for sheet_idx in range(0, len(extracted_frame_objs), 9):
                batch = extracted_frame_objs[sheet_idx:sheet_idx + 9]
                sheet = Image.new("RGB", (tile_w * 3, tile_h * 3), color=(20, 20, 20))
                for b_idx, (ts, t_img) in enumerate(batch):
                    r_idx = b_idx // 3
                    c_idx = b_idx % 3
                    resized = t_img.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
                    # Draw timestamp badge
                    tdraw = ImageDraw.Draw(resized)
                    tdraw.rectangle([10, tile_h - 35, 120, tile_h - 10], fill=(0, 0, 0))
                    tdraw.text((15, tile_h - 30), f"t = {int(ts)}s", fill=(255, 255, 0))
                    sheet.paste(resized, (c_idx * tile_w, r_idx * tile_h))

                sheet_file = output_dir / f"contact_sheet_{sheet_idx // 9 + 1}_{local_file.stem}.jpg"
                sheet.save(str(sheet_file), quality=85)
                contact_sheet_files.append(str(sheet_file))
                extracted_artifacts.append(str(sheet_file))

                with open(sheet_file, "rb") as sf:
                    b64 = base64.b64encode(sf.read()).decode("utf-8")
                vision_parts.append({
                    "inline_data": {"mime_type": "image/jpeg", "data": b64}
                })
                sheet_start = batch[0][0]
                sheet_end = batch[-1][0]
                vision_parts.append({
                    "text": f"[Video Contact Sheet #{sheet_idx // 9 + 1}: 3x3 Grid covering timestamps {sheet_start}s to {sheet_end}s (frames ordered top-left to bottom-right)]"
                })

        if vision_parts:
            prompt_vid = (
                f"You are an expert video perception engine analyzing high-density contact sheet(s) of this video.\n"
                f"Each contact sheet contains a 3x3 grid of frames captured across time. Each tile has a yellow timestamp badge [t=Xs].\n"
                f"CRITICAL COORDINATE & ORIENTATION GROUNDING: Inspect each tile carefully in chronological order (row by row, left to right). Verify all objects, counts, text, movement, and scene progression.\n"
                f"Focus Query: {focus_query if focus_query else 'Describe the visual sequence, activities, actions, text appearing on screen, and key events across time.'}\n"
                f"Provide precise observations and exact figures without omitting details."
            )
            vision_parts.append({"text": prompt_vid})
            vision_analysis = call_gemini_multimodal(
                vision_parts,
                system_instruction="You are a video perception specialist. Correlate visual events across chronological timestamps.",
                model="gemini-3-flash-preview",
                thinking_level="MEDIUM"
            ) or ""
    except Exception as fe:
        _log(f"Keyframe extraction/analysis failed: {fe}")

    # Combine Both Branches into a Unified Timeline
    combined_summary = (
        f"Video Analysis ({len(frame_files)} keyframes, Audio track: {'Yes' if audio_transcript else 'No'}). "
        f"{vision_analysis[:180] if vision_analysis else audio_transcript[:180]}"
    )
    if len(combined_summary) > 280:
        combined_summary = combined_summary[:277] + "..."

    return {
        "status": "ok",
        "media_type": "video",
        "summary": combined_summary,
        "data": {
            "visual_timeline": vision_analysis,
            "spoken_transcript": audio_transcript,
            "keyframes": frame_files,
            "focus_query": focus_query
        },
        "artifacts": extracted_artifacts,
        "error": None
    }

# -----------------------------------------------------------------------------
# YouTube Transcript (with yt-dlp metadata fallback)
# -----------------------------------------------------------------------------
def extract_youtube_video_id(url_or_id):
    if not url_or_id:
        return ""
    url_or_id = str(url_or_id).strip()
    m = re.search(r'(?:v=|\/|youtu\.be\/)([a-zA-Z0-9_-]{11})', url_or_id)
    if m:
        return m.group(1)
    if len(url_or_id) == 11 and re.match(r'^[a-zA-Z0-9_-]{11}$', url_or_id):
        return url_or_id
    return url_or_id

def analyze_youtube_native_multimodal(video_url, focus_query=None):
    """
    Watch and listen to a YouTube video natively via Gemini Multimodal fileData (zero local download!).
    Extracts BOTH visual details (objects, text on screen, counts, scenes) and spoken audio content.
    """
    try:
        prompt = (
            "Carefully watch and listen to this YouTube video from start to finish.\n"
            f"Specific focus / question to answer accurately: {focus_query if focus_query else 'Summarize the complete visual scenes, on-screen text, key entities, timestamps, and spoken content accurately.'}\n"
            "Report exact visual observations (counts, colors, on-screen labels/numbers, people/objects shown) AND exact spoken quotes with timestamps when relevant. Do not guess or fabricate."
        )
        parts = [
            {"fileData": {"fileUri": video_url}},
            {"text": prompt}
        ]
        return call_gemini_multimodal(
            parts,
            system_instruction="You are an expert multimodal video analyst. Inspect both visual frames and audio track carefully.",
            model="gemini-3-flash-preview",
            timeout=90,
            thinking_level="MEDIUM"
        )
    except Exception as e:
        _log(f"Native YouTube multimodal error: {e}")
        return None


def get_youtube_transcript(video_id, search_query=None):
    from youtube_transcript_api import YouTubeTranscriptApi
    video_url = f"https://www.youtube.com/watch?v={video_id}"
    full_transcript = ""
    segments = []
    matched_context = None
    transcript_err = None

    try:
        api = YouTubeTranscriptApi()
        snippets = None
        if hasattr(api, 'fetch'):
            try:
                snippets = api.fetch(video_id)
            except Exception:
                if hasattr(api, 'list'):
                    tlist = api.list(video_id)
                    for tr in tlist:
                        snippets = tr.fetch()
                        break
        else:
            snippets = YouTubeTranscriptApi.get_transcript(video_id)

        full_text_list = []
        for s in (snippets or []):
            t = getattr(s, 'text', '') if not isinstance(s, dict) else s.get('text', '')
            st = getattr(s, 'start', 0.0) if not isinstance(s, dict) else s.get('start', 0.0)
            dur = getattr(s, 'duration', 0.0) if not isinstance(s, dict) else s.get('duration', 0.0)
            segments.append({
                "text": t,
                "start": round(float(st), 2),
                "duration": round(float(dur), 2)
            })
            full_text_list.append(t)

        full_transcript = " ".join(full_text_list)
        if search_query:
            q_clean = search_query.strip().lower()
            for idx, seg in enumerate(segments):
                if q_clean in seg['text'].lower():
                    next_segs = segments[idx+1:idx+3]
                    matched_context = {
                        "matching_segment": seg,
                        "subsequent_response": " ".join([ns['text'] for ns in next_segs]),
                        "next_segments": next_segs
                    }
                    break
    except Exception as e:
        transcript_err = str(e)

    # Secondary VTT/SRT auto-subtitle fallback via yt-dlp when YouTubeTranscriptApi returns empty/blocked
    if not full_transcript:
        try:
            import subprocess, tempfile, glob
            with tempfile.TemporaryDirectory() as sub_tmp:
                out_tmpl = os.path.join(sub_tmp, f"{video_id}.%(ext)s")
                cmd_sub = [
                    'yt-dlp', '--skip-download', '--write-auto-sub', '--write-sub',
                    '--sub-langs', 'en.*,en', '--sub-format', 'vtt/srt',
                    '-o', out_tmpl, video_url
                ]
                subprocess.run(cmd_sub, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
                sub_files = glob.glob(os.path.join(sub_tmp, f"{video_id}.*"))
                if sub_files:
                    raw_sub = Path(sub_files[0]).read_text(encoding='utf-8', errors='ignore')
                    clean_lines = []
                    prev_line = None
                    for ln in raw_sub.splitlines():
                        s_ln = re.sub(r'<[^>]+>', '', ln).strip()
                        if not s_ln or s_ln.startswith(('WEBVTT', 'Kind:', 'Language:')) or '-->' in s_ln or re.match(r'^\d+$', s_ln):
                            continue
                        if s_ln != prev_line:
                            clean_lines.append(s_ln)
                            prev_line = s_ln
                    full_transcript = " ".join(clean_lines)
        except Exception as ysub_err:
            _log(f"yt-dlp subtitle fallback note: {ysub_err}")

    # Run Native Multimodal YouTube Video Vision+Audio Analysis when focus_query is provided OR subtitles are unavailable
    native_analysis = None
    if search_query or not full_transcript:
        native_analysis = analyze_youtube_native_multimodal(video_url, focus_query=search_query)

    if full_transcript or native_analysis:
        combined_summary = (native_analysis[:350] if native_analysis else full_transcript[:280])
        return {
            "status": "ok",
            "media_type": "youtube_multimodal" if native_analysis else "youtube_transcript",
            "summary": combined_summary,
            "data": {
                "video_id": video_id,
                "video_url": video_url,
                "visual_and_audio_analysis": native_analysis[:14000] if native_analysis else None,
                "full_transcript": full_transcript[:24000] if full_transcript else None,
                "matched_context": matched_context,
                "total_segments": len(segments)
            },
            "artifacts": [],
            "error": None
        }

    # Fallback to yt-dlp metadata if both transcript and native multimodal failed
    try:
        import subprocess
        cmd = ['yt-dlp', '--dump-json', '--no-playlist', video_url]
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', timeout=25)
        if proc.returncode == 0:
            meta = json.loads(proc.stdout)
            title = meta.get('title', '')
            desc = meta.get('description', '')
            tags = meta.get('tags', [])
            full_text = f"Title: {title}\n\nDescription: {desc}\n\nTags: {', '.join(tags)}"
            summary = full_text[:280] + ("..." if len(full_text) > 280 else "")
            return {
                "status": "ok",
                "media_type": "youtube_transcript",
                "summary": summary,
                "data": {
                    "video_id": video_id,
                    "fallback_to_metadata": True,
                    "title": title,
                    "description": desc[:4000],
                    "tags": tags,
                    "full_transcript": full_text[:12000]
                },
                "artifacts": [],
                "error": None
            }
    except Exception:
        pass
    return {
        "status": "error",
        "media_type": "youtube_transcript",
        "summary": f"YouTube transcript & multimodal extraction failed: {transcript_err}",
        "data": None,
        "artifacts": [],
        "error": transcript_err
    }

# -----------------------------------------------------------------------------
# Universal Dispatcher (CLI Entrypoint)
# -----------------------------------------------------------------------------
def inspect_media_universal(file_path_or_url, focus_query=None):
    """Auto-detect media type and route to appropriate inspection function."""
    target = str(file_path_or_url).strip()
    is_url = "http://" in target or "https://" in target

    if is_url and ("youtube.com" in target or "youtu.be" in target):
        vid = extract_youtube_video_id(target)
        return get_youtube_transcript(vid, search_query=focus_query)

    ext = Path(target).suffix.lower()
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"):
        return inspect_image(target, focus_query=focus_query)
    elif ext in (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"):
        return transcribe_audio(target, focus_query=focus_query)
    elif ext in (".mp4", ".mov", ".mkv", ".webm", ".avi") or is_url:
        return inspect_video(target, focus_query=focus_query)
    else:
        # Default try image or transcribe
        return {
            "status": "error",
            "media_type": "unknown",
            "summary": f"Unsupported media format: {ext}",
            "data": None,
            "artifacts": [],
            "error": f"UNSUPPORTED_FORMAT: {ext}"
        }

def main():
    parser = argparse.ArgumentParser(description="Universal Multimodal Media Engine")
    parser.add_argument("--action", choices=["inspect_media", "inspect_image", "transcribe_audio", "inspect_video", "extract_frames", "youtube_transcript"], default="inspect_media")
    parser.add_argument("--file", default=None, help="Local file path")
    parser.add_argument("--url", default=None, help="URL or YouTube link")
    parser.add_argument("--query", default=None, help="Dynamic focus query or instruction")
    parser.add_argument("--timestamps", default=None, help="Comma separated timestamps in seconds")
    parser.add_argument("--out-json", default=None, help="Output JSON path to avoid stdout corruption")
    args = parser.parse_args()

    target = args.file or args.url
    res = {}

    if args.action == "inspect_media":
        res = inspect_media_universal(target, focus_query=args.query)
    elif args.action == "inspect_image":
        res = inspect_image(target, focus_query=args.query)
    elif args.action == "transcribe_audio":
        res = transcribe_audio(target, focus_query=args.query)
    elif args.action in ("inspect_video", "extract_frames"):
        ts_list = [float(x.strip()) for x in args.timestamps.split(',')] if args.timestamps else None
        res = inspect_video(target, focus_query=args.query, timestamps=ts_list)
    elif args.action == "youtube_transcript":
        vid = extract_youtube_video_id(target)
        res = get_youtube_transcript(vid, search_query=args.query)

    json_str = json.dumps(res, indent=2, ensure_ascii=False)

    # Output routing
    if args.out_json:
        try:
            out_p = Path(args.out_json)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(json_str, encoding="utf-8")
            _log(f"Result written to file: {args.out_json}")
        except Exception as oe:
            _log(f"Failed to write out-json: {oe}")
            print(json_str)
    else:
        print(json_str)

if __name__ == "__main__":
    main()
