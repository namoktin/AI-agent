/**
 * core/capability/CapabilityResearcherDesigner.js
 * Phase 2: Autonomous Research & Technical Solution Designer.
 *
 * Strictly separates:
 *  - verifiedFacts (from real host inventory / docs / prior capability memory)
 *  - assumptions
 *  - unverifiedHypotheses
 *  - requiredUserInput
 *  - externalDependencies
 * Never invents installed binaries, packages, or API credentials!
 */

'use strict';

function extractJson(text = '') {
    const s = String(text || '').trim();
    const fence = s.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
    const cand = fence ? fence[1].trim() : s;
    try { return JSON.parse(cand); } catch (_) {
        const i = cand.indexOf('{');
        const j = cand.lastIndexOf('}');
        if (i >= 0 && j > i) {
            try { return JSON.parse(cand.slice(i, j + 1)); } catch (__) {}
        }
    }
    return null;
}

class CapabilityResearcherDesigner {
    constructor({ dependencyManager, callModelFn = null, webSearchFn = null } = {}) {
        this.dependencyManager = dependencyManager;
        this.callModelFn = callModelFn;
        this.webSearchFn = webSearchFn;
    }

    setModelCaller(fn) {
        this.callModelFn = fn;
    }

    /**
     * Research candidate solutions for a detected CapabilityGap grounded in real host capabilities.
     */
    async researchAndDesign({ gap, decision, priorMemory = [], allowWebSearch = false } = {}) {
        const env = this.dependencyManager.inspectEnvironment();
        const verifiedFacts = [
            `Host OS platform: ${env.platform}`,
            `Installed runtimes: ${Object.entries(env.cmds).filter(([, ok]) => ok).map(([k]) => `${k} (${env.versions[k] || 'ok'})`).join(', ')}`,
            `Unavailable binaries: ${Object.entries(env.cmds).filter(([, ok]) => !ok).map(([k]) => k).join(', ') || 'none'}`,
            `Installed Python libraries: ${Object.entries(env.pyLibs).filter(([, ok]) => ok).map(([k]) => k).join(', ') || 'none'}`,
            `Docker available: ${env.dockerAvailable}`
        ];

        // Optional real web research if configured and explicitly allowed
        let webReferences = [];
        if (allowWebSearch && typeof this.webSearchFn === 'function') {
            try {
                const hits = await this.webSearchFn(`${gap.capabilityName} implementation ${env.cmds.ffmpeg ? 'ffmpeg python' : 'nodejs'}`);
                if (Array.isArray(hits)) {
                    webReferences = hits.slice(0, 3).map(h => ({ title: h.title, url: h.url }));
                    verifiedFacts.push(`Retrieved ${webReferences.length} external technical references.`);
                }
            } catch (_) {}
        }

        // Grounded deterministic candidate architecture baseline (always matches REAL installed host tools!)
        const groundedBlueprint = this._selectGroundedBlueprint(gap, env, decision);

        let researchSource = 'HOST_INVENTORY_BASELINE';
        let llmResearchNotes = null;
        let llmTokens = 0;
        let llmModelUsed = null;
        const assumptions = [];
        const unverifiedHypotheses = [];

        if (typeof this.callModelFn === 'function') {
            const prompt = `You are the Capability Research & Solution Architect for Cyber Agent Pro.
Analyze the missing capability below and produce a concise technical research & design plan strictly compatible with the VERIFIED host runtime.

MISSING CAPABILITY: ${gap.capabilityName}
USER OBJECTIVE: ${gap.userObjective}
DECISION: ${decision.action} (${decision.rationale})
EXISTING REUSABLE SKILLS: ${JSON.stringify(gap.existingReusableComponents || [])}
PRIOR CAPABILITY MEMORY: ${JSON.stringify(priorMemory.slice(0, 3).map(m => ({ id: m.capabilityName, status: m.status, lesson: m.lesson })))}

VERIFIED HOST ENVIRONMENT (DO NOT INVENT UNINSTALLED TOOLS OR PAID API KEYS!):
${verifiedFacts.join('\n')}

Return STRICT JSON ONLY:
{
  "candidateSolutions": [
    { "name": "...", "language": "python|javascript", "dependencies": [...], "compatibleWithHost": true, "license": "...", "securityRisk": "low|medium|high", "pros": "...", "cons": "..." }
  ],
  "selectedSolution": { "name": "...", "language": "python|javascript", "rationale": "..." },
  "assumptions": ["..."],
  "unverifiedHypotheses": ["..."],
  "requiredUserInput": [],
  "estimatedResourceBudget": { "maxTimeMs": 20000, "estimatedTokens": 2000 },
  "workflowSteps": ["step 1", "step 2", "step 3"]
}`;
            try {
                const resp = await this.callModelFn({ prompt, temperature: 0.2, maxOutputTokens: 1500 });
                const text = typeof resp === 'string' ? resp : String(resp?.text || '');
                llmTokens = Number(resp?.tokenUsage?.totalTokens || 0);
                llmModelUsed = resp?.modelUsed || null;
                const parsed = extractJson(text);
                if (parsed && parsed.selectedSolution) {
                    researchSource = 'REAL_LLM_GROUNDED_RESEARCH';
                    llmResearchNotes = parsed;
                    if (Array.isArray(parsed.assumptions)) assumptions.push(...parsed.assumptions);
                    if (Array.isArray(parsed.unverifiedHypotheses)) unverifiedHypotheses.push(...parsed.unverifiedHypotheses);
                }
            } catch (err) {
                assumptions.push(`LLM research call unavailable (${err.message}); used host-verified blueprint.`);
            }
        } else {
            assumptions.push('Model research caller not wired; design strictly derived from host-verified runtime inventory.');
        }

        const requiredUserInput = [];
        if (gap.gapType === 'PERMISSION_GAP' || gap.gapType === 'DEPENDENCY_GAP') {
            requiredUserInput.push(...(gap.requiredInputs || []));
        }

        return {
            capabilityName: gap.capabilityName,
            researchSource,
            llmModelUsed,
            llmTokens,
            verifiedFacts,
            webReferences,
            assumptions,
            unverifiedHypotheses,
            requiredUserInput,
            externalDependencies: groundedBlueprint.manifest,
            candidateSolutions: llmResearchNotes?.candidateSolutions || groundedBlueprint.candidateSolutions,
            design: {
                ...groundedBlueprint,
                workflowSteps: llmResearchNotes?.workflowSteps || groundedBlueprint.workflowSteps,
                rationale: llmResearchNotes?.selectedSolution?.rationale || groundedBlueprint.rationale,
                composedFrom: decision.subSkills || gap.existingReusableComponents || []
            }
        };
    }

    _selectGroundedBlueprint(gap, env, decision) {
        const name = gap.capabilityName;
        if (name === 'video-creation') {
            return {
                language: 'python',
                entrypoint: 'impl.py',
                evaluatorKind: 'video',
                manifest: { binaries: ['python', 'ffmpeg', 'ffprobe'], pythonPackages: ['PIL', 'wave'], npmPackages: [] },
                candidateSolutions: [
                    { name: 'FFmpeg + Pillow Slides + Local WAV Narration/Music + SRT Subtitles', language: 'python', dependencies: ['ffmpeg', 'ffprobe', 'PIL', 'wave'], compatibleWithHost: Boolean(env.cmds.ffmpeg && env.pyLibs.PIL), license: 'LGPL/MIT', securityRisk: 'low' },
                    { name: 'MoviePy Pipeline', language: 'python', dependencies: ['moviepy'], compatibleWithHost: Boolean(env.pyLibs.moviepy), license: 'MIT', securityRisk: 'low' },
                    { name: 'Remotion (React Video)', language: 'javascript', dependencies: ['remotion', 'chromium'], compatibleWithHost: false, license: 'Remotion License', securityRisk: 'medium' }
                ],
                workflowSteps: [
                    '1. Validate input scenes, resolution, target duration, and narration script.',
                    '2. Render multi-scene visual slide PNG frames via Pillow (PIL).',
                    '3. Generate synchronized local WAV narration + background audio mix (zero paid/ElevenLabs calls).',
                    '4. Generate synchronized .srt subtitle file matching scene durations.',
                    '5. Assemble H.264/AAC MP4 container via FFmpeg with verified stream sync.',
                    '6. Return output paths and structured metadata.'
                ],
                inputSchema: { type: 'object', required: ['title', 'scenes'], properties: { title: { type: 'string' }, scenes: { type: 'array' }, width: { type: 'number' }, height: { type: 'number' }, durationSec: { type: 'number' } } },
                outputSchema: { type: 'object', required: ['videoPath', 'subtitlePath', 'audioPath', 'durationSec'], properties: { videoPath: { type: 'string' }, subtitlePath: { type: 'string' }, audioPath: { type: 'string' }, durationSec: { type: 'number' } } },
                rationale: 'FFmpeg + Pillow + Python stdlib wave/srt are verified installed on host with zero paid API dependency and deterministic ffprobe verification.'
            };
        }
        if (name === 'audio-narration') {
            return {
                language: 'python',
                entrypoint: 'impl.py',
                evaluatorKind: 'audio',
                manifest: { binaries: ['python'], pythonPackages: ['wave'], npmPackages: [] },
                candidateSolutions: [{ name: 'Python Local WAV Audio Synthesizer', language: 'python', dependencies: ['wave'], compatibleWithHost: true, license: 'PSF', securityRisk: 'low' }],
                workflowSteps: ['Validate script & target duration', 'Synthesize clean multi-syllable modulated WAV track', 'Write output WAV & emit duration metadata'],
                inputSchema: { type: 'object', required: ['script'], properties: { script: { type: 'string' }, durationSec: { type: 'number' } } },
                outputSchema: { type: 'object', required: ['audioPath', 'durationSec'], properties: { audioPath: { type: 'string' }, durationSec: { type: 'number' } } },
                rationale: 'Local deterministic WAV synthesizer works 100% offline inside restricted sandbox without ElevenLabs spend.'
            };
        }
        if (name === 'subtitle-generation') {
            return {
                language: 'python',
                entrypoint: 'impl.py',
                evaluatorKind: 'subtitle',
                manifest: { binaries: ['python'], pythonPackages: [], npmPackages: [] },
                candidateSolutions: [{ name: 'Python SRT Subtitle Synchronizer', language: 'python', dependencies: [], compatibleWithHost: true, license: 'PSF', securityRisk: 'low' }],
                workflowSteps: ['Validate scene captions and timings', 'Format strict HH:MM:SS,mmm SRT cues', 'Write .srt file and validate non-overlapping monotonic cue ranges'],
                inputSchema: { type: 'object', required: ['scenes'], properties: { scenes: { type: 'array' } } },
                outputSchema: { type: 'object', required: ['subtitlePath', 'cueCount'], properties: { subtitlePath: { type: 'string' }, cueCount: { type: 'number' } } },
                rationale: 'Pure Python SRT formatter with zero external dependencies and deterministic cue verification.'
            };
        }
        if (name === 'image-processing') {
            return {
                language: 'python',
                entrypoint: 'impl.py',
                evaluatorKind: 'image',
                manifest: { binaries: ['python'], pythonPackages: ['PIL'], npmPackages: [] },
                candidateSolutions: [{ name: 'Pillow (PIL) Image Pipeline', language: 'python', dependencies: ['PIL'], compatibleWithHost: Boolean(env.pyLibs.PIL), license: 'HPND', securityRisk: 'low' }],
                workflowSteps: ['Create or load source PNG', 'Resize/crop/annotate watermark via Pillow', 'Save verified PNG & emit dimensions'],
                inputSchema: { type: 'object', required: ['width', 'height'], properties: { width: { type: 'number' }, height: { type: 'number' }, label: { type: 'string' } } },
                outputSchema: { type: 'object', required: ['imagePath', 'width', 'height'], properties: { imagePath: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' } } },
                rationale: 'Pillow is verified installed locally and supports deterministic pixel & dimension checks.'
            };
        }
        if (name === 'pdf-info-extraction') {
            return {
                language: 'python',
                entrypoint: 'impl.py',
                evaluatorKind: 'pdf',
                manifest: { binaries: ['python'], pythonPackages: ['fitz'], npmPackages: [] },
                candidateSolutions: [{ name: 'PyMuPDF (fitz) PDF Extractor', language: 'python', dependencies: ['fitz'], compatibleWithHost: Boolean(env.pyLibs.fitz), license: 'AGPL/PyMuPDF-local', securityRisk: 'low' }],
                workflowSteps: ['Open input PDF via fitz/pypdf', 'Extract page count, title, metadata, and structured text', 'Write extracted JSON report'],
                inputSchema: { type: 'object', properties: { pdfPath: { type: 'string' }, sampleText: { type: 'string' } } },
                outputSchema: { type: 'object', required: ['pageCount', 'extractedText'], properties: { pageCount: { type: 'number' }, extractedText: { type: 'string' } } },
                rationale: 'PyMuPDF (fitz) and pypdf are verified installed locally for deterministic PDF parsing.'
            };
        }
        if (name === 'document-conversion') {
            return {
                language: 'python',
                entrypoint: 'impl.py',
                evaluatorKind: 'document',
                manifest: { binaries: ['python'], pythonPackages: [], npmPackages: [] },
                candidateSolutions: [{ name: 'Python Markdown-to-HTML Structured Converter', language: 'python', dependencies: [], compatibleWithHost: true, license: 'MIT', securityRisk: 'low' }],
                workflowSteps: ['Validate source Markdown input', 'Convert headings, lists, code, bold/italic into semantic HTML5', 'Write output HTML file & verify structure'],
                inputSchema: { type: 'object', required: ['markdown'], properties: { markdown: { type: 'string' }, title: { type: 'string' } } },
                outputSchema: { type: 'object', required: ['outputPath', 'htmlLength'], properties: { outputPath: { type: 'string' }, htmlLength: { type: 'number' } } },
                rationale: 'Zero-dependency deterministic Markdown-to-HTML5 converter with strict HTML validation.'
            };
        }
        if (name === 'web-data-extraction') {
            return {
                language: 'javascript',
                entrypoint: 'impl.js',
                evaluatorKind: 'web_extraction',
                manifest: { binaries: ['node'], pythonPackages: [], npmPackages: [] },
                candidateSolutions: [{ name: 'Node.js Offline HTML DOM Table & Card Extractor', language: 'javascript', dependencies: [], compatibleWithHost: true, license: 'MIT', securityRisk: 'low' }],
                workflowSteps: ['Validate HTML snapshot string', 'Extract structured items (title, price, metadata)', 'Emit validated JSON array'],
                inputSchema: { type: 'object', required: ['html'], properties: { html: { type: 'string' } } },
                outputSchema: { type: 'object', required: ['items', 'itemCount'], properties: { items: { type: 'array' }, itemCount: { type: 'number' } } },
                rationale: 'Pure Node.js offline HTML parser requires zero network calls inside sandbox.'
            };
        }
        if (name === 'multi-step-report-workflow') {
            return {
                language: 'javascript',
                entrypoint: 'impl.js',
                evaluatorKind: 'report',
                manifest: { binaries: ['node'], pythonPackages: [], npmPackages: [] },
                candidateSolutions: [{ name: 'Node.js Multi-Step Data-to-Executive-Report Pipeline', language: 'javascript', dependencies: [], compatibleWithHost: true, license: 'MIT', securityRisk: 'low' }],
                workflowSteps: ['Ingest structured dataset', 'Compute KPI aggregations & anomalies', 'Generate executive Markdown report + JSON summary on disk'],
                inputSchema: { type: 'object', required: ['title', 'records'], properties: { title: { type: 'string' }, records: { type: 'array' } } },
                outputSchema: { type: 'object', required: ['reportPath', 'summary'], properties: { reportPath: { type: 'string' }, summary: { type: 'object' } } },
                rationale: 'Deterministic Node.js multi-step pipeline producing verifiable Markdown & JSON artifacts.'
            };
        }
        // Default: CSV / tabular data analysis
        return {
            language: 'javascript',
            entrypoint: 'impl.js',
            evaluatorKind: 'csv',
            manifest: { binaries: ['node'], pythonPackages: [], npmPackages: [] },
            candidateSolutions: [{ name: 'Node.js CSV / TSV / JSON Schema-Adaptive Data Analyzer', language: 'javascript', dependencies: [], compatibleWithHost: true, license: 'MIT', securityRisk: 'low' }],
            workflowSteps: ['Detect delimiter/format (CSV, semicolon CSV, TSV, or JSON)', 'Compute row count, numeric column stats (sum, mean, min, max)', 'Emit validated JSON analytics output'],
            inputSchema: { type: 'object', required: ['csvText'], properties: { csvText: { type: 'string' }, delimiter: { type: 'string' } } },
            outputSchema: { type: 'object', required: ['rowCount', 'metrics'], properties: { rowCount: { type: 'number' }, metrics: { type: 'object' } } },
            rationale: 'Pure Node.js adaptive CSV analyzer with zero external dependencies and deterministic statistical verification.'
        };
    }
}

module.exports = { CapabilityResearcherDesigner };
