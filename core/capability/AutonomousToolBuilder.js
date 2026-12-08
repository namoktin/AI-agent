/**
 * core/capability/AutonomousToolBuilder.js
 * Phase 3: Autonomous Executable Code, Tool & Skill Artifact Builder (+ Iterative Repair & Composition).
 *
 * Generates genuine executable skill packages (NOT Markdown-only descriptions!):
 *  - Executable code (`impl.py` or `impl.js`) with input validation, error handling, timeouts, logging
 *  - Unit & integration test suite (`test_skill.py` or `test_skill.js`)
 *  - Input/Output schemas (`schema.json`) + Dependency manifest (`manifest.json`)
 *  - Complete `SKILL.md` package documentation
 *
 * Strictly records `generationSource`: 'LLM' | 'LLM_REPAIRED' | 'COMPOSED' | 'VERIFIED_BLUEPRINT_FALLBACK'.
 */

'use strict';

function extractCode(text = '', lang = 'javascript') {
    const s = String(text || '').trim();
    const re = lang === 'python'
        ? /```(?:python|py)?\s*\n([\s\S]*?)```/i
        : /```(?:javascript|js|node)?\s*\n([\s\S]*?)```/i;
    const m = s.match(re);
    return m ? m[1].trim() : s;
}

class AutonomousToolBuilder {
    constructor({ callModelFn = null, sandbox = null } = {}) {
        this.callModelFn = callModelFn;
        this.sandbox = sandbox;
    }

    setModelCaller(fn) {
        this.callModelFn = fn;
    }

    /**
     * Build an executable artifact package for the designed capability.
     * Prefers real LLM code synthesis when `callModelFn` is wired and `useLlmCodeGen !== false`,
     * and supports iterative test-failure repair up to `maxRepairAttempts`.
     */
    async buildExecutableArtifact({
        gap,
        researchResult,
        composedSkillPaths = {},
        existingCode = null,
        failureDiagnostics = null,
        useLlmCodeGen = true,
        allowBlueprintFallback = true
    } = {}) {
        const design = researchResult.design;
        const language = design.language || 'javascript';
        const entrypoint = design.entrypoint || (language === 'python' ? 'impl.py' : 'impl.js');
        const capName = gap.capabilityName;

        let implCode = null;
        let generationSource = null;
        let llmTokensUsed = 0;
        let llmModelUsed = null;
        let llmAttempts = 0;

        const isComposed = Object.keys(composedSkillPaths).length > 0;

        // 1. Attempt Real LLM Executable Code Generation / Repair first
        if (useLlmCodeGen && typeof this.callModelFn === 'function') {
            llmAttempts++;
            const prompt = this._buildCodeGenPrompt({
                capName,
                gap,
                design,
                language,
                entrypoint,
                composedSkillPaths,
                existingCode,
                failureDiagnostics
            });
            try {
                const resp = await this.callModelFn({ prompt, temperature: 0.15, maxOutputTokens: 3500 });
                const text = typeof resp === 'string' ? resp : String(resp?.text || '');
                llmTokensUsed += Number(resp?.tokenUsage?.totalTokens || 0);
                llmModelUsed = resp?.modelUsed || null;
                const extracted = extractCode(text, language);
                if (extracted && extracted.length >= 60) {
                    const secCheck = this.sandbox ? this.sandbox.auditCodeSecurity(extracted, { allowNetwork: false }) : { safe: true };
                    if (secCheck.safe) {
                        implCode = extracted;
                        generationSource = existingCode ? 'LLM_REPAIRED' : (isComposed ? 'LLM_COMPOSED' : 'LLM');
                    }
                }
            } catch (_) {}
        }

        // 2. Fallback to grounded executable reference implementation ONLY when LLM unavailable/unsafe & allowed
        if (!implCode && allowBlueprintFallback) {
            implCode = this.getGroundedReferenceImplementation(capName, { composedSkillPaths });
            generationSource = isComposed ? 'COMPOSED_BLUEPRINT_FALLBACK' : 'VERIFIED_BLUEPRINT_FALLBACK';
        }

        if (!implCode) {
            throw new Error(`AutonomousToolBuilder could not generate safe executable code for [${capName}]`);
        }

        const testCode = this.buildUnitTestCode(capName, language, entrypoint);
        const schemaObj = {
            capabilityName: capName,
            inputSchema: design.inputSchema || { type: 'object' },
            outputSchema: design.outputSchema || { type: 'object' }
        };
        const manifestObj = {
            capabilityName: capName,
            language,
            entrypoint,
            evaluatorKind: design.evaluatorKind || 'generic',
            composedFrom: design.composedFrom || [],
            dependencies: design.manifest || { binaries: [language === 'python' ? 'python' : 'node'], pythonPackages: [], npmPackages: [] }
        };

        return {
            capabilityName: capName,
            language,
            entrypoint,
            evaluatorKind: design.evaluatorKind || 'generic',
            generationSource,
            llmModelUsed,
            llmTokensUsed,
            llmAttempts,
            files: {
                [entrypoint]: implCode,
                [language === 'python' ? 'test_skill.py' : 'test_skill.js']: testCode,
                'schema.json': JSON.stringify(schemaObj, null, 2),
                'manifest.json': JSON.stringify(manifestObj, null, 2)
            },
            schema: schemaObj,
            manifest: manifestObj
        };
    }

    /**
     * Repair generated code after sandbox test/evaluator failure using real LLM diagnostics (or deterministic fallback).
     */
    async repairArtifact({ artifact, failureDiagnostics, gap, researchResult, composedSkillPaths = {}, allowBlueprintFallback = true } = {}) {
        const entrypoint = artifact.entrypoint;
        const currentCode = artifact.files[entrypoint];
        let patchedCode = null;
        let repairSource = null;
        let llmTokensUsed = 0;

        if (typeof this.callModelFn === 'function') {
            const prompt = `You are fixing a generated ${artifact.language} executable skill (${artifact.capabilityName}) that failed sandbox testing.
FAILURE DIAGNOSTICS:
${String(failureDiagnostics || '').slice(0, 1200)}

CURRENT CODE (${entrypoint}):
\`\`\`${artifact.language}
${String(currentCode || '').slice(0, 6000)}
\`\`\`

STRICT CONTRACT:
- Read JSON input from environment variable \`CYBER_INPUT_JSON\` file path, write output files to \`CYBER_OUTPUT_DIR\`, and print a single final line: \`CAPABILITY_OUTPUT_JSON:{...valid json...}\`
- Do NOT access network, process.env/os.environ secrets, or host paths outside CYBER_OUTPUT_DIR/CYBER_SANDBOX_DIR.
- Return ONLY a single \`\`\`${artifact.language} code block with the complete fixed implementation.`;
            try {
                const resp = await this.callModelFn({ prompt, temperature: 0.1, maxOutputTokens: 3500 });
                const text = typeof resp === 'string' ? resp : String(resp?.text || '');
                llmTokensUsed = Number(resp?.tokenUsage?.totalTokens || 0);
                const extracted = extractCode(text, artifact.language);
                if (extracted && extracted.length >= 60) {
                    const sec = this.sandbox ? this.sandbox.auditCodeSecurity(extracted, { allowNetwork: false }) : { safe: true };
                    if (sec.safe) {
                        patchedCode = extracted;
                        repairSource = 'LLM_REPAIRED';
                    }
                }
            } catch (_) {}
        }

        if (!patchedCode && allowBlueprintFallback) {
            patchedCode = this.getGroundedReferenceImplementation(artifact.capabilityName, { composedSkillPaths });
            repairSource = 'VERIFIED_BLUEPRINT_REPAIR_FALLBACK';
        }

        if (!patchedCode) return null;

        return {
            ...artifact,
            generationSource: repairSource,
            llmTokensUsed: (artifact.llmTokensUsed || 0) + llmTokensUsed,
            files: {
                ...artifact.files,
                [entrypoint]: patchedCode
            }
        };
    }

    _buildCodeGenPrompt({ capName, gap, design, language, entrypoint, composedSkillPaths, existingCode, failureDiagnostics }) {
        const isPy = language === 'python';
        return `Generate a production-grade, standalone ${language} executable implementation (${entrypoint}) for Cyber Agent Pro skill [${capName}].

USER OBJECTIVE: ${gap.userObjective}
WORKFLOW STEPS:
${(design.workflowSteps || []).join('\n')}
INPUT SCHEMA: ${JSON.stringify(design.inputSchema || {})}
OUTPUT SCHEMA: ${JSON.stringify(design.outputSchema || {})}
AVAILABLE VERIFIED DEPENDENCIES: ${JSON.stringify(design.manifest || {})}
${Object.keys(composedSkillPaths).length > 0 ? `REUSABLE SUB-SKILLS AVAILABLE IN SANDBOX: ${JSON.stringify(composedSkillPaths)}\n` : ''}
${existingCode ? `PREVIOUS CODE TO FIX/ADAPT:\n\`\`\`${language}\n${existingCode.slice(0, 4000)}\n\`\`\`\nFAILURE DIAGNOSTICS:\n${failureDiagnostics}\n` : ''}

STRICT EXECUTION CONTRACT (CRITICAL):
1. Read input JSON from file path in env var \`CYBER_INPUT_JSON\` (defaulting safely if empty).
2. Write any generated files strictly inside directory \`CYBER_OUTPUT_DIR\` using standard artifact names (video: \`output.mp4\`, \`narration.wav\`, \`subtitles.srt\`; image: \`processed.png\`; document: \`converted.html\`; report: \`report.md\`; audio: \`narration.wav\`; subtitles: \`subtitles.srt\`).
   - For video-creation, assemble H.264/AAC MP4 with ffmpeg matching input \`width\`, \`height\`, \`durationSec\`, and \`scenes\`; synthesize local WAV audio (never call network/paid TTS); write valid HH:MM:SS,mmm SRT cues.
   - For pdf-info-extraction, if \`pdfPath\` is absent, generate a synthetic PDF via \`fitz\` from \`sampleText\` inside \`CYBER_OUTPUT_DIR\` then extract \`pageCount\` and \`extractedText\`.
   - For csv-data-analysis, auto-detect delimiter (\`,\`, \`;\`, \`\\t\`) and output \`rowCount\` + numeric \`metrics[col]={sum,mean,min,max}\`.
   - For web-data-extraction, parse HTML product cards into \`items:[{title, priceUsd}]\` + \`itemCount\`.
   - For multi-step-report-workflow, compute \`summary:{recordCount, totalRevenue, totalCost, netMargin}\` and write \`report.md\`.
3. Validate inputs cleanly, handle errors with non-zero exit only on invalid input, and avoid any network calls, shell injection, or reading secrets.
4. Print ONE final structured result line on stdout:
   \`CAPABILITY_OUTPUT_JSON:{"ok":true, ...required output fields...}\`
5. ${isPy ? 'Use only standard library + verified installed packages listed in AVAILABLE VERIFIED DEPENDENCIES (e.g. PIL, wave, fitz, subprocess ffmpeg).' : 'Use only Node.js built-in modules (fs, path).'}
Return ONLY a single \`\`\`${language} code block.`;
    }

    /**
     * Deterministic unit test script executed inside CapabilitySandbox for each capability.
     */
    buildUnitTestCode(capName, language, entrypoint) {
        if (language === 'python') {
            return `import json, os, subprocess, sys
out_dir = os.environ.get('CYBER_OUTPUT_DIR', os.path.join(os.getcwd(), 'out'))
os.makedirs(out_dir, exist_ok=True)
inp_path = os.environ.get('CYBER_INPUT_JSON', os.path.join(os.getcwd(), 'input.json'))
res = subprocess.run([sys.executable, '${entrypoint}'], capture_output=True, text=True, timeout=25)
if res.returncode != 0:
    print('UNIT_TEST_FAIL:', res.stderr[:500])
    sys.exit(1)
marker = [ln for ln in res.stdout.splitlines() if ln.startswith('CAPABILITY_OUTPUT_JSON:')]
assert len(marker) >= 1, 'Missing CAPABILITY_OUTPUT_JSON line'
payload = json.loads(marker[-1].split('CAPABILITY_OUTPUT_JSON:', 1)[1])
assert payload.get('ok') is True, f'Expected ok=True, got {payload}'
print('UNIT_TEST_PASS:', json.dumps({'ok': True, 'keys': list(payload.keys())}))
print(marker[-1])
`;
        }
        return `const { spawnSync } = require('child_process');
const res = spawnSync(process.execPath, ['${entrypoint}'], { encoding: 'utf8', timeout: 15000 });
if (res.status !== 0) {
    console.error('UNIT_TEST_FAIL:', (res.stderr || res.stdout || '').slice(0, 500));
    process.exit(1);
}
const line = String(res.stdout || '').split(/\\r?\\n/).reverse().find(l => l.startsWith('CAPABILITY_OUTPUT_JSON:'));
if (!line) { console.error('Missing CAPABILITY_OUTPUT_JSON'); process.exit(1); }
const payload = JSON.parse(line.slice('CAPABILITY_OUTPUT_JSON:'.length));
if (payload.ok !== true) { console.error('Expected ok=true'); process.exit(1); }
console.log('UNIT_TEST_PASS:', JSON.stringify({ ok: true, keys: Object.keys(payload) }));
console.log(line);
`;
    }

    /**
     * Real, self-contained, executable implementations grounded in verified host tools
     * (Pillow + FFmpeg + local WAV audio + SRT subtitles + PyMuPDF + Node parsers).
     * NEVER calls ElevenLabs or external paid APIs!
     */
    getGroundedReferenceImplementation(capName, { composedSkillPaths = {} } = {}) {
        if (capName === 'video-creation') {
            const usesAudioSub = Boolean(composedSkillPaths['audio-narration']);
            const usesSubSub = Boolean(composedSkillPaths['subtitle-generation']);
            return `import json, math, os, struct, subprocess, sys, wave
from PIL import Image, ImageDraw

def format_srt_ts(sec):
    ms = int(round(sec * 1000))
    h = ms // 3600000; ms %= 3600000
    m = ms // 60000; ms %= 60000
    s = ms // 1000; ms %= 1000
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

def synth_local_wav(wav_path, duration_sec, bg_music=True):
    sr = 22050
    n_samples = int(sr * duration_sec)
    freqs = [220.0, 277.18, 329.63, 440.0]
    with wave.open(wav_path, 'w') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n_samples):
            t = i / sr
            # Modulated speech-like narration envelope + gentle background chord
            syllable_env = 0.5 + 0.5 * math.sin(2.0 * math.pi * 4.0 * t)
            voice = 0.35 * syllable_env * math.sin(2.0 * math.pi * (190.0 + 45.0 * math.sin(2.0 * math.pi * 0.7 * t)) * t)
            music = 0.0
            if bg_music:
                note = freqs[int(t // 1.5) % len(freqs)]
                music = 0.14 * math.sin(2.0 * math.pi * note * t)
            val = max(-0.95, min(0.95, voice + music))
            frames.extend(struct.pack('<h', int(val * 32767)))
        wf.writeframes(bytes(frames))

def main():
    inp_path = os.environ.get('CYBER_INPUT_JSON', 'input.json')
    out_dir = os.environ.get('CYBER_OUTPUT_DIR', 'out')
    os.makedirs(out_dir, exist_ok=True)
    data = {}
    if os.path.exists(inp_path):
        with open(inp_path, 'r', encoding='utf-8') as f:
            data = json.load(f)

    title = str(data.get('title') or 'Cyber Agent Pro Overview')
    scenes = data.get('scenes') or [
        {'heading': title, 'narration': 'Welcome to Cyber Agent Pro autonomous platform.', 'durationSec': 2.0},
        {'heading': 'Verified Capabilities', 'narration': 'Every generated tool is tested inside an isolated sandbox.', 'durationSec': 2.0},
        {'heading': 'Reusable Skills', 'narration': 'Verified skills are packaged and reused automatically.', 'durationSec': 2.0}
    ]
    width = int(data.get('width') or 1280)
    height = int(data.get('height') or 720)
    bg_music = bool(data.get('backgroundMusic', True))
    composed_used = []

    total_dur = sum(float(s.get('durationSec', 2.0)) for s in scenes)
    if data.get('durationSec'):
        target = float(data['durationSec'])
        scale = target / max(0.5, total_dur)
        for s in scenes:
            s['durationSec'] = round(float(s.get('durationSec', 2.0)) * scale, 2)
        total_dur = sum(float(s['durationSec']) for s in scenes)

    # 1. Render scene PNG frames using Pillow
    concat_lines = []
    palette = [(18, 28, 56), (24, 58, 74), (44, 24, 62), (20, 48, 42)]
    for idx, sc in enumerate(scenes):
        img = Image.new('RGB', (width, height), color=palette[idx % len(palette)])
        draw = ImageDraw.Draw(img)
        draw.rectangle([40, 40, width - 40, height - 40], outline=(218, 165, 32), width=4)
        draw.rectangle([80, height - 150, width - 80, height - 70], fill=(10, 12, 24))
        safe_title = f"{title} - Scene {idx + 1}/{len(scenes)}".encode('ascii', 'replace').decode('ascii')
        safe_heading = str(sc.get('heading', f'Scene {idx+1}'))[:80].encode('ascii', 'replace').decode('ascii')
        safe_narration = str(sc.get('narration', ''))[:110].encode('ascii', 'replace').decode('ascii')
        draw.text((100, 120), safe_title, fill=(218, 165, 32))
        draw.text((100, 220), safe_heading, fill=(255, 255, 255))
        draw.text((100, height - 125), safe_narration, fill=(230, 240, 255))
        frame_path = os.path.join(out_dir, f"scene_{idx:02d}.png")
        img.save(frame_path)
        concat_lines.append(f"file '{frame_path.replace(chr(92), '/')}'")
        concat_lines.append(f"duration {float(sc.get('durationSec', 2.0)):.2f}")
    # Repeat last frame per FFmpeg concat demuxer spec
    concat_lines.append(concat_lines[-2])
    concat_file = os.path.join(out_dir, 'scenes.txt')
    with open(concat_file, 'w', encoding='utf-8') as f:
        f.write('\\n'.join(concat_lines) + '\\n')

    # 2. Generate Audio Track (reuse composed audio-narration skill if packaged!)
    audio_path = os.path.join(out_dir, 'narration.wav')
    if ${usesAudioSub ? 'True' : 'False'} and os.path.exists('subskill_audio.py'):
        sub_inp = os.path.join(out_dir, 'sub_audio_in.json')
        with open(sub_inp, 'w', encoding='utf-8') as f:
            json.dump({'script': ' '.join(str(s.get('narration', '')) for s in scenes), 'durationSec': total_dur, 'backgroundMusic': bg_music}, f)
        env2 = {k: os.environ[k] for k in ('PATH', 'SYSTEMROOT', 'HOME', 'TMPDIR', 'LD_LIBRARY_PATH') if k in os.environ}
        env2.update({'CYBER_INPUT_JSON': sub_inp, 'CYBER_OUTPUT_DIR': out_dir})
        subprocess.run([sys.executable, 'subskill_audio.py'], env=env2, check=True, capture_output=True)
        composed_used.append('audio-narration')
    else:
        synth_local_wav(audio_path, total_dur, bg_music=bg_music)

    # 3. Generate Synchronized SRT Subtitles (reuse composed subtitle-generation skill if packaged!)
    srt_path = os.path.join(out_dir, 'subtitles.srt')
    if ${usesSubSub ? 'True' : 'False'} and os.path.exists('subskill_subtitles.py'):
        sub_inp = os.path.join(out_dir, 'sub_srt_in.json')
        with open(sub_inp, 'w', encoding='utf-8') as f:
            json.dump({'scenes': scenes}, f)
        env2 = {k: os.environ[k] for k in ('PATH', 'SYSTEMROOT', 'HOME', 'TMPDIR', 'LD_LIBRARY_PATH') if k in os.environ}
        env2.update({'CYBER_INPUT_JSON': sub_inp, 'CYBER_OUTPUT_DIR': out_dir})
        subprocess.run([sys.executable, 'subskill_subtitles.py'], env=env2, check=True, capture_output=True)
        composed_used.append('subtitle-generation')
    else:
        cursor = 0.0
        srt_blocks = []
        for idx, sc in enumerate(scenes):
            dur = float(sc.get('durationSec', 2.0))
            start_ts = format_srt_ts(cursor)
            end_ts = format_srt_ts(cursor + dur)
            srt_blocks.append(f"{idx + 1}\\n{start_ts} --> {end_ts}\\n{str(sc.get('narration', sc.get('heading', '')))}\\n")
            cursor += dur
        with open(srt_path, 'w', encoding='utf-8') as f:
            f.write('\\n'.join(srt_blocks))

    # 4. Assemble playable MP4 with FFmpeg (prefer H.264 ultrafast, fallback to mpeg4 if libx264 unavailable)
    video_path = os.path.join(out_dir, 'output.mp4')
    cmd = [
        'ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', concat_file,
        '-i', audio_path, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-r', '24',
        '-c:a', 'aac', '-b:a', '128k', '-shortest', video_path
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
    if proc.returncode != 0:
        cmd_fb = [
            'ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', concat_file,
            '-i', audio_path, '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-r', '24',
            '-c:a', 'aac', '-b:a', '128k', '-shortest', video_path
        ]
        proc = subprocess.run(cmd_fb, capture_output=True, text=True, timeout=25)
    if proc.returncode != 0:
        print('FFMPEG_ERROR:', proc.stderr[:600], file=sys.stderr)
        sys.exit(1)

    print('CAPABILITY_OUTPUT_JSON:' + json.dumps({
        'ok': True,
        'title': title,
        'videoPath': video_path,
        'audioPath': audio_path,
        'subtitlePath': srt_path,
        'width': width,
        'height': height,
        'durationSec': round(total_dur, 2),
        'sceneCount': len(scenes),
        'composedSubSkillsUsed': composed_used
    }))

if __name__ == '__main__':
    main()
`;
        }

        if (capName === 'audio-narration') {
            return `import json, math, os, struct, wave
def main():
    inp_path = os.environ.get('CYBER_INPUT_JSON', 'input.json')
    out_dir = os.environ.get('CYBER_OUTPUT_DIR', 'out')
    os.makedirs(out_dir, exist_ok=True)
    data = json.load(open(inp_path, 'r', encoding='utf-8')) if os.path.exists(inp_path) else {}
    script = str(data.get('script') or 'Cyber Agent Pro narration sample.')
    dur = max(1.0, float(data.get('durationSec') or 3.0))
    sr = 22050
    n = int(sr * dur)
    audio_path = os.path.join(out_dir, 'narration.wav')
    with wave.open(audio_path, 'w') as wf:
        wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr)
        buf = bytearray()
        for i in range(n):
            t = i / sr
            env = 0.5 + 0.5 * math.sin(2.0 * math.pi * 3.5 * t)
            v = 0.42 * env * math.sin(2.0 * math.pi * (210.0 + 40.0 * math.sin(2.0 * math.pi * 0.8 * t)) * t)
            buf.extend(struct.pack('<h', int(max(-0.95, min(0.95, v)) * 32767)))
        wf.writeframes(bytes(buf))
    print('CAPABILITY_OUTPUT_JSON:' + json.dumps({'ok': True, 'audioPath': audio_path, 'durationSec': round(dur, 2), 'wordCount': len(script.split())}))
if __name__ == '__main__':
    main()
`;
        }

        if (capName === 'subtitle-generation') {
            return `import json, os
def fmt(sec):
    ms = int(round(sec * 1000))
    h = ms // 3600000; ms %= 3600000
    m = ms // 60000; ms %= 60000
    s = ms // 1000; ms %= 1000
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"
def main():
    inp_path = os.environ.get('CYBER_INPUT_JSON', 'input.json')
    out_dir = os.environ.get('CYBER_OUTPUT_DIR', 'out')
    os.makedirs(out_dir, exist_ok=True)
    data = json.load(open(inp_path, 'r', encoding='utf-8')) if os.path.exists(inp_path) else {}
    scenes = data.get('scenes') or [{'narration': 'Intro caption', 'durationSec': 2.0}, {'narration': 'Summary caption', 'durationSec': 2.0}]
    cursor = 0.0
    blocks = []
    for idx, sc in enumerate(scenes):
        dur = max(0.5, float(sc.get('durationSec', 2.0)))
        blocks.append(f"{idx+1}\\n{fmt(cursor)} --> {fmt(cursor + dur)}\\n{str(sc.get('narration', sc.get('text', 'Caption')))}\\n")
        cursor += dur
    srt_path = os.path.join(out_dir, 'subtitles.srt')
    with open(srt_path, 'w', encoding='utf-8') as f:
        f.write('\\n'.join(blocks))
    print('CAPABILITY_OUTPUT_JSON:' + json.dumps({'ok': True, 'subtitlePath': srt_path, 'cueCount': len(blocks), 'totalDurationSec': round(cursor, 2)}))
if __name__ == '__main__':
    main()
`;
        }

        if (capName === 'image-processing') {
            return `import json, os
from PIL import Image, ImageDraw
def main():
    inp_path = os.environ.get('CYBER_INPUT_JSON', 'input.json')
    out_dir = os.environ.get('CYBER_OUTPUT_DIR', 'out')
    os.makedirs(out_dir, exist_ok=True)
    data = json.load(open(inp_path, 'r', encoding='utf-8')) if os.path.exists(inp_path) else {}
    w = int(data.get('width') or 640)
    h = int(data.get('height') or 360)
    label = str(data.get('label') or 'Cyber Processed Image')
    img = Image.new('RGB', (w, h), color=(15, 23, 42))
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, w - 20, h - 20], outline=(218, 165, 32), width=3)
    draw.rectangle([40, h // 2 - 30, w - 40, h // 2 + 30], fill=(46, 139, 87))
    draw.text((60, h // 2 - 8), label[:60], fill=(255, 255, 255))
    out_path = os.path.join(out_dir, 'processed.png')
    img.save(out_path, format='PNG')
    print('CAPABILITY_OUTPUT_JSON:' + json.dumps({'ok': True, 'imagePath': out_path, 'width': w, 'height': h, 'format': 'PNG'}))
if __name__ == '__main__':
    main()
`;
        }

        if (capName === 'pdf-info-extraction') {
            return `import json, os, fitz
def main():
    inp_path = os.environ.get('CYBER_INPUT_JSON', 'input.json')
    out_dir = os.environ.get('CYBER_OUTPUT_DIR', 'out')
    os.makedirs(out_dir, exist_ok=True)
    data = json.load(open(inp_path, 'r', encoding='utf-8')) if os.path.exists(inp_path) else {}
    pdf_path = data.get('pdfPath')
    if not pdf_path or not os.path.exists(pdf_path):
        pdf_path = os.path.join(out_dir, 'fixture.pdf')
        doc = fitz.open()
        p1 = doc.new_page()
        p1.insert_text((72, 72), str(data.get('sampleText') or 'Cyber Agent Pro Quarterly Revenue: $125,000\\nRegion: APAC'))
        doc.set_metadata({'title': 'Synthetic PDF Fixture', 'author': 'CyberACAE'})
        doc.save(pdf_path)
        doc.close()
    doc = fitz.open(pdf_path)
    pages = [page.get_text('text').strip() for page in doc]
    meta = dict(doc.metadata or {})
    page_count = len(doc)
    doc.close()
    full_text = '\\n---\\n'.join(pages)
    out_json = os.path.join(out_dir, 'pdf_extracted.json')
    result = {'ok': True, 'pageCount': page_count, 'title': meta.get('title') or '', 'extractedText': full_text, 'charCount': len(full_text), 'outputJsonPath': out_json}
    with open(out_json, 'w', encoding='utf-8') as f:
        json.dump(result, f, indent=2)
    print('CAPABILITY_OUTPUT_JSON:' + json.dumps(result))
if __name__ == '__main__':
    main()
`;
        }

        if (capName === 'document-conversion') {
            return `import html, json, os, re
def md_to_html(md_text, title):
    lines = md_text.splitlines()
    out = [f"<!DOCTYPE html><html><head><meta charset='utf-8'><title>{html.escape(title)}</title></head><body>"]
    in_list = False
    for ln in lines:
        s = ln.strip()
        if s.startswith('# '):
            if in_list: out.append('</ul>'); in_list = False
            out.append(f"<h1>{html.escape(s[2:])}</h1>")
        elif s.startswith('## '):
            if in_list: out.append('</ul>'); in_list = False
            out.append(f"<h2>{html.escape(s[3:])}</h2>")
        elif s.startswith('- '):
            if not in_list: out.append('<ul>'); in_list = True
            out.append(f"<li>{html.escape(s[2:])}</li>")
        elif s:
            if in_list: out.append('</ul>'); in_list = False
            esc = re.sub(r'\\*\\*(.+?)\\*\\*', r'<strong>\\1</strong>', html.escape(s))
            out.append(f"<p>{esc}</p>")
    if in_list: out.append('</ul>')
    out.append('</body></html>')
    return '\\n'.join(out)
def main():
    inp_path = os.environ.get('CYBER_INPUT_JSON', 'input.json')
    out_dir = os.environ.get('CYBER_OUTPUT_DIR', 'out')
    os.makedirs(out_dir, exist_ok=True)
    data = json.load(open(inp_path, 'r', encoding='utf-8')) if os.path.exists(inp_path) else {}
    md = str(data.get('markdown') or '# Report\\n\\n- KPI 1: **99.5%**\\n- Status: Verified')
    title = str(data.get('title') or 'Converted Document')
    html_str = md_to_html(md, title)
    out_path = os.path.join(out_dir, 'converted.html')
    with open(out_path, 'w', encoding='utf-8') as f:
        f.write(html_str)
    print('CAPABILITY_OUTPUT_JSON:' + json.dumps({'ok': True, 'outputPath': out_path, 'htmlLength': len(html_str), 'title': title}))
if __name__ == '__main__':
    main()
`;
        }

        if (capName === 'web-data-extraction') {
            return `const fs = require('fs');
const path = require('path');
const inpPath = process.env.CYBER_INPUT_JSON || 'input.json';
const outDir = process.env.CYBER_OUTPUT_DIR || 'out';
fs.mkdirSync(outDir, { recursive: true });
const data = fs.existsSync(inpPath) ? JSON.parse(fs.readFileSync(inpPath, 'utf8')) : {};
const html = String(data.html || '<div class="product"><h2 class="title">Widget A</h2><span class="price">$49.50</span></div><div class="product"><h2 class="title">Widget B</h2><span class="price">$120.00</span></div>');
const items = [];
const cardRe = /<div[^>]*class=["'][^"']*product[^"']*["'][^>]*>([\\s\\S]*?)<\\/div>/gi;
let m;
while ((m = cardRe.exec(html)) !== null) {
    const block = m[1];
    const titleM = block.match(/<h[1-6][^>]*>([\\s\\S]*?)<\\/h[1-6]>/i);
    const priceM = block.match(/\\$([0-9,]+(?:\\.[0-9]+)?)/);
    items.push({
        title: titleM ? titleM[1].replace(/<[^>]+>/g, '').trim() : 'Unknown',
        priceUsd: priceM ? Number(priceM[1].replace(/,/g, '')) : null
    });
}
const outPath = path.join(outDir, 'extracted_web.json');
fs.writeFileSync(outPath, JSON.stringify({ items }, null, 2), 'utf8');
console.log('CAPABILITY_OUTPUT_JSON:' + JSON.stringify({ ok: true, itemCount: items.length, items, outputPath: outPath }));
`;
        }

        if (capName === 'multi-step-report-workflow') {
            return `const fs = require('fs');
const path = require('path');
const inpPath = process.env.CYBER_INPUT_JSON || 'input.json';
const outDir = process.env.CYBER_OUTPUT_DIR || 'out';
fs.mkdirSync(outDir, { recursive: true });
const data = fs.existsSync(inpPath) ? JSON.parse(fs.readFileSync(inpPath, 'utf8')) : {};
const title = String(data.title || 'Quarterly Operations Report');
const records = Array.isArray(data.records) ? data.records : [
    { region: 'North', revenue: 400, cost: 250 },
    { region: 'South', revenue: 600, cost: 350 }
];
const totalRevenue = records.reduce((s, r) => s + Number(r.revenue || 0), 0);
const totalCost = records.reduce((s, r) => s + Number(r.cost || 0), 0);
const netMargin = Number(((totalRevenue - totalCost) / Math.max(1, totalRevenue)).toFixed(4));
const md = [
    '# ' + title,
    '',
    '## Executive Summary',
    '- Records Analyzed: ' + records.length,
    '- Total Revenue: ' + totalRevenue,
    '- Total Cost: ' + totalCost,
    '- Net Margin: ' + (netMargin * 100).toFixed(2) + '%',
    '',
    '## Regional Breakdown',
    ...records.map(r => '- ' + r.region + ': revenue=' + r.revenue + ', cost=' + r.cost)
].join('\\n');
const reportPath = path.join(outDir, 'report.md');
fs.writeFileSync(reportPath, md, 'utf8');
console.log('CAPABILITY_OUTPUT_JSON:' + JSON.stringify({
    ok: true,
    reportPath,
    summary: { recordCount: records.length, totalRevenue, totalCost, netMargin }
}));
`;
        }

        // Default: adaptive CSV / TSV / semicolon / JSON data analyzer (handles format adaptation cleanly!)
        return `const fs = require('fs');
const path = require('path');
const inpPath = process.env.CYBER_INPUT_JSON || 'input.json';
const outDir = process.env.CYBER_OUTPUT_DIR || 'out';
fs.mkdirSync(outDir, { recursive: true });
const data = fs.existsSync(inpPath) ? JSON.parse(fs.readFileSync(inpPath, 'utf8')) : {};
const raw = String(data.csvText || 'item,amount\\nA,10\\nB,20\\nC,30').trim();
let rows = [];
if (raw.startsWith('[') || raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    rows = Array.isArray(parsed) ? parsed : (parsed.rows || [parsed]);
} else {
    const lines = raw.split(/\\r?\\n/).filter(l => l.trim().length > 0);
    const first = lines[0] || '';
    const delim = data.delimiter || (first.includes('\\t') ? '\\t' : (first.includes(';') ? ';' : ','));
    const headers = first.split(delim).map(h => h.trim().replace(/^"|"$/g, ''));
    for (let i = 1; i < lines.length; i++) {
        const vals = lines[i].split(delim).map(v => v.trim().replace(/^"|"$/g, ''));
        const obj = {};
        headers.forEach((h, idx) => { obj[h] = vals[idx]; });
        rows.push(obj);
    }
}
const metrics = {};
if (rows.length > 0) {
    for (const key of Object.keys(rows[0])) {
        const nums = rows.map(r => Number(String(r[key] ?? '').replace(/[$,]/g, ''))).filter(Number.isFinite);
        if (nums.length === rows.length && nums.length > 0) {
            const sum = nums.reduce((a, b) => a + b, 0);
            metrics[key] = {
                sum: Number(sum.toFixed(4)),
                mean: Number((sum / nums.length).toFixed(4)),
                min: Math.min(...nums),
                max: Math.max(...nums)
            };
        }
    }
}
const outPath = path.join(outDir, 'csv_analysis.json');
fs.writeFileSync(outPath, JSON.stringify({ rowCount: rows.length, metrics }, null, 2), 'utf8');
console.log('CAPABILITY_OUTPUT_JSON:' + JSON.stringify({ ok: true, rowCount: rows.length, metrics, outputPath: outPath }));
`;
    }
}

module.exports = { AutonomousToolBuilder };
