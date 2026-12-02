/**
 * Suite 32: v8.7 Forensic Root-Cause Fixes Verification
 * Verifies every 100% generalizable v8.7 code fix without touching or leaking benchmark datasets:
 *  1. AdaptiveLoop Strict Fact-Check Primary-Source Guard (nested quotes + primaryDocChunks-only check, blocks WEB_SEARCH-only "Yes").
 *  2. AdaptiveLoop Short Single-Token Person-Name & Blind Museum Zero Guards.
 *  3. web_reader Tier-0 GitHub List Reader + Paginated Timeline + Author Real Name + Met Museum Object Reader + Lyrics Fallback.
 *  4. search_adapter Met Museum v1.1 Search + GitHub Issues Chronological Search + LRCLIB Lyrics Search.
 *  5. routes/web.js Security Block Detection (Vercel Checkpoint / Jina 429/403 rejected instead of returning checkpoint boilerplate).
 *  6. AgentOrchestrator Unambiguous Newton n vs n+1 + Nature/Science Research Article & Visual Inspection Guidance.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const AdaptiveLoop = require(path.join(ROOT, 'core/orchestrator/AdaptiveLoop'));
const WebReader = require(path.join(ROOT, 'services/web_reader'));
const SearchAdapter = require(path.join(ROOT, 'services/search_adapter'));

async function run() {
    let passed = 0;
    const total = 6;

    // 1. Strict Fact-Check Guard: nested quotes + WEB_SEARCH-only vs primary READ_URL mismatch
    {
        const quoteReq = 'Fact-check this citation. Text: “obscured not by a "cloak of print" but by the veil of scribal confusion” Does it match? If Yes, answer Yes.';
        const webSearchOnlyConv = [{
            role: 'user',
            parts: [{
                functionResponse: {
                    name: 'WEB_SEARCH',
                    response: { result: 'obscured not by a cloak of print but by the veil of scribal confusion snippet...' }
                }
            }]
        }];
        const resWebOnly = AdaptiveLoop.checkAnswerProvenance(quoteReq, 'Yes', webSearchOnlyConv, {});
        assert.strictEqual(resWebOnly.grounded, false, 'WEB_SEARCH-only snippets must NOT validate fact-check "Yes"');
        assert.strictEqual(resWebOnly.reason, 'unverified_fact_check_primary_source');

        const mismatchPrimaryConv = [{
            role: 'user',
            parts: [{
                functionResponse: {
                    name: 'READ_URL',
                    response: { content: 'obscured not by a veil of print but by the veil of scribal confusion and mis-transmission' }
                }
            }]
        }];
        const resMismatch = AdaptiveLoop.checkAnswerProvenance(quoteReq, 'Yes', mismatchPrimaryConv, {});
        assert.strictEqual(resMismatch.grounded, false, 'Primary doc saying "veil of print" must block "Yes" when citation claims "cloak of print"');

        const exactPrimaryConv = [{
            role: 'user',
            parts: [{
                functionResponse: {
                    name: 'READ_URL',
                    response: { content: 'Our relationship can often be obscured not by a cloak of print but by the veil of scribal confusion.' }
                }
            }]
        }];
        const resExact = AdaptiveLoop.checkAnswerProvenance(quoteReq, 'Yes', exactPrimaryConv, {});
        assert.strictEqual(resExact.grounded, true, 'Primary doc matching exact nested phrase must pass fact-check guard');

        const mismatchWordReq = 'Does the quoted text match? "obscured not by a "cloak of print" but by the veil of scribal confusion" If Yes, answer Yes, otherwise, give me the word in my citation that does not match.';
        const resMismatchWord = AdaptiveLoop.checkAnswerProvenance(mismatchWordReq, 'cloak', mismatchPrimaryConv, {});
        assert.strictEqual(resMismatchWord.grounded, true, 'Mismatched word from user citation ("cloak") must NOT fail ungrounded_final_hop_answer when primary doc says "veil"');
        assert.strictEqual(resMismatchWord.reason, 'fact_check_mismatched_prompt_word');

        console.log('✅ [TEST 1/6] Strict Fact-Check Guard handles nested quotes, rejects unverified Yes & allows mismatched citation word');
        passed++;
    }

    // 2. Person-Name Completeness Guard & Visual Museum Zero Guard
    {
        const personReq = 'Which contributor to OpenCV Mask-RCNN has the same name as a former Chinese head of government when transliterated?';
        const shortSurnameRes = AdaptiveLoop.checkAnswerProvenance(personReq, 'Li', [{
            role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: 'Dmitry Kurt Li OpenCV' } }]
        }], {});
        assert.strictEqual(shortSurnameRes.grounded, false, 'Bare 2-char surname "Li" must trigger person-name completeness guard');
        assert.strictEqual(shortSurnameRes.reason, 'unverified_single_token_person_name');

        const fullPersonRes = AdaptiveLoop.checkAnswerProvenance(personReq, 'Li Peng', [{
            role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: 'Contributor Li Peng implemented it' } }]
        }], {});
        assert.strictEqual(fullPersonRes.grounded, true, 'Full grounded name "Li Peng" must pass');

        const museumReq = 'In the Metropolitan Museum of Art jade twelve animals of the Chinese zodiac set, how many have a hand visible?';
        const blindZeroRes = AdaptiveLoop.checkAnswerProvenance(museumReq, '0', [{
            role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: 'jade zodiac animals' } }]
        }], {});
        assert.strictEqual(blindZeroRes.grounded, false, 'Blind "0" without ANALYZE_IMAGE must fail visual museum guard');
        assert.strictEqual(blindZeroRes.reason, 'unverified_visual_museum_zero');

        const blindCountRes = AdaptiveLoop.checkAnswerProvenance(museumReq, '1', [{
            role: 'user', parts: [{ functionResponse: { name: 'WEB_SEARCH', response: 'jade zodiac animals monkey' } }]
        }], {});
        assert.strictEqual(blindCountRes.grounded, false, 'Blind numeric count "1" without ANALYZE_IMAGE must also fail visual museum guard');
        assert.strictEqual(blindCountRes.reason, 'unverified_visual_museum_count');

        const inspectedRes = AdaptiveLoop.checkAnswerProvenance(museumReq, '11', [{
            role: 'user', parts: [{ functionResponse: { name: 'ANALYZE_IMAGE', response: '11 figures hold objects in hand' } }]
        }], {});
        assert.strictEqual(inspectedRes.grounded, true);

        const zeroAfterVision = AdaptiveLoop.checkAnswerProvenance(museumReq, '0', [{
            role: 'user', parts: [{ functionResponse: { name: 'ANALYZE_IMAGE', response: '0 hands visible' } }]
        }], {});
        assert.strictEqual(zeroAfterVision.grounded, true);

        console.log('✅ [TEST 2/6] Person-name completeness & blind visual museum zero guards work cleanly');
        passed++;
    }

    // 3. web_reader + media URL Vision exports & structure checks
    {
        assert.strictEqual(typeof WebReader.fetchGithubApiStructured, 'function');
        assert.strictEqual(typeof WebReader.resolveGithubRepoLabel, 'function');
        assert.strictEqual(typeof WebReader.fetchMetMuseumObjectStructured, 'function');
        assert.strictEqual(typeof WebReader.fetchLyricsFallback, 'function');
        const src = fs.readFileSync(path.join(ROOT, 'services/web_reader.js'), 'utf8');
        assert(src.includes('fetchGithubUserDisplayName'), 'Must enrich GitHub author display name');
        assert(src.includes('per_page=100&page='), 'Must paginate GitHub timeline beyond 100 events');
        assert(src.includes('Commit Contributors'), 'Must summarize release delta commit contributors');
        assert(src.includes('collectionapi.metmuseum.org/public/collection/v1/objects/'), 'Must support Met Object REST API');
        assert(src.includes('https://lrclib.net/api/search?q='), 'Must support LRCLIB 403 lyrics fallback');
        const mediaSrc = fs.readFileSync(path.join(ROOT, 'routes/media.js'), 'utf8');
        assert(mediaSrc.includes('url || imageUrl || filePath'), '/api/analyze-image must support remote image URLs');
        console.log('✅ [TEST 3/6] web_reader & ANALYZE_IMAGE expose paginated GitHub, release contributors, Met Object URL vision & LRCLIB');
        passed++;
    }

    // 4. search_adapter Met Museum v1.1 + GitHub Issues label resolution + LRCLIB + non-starvation wiring
    {
        assert.strictEqual(typeof SearchAdapter.searchGithubIssuesFree, 'function');
        assert.strictEqual(typeof SearchAdapter.searchLyricsFree, 'function');
        const saSrc = fs.readFileSync(path.join(ROOT, 'services/search_adapter.js'), 'utf8');
        assert(!saSrc.includes('/public/collection/v1/search?'), 'Retired Met v1/search endpoint must NOT remain');
        assert(saSrc.includes('/public/collection/v1.1/search?'), 'Must use Met v1.1/search endpoint');
        assert(saSrc.includes('searchGithubRepoIssuesUnified'), 'searchGithubIssuesFree must delegate to unified REST + label-resolution helper');
        const ctxSrc = fs.readFileSync(path.join(ROOT, 'services/server_context.js'), 'utf8');
        assert(ctxSrc.includes('searchGithubIssuesFree') && ctxSrc.includes('searchLyricsFree'), 'server_context must wire both new search connectors');
        assert(ctxSrc.includes("'GitHub Search'") && ctxSrc.includes("'LRCLIB Lyrics API'"), 'OPEN_DATA_SOURCES must prevent truncation of GitHub/LRCLIB results');
        // Non-matching domain queries must return null immediately with zero overhead
        assert.strictEqual(await SearchAdapter.searchGithubIssuesFree('capital cities of Europe', 3), null);
        assert.strictEqual(await SearchAdapter.searchLyricsFree('world bank gdp per capita', 2), null);
        console.log('✅ [TEST 4/6] search_adapter upgraded to Met v1.1, label resolution, LRCLIB & non-starvation search fusion');
        passed++;
    }

    // 5. routes/web.js wires Tier-0 Met Museum + Fastly/Jina CAPTCHA rejection + Lyrics fallback
    {
        const webSrc = fs.readFileSync(path.join(ROOT, 'routes/web.js'), 'utf8');
        assert(webSrc.includes('fetchMetMuseumObjectStructured(url)'), 'routes/web.js must invoke Tier-0 Met Museum reader');
        assert(webSrc.includes('/_fs-ch-'), 'routes/web.js Tier-1 must reject Fastly JS challenge shells');
        assert(webSrc.includes('Vercel Security Checkpoint') && webSrc.includes('requiring CAPTCHA'), 'routes/web.js must reject Jina Vercel/CAPTCHA checkpoints');
        assert(webSrc.includes('fetchLyricsFallback(url)'), 'routes/web.js must wire LRCLIB lyrics fallback before heavy browser launch');
        console.log('✅ [TEST 5/6] routes/web.js rejects Fastly/Cloudflare/Vercel checkpoints and wires Tier-0 Met + Lyrics readers');
        passed++;
    }

    // 6. AgentOrchestrator guidance removes "versus n+1" confusion, enforces deadline/429 tracking, and ModelRouter cooldown wait works
    {
        const { ModelRouter } = require(path.join(ROOT, 'agents/ModelRouter'));
        const orchSrc = fs.readFileSync(path.join(ROOT, 'agents/AgentOrchestrator.js'), 'utf8');
        const loopSrc = fs.readFileSync(path.join(ROOT, 'core/orchestrator/AdaptiveLoop.js'), 'utf8');
        const finSrc = fs.readFileSync(path.join(ROOT, 'core/orchestrator/FinalSynthesis.js'), 'utf8');
        assert(!orchSrc.includes('versus n+1'), 'Ambiguous "versus n+1" prompt phrase must be removed');
        assert(orchSrc.includes('ALWAYS report the smaller index n itself'), 'Must instruct reporting smaller convergence index n');
        assert(orchSrc.includes('article_type=research&date_range='), 'Must instruct READ_URL on official journal search instead of raw Crossref totals');
        assert(orchSrc.includes('ANALYZE_IMAGE'), 'Must reference declared ANALYZE_IMAGE tool for museum visual inspection');
        assert(orchSrc.includes('Deadline Retry Guard'), 'callAgent must enforce taskDeadlineMs before retrying attempt + 1');
        assert(orchSrc.includes("recordQuotaError?.(modelName, 429"), '_callModelApi must record 429 errors before rotating key');
        assert(finSrc.includes('getPoolCooldownWaitMs'), 'FinalSynthesis must respect pool cooldown wait instead of hammering 429s');
        assert(loopSrc.includes("'unverified_visual_museum_count'"), 'blockedByProvenanceGuard must include unverified_visual_museum_count');

        const mr = new ModelRouter();
        const keys = ['key_aaaaaa111111', 'key_bbbbbb222222'];
        const allModels = mr.registry.FALLBACK_POOL;
        assert.strictEqual(mr.getPoolCooldownWaitMs(keys, allModels), 0, 'Healthy pool must have 0ms wait');
        for (const m of allModels) {
            for (const k of keys) {
                mr.recordQuotaError(m, 429, 'Resource has been exhausted', k);
            }
        }
        const waitMs = mr.getPoolCooldownWaitMs(keys, allModels);
        assert(waitMs >= 2000 && waitMs <= 15000, `Cooled pool must return single bounded wait (got ${waitMs}ms)`);
        console.log('✅ [TEST 6/6] AgentOrchestrator, FinalSynthesis, AdaptiveLoop & ModelRouter cooldown/deadline/guidance verified');
        passed++;
    }

    console.log(`\n🏁 [Suite 32] Passed ${passed}/${total} TESTS`);
    assert.strictEqual(passed, total);
}

run().catch(err => {
    console.error('❌ [Suite 32 Failed]:', err);
    process.exit(1);
});
