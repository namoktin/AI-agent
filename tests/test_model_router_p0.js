const assert = require('assert');
const { ModelRouter } = require('../agents/ModelRouter');

async function runTestSuite() {
    console.log('===============================================================');
    console.log('🧪 P0 SUITE: MODEL ROUTER, ERROR TAXONOMY & COOLDOWN (P0)');
    console.log('===============================================================');

    const router = new ModelRouter({
        defaultModel: 'gemini-3.5-flash',
        limits: { maxRPM: 60, maxRPD: 1000, maxTPM: 1000000 }
    });

    let passed = 0;
    let total = 0;

    // Test 1: Error Taxonomy Classification
    {
        total++;
        console.log('\n--- TEST 1: API Error Taxonomy ---');
        assert.strictEqual(router.classifyApiError('Resource has been exhausted (e.g. check quota).', 429), 'DAILY_QUOTA_EXHAUSTED');
        assert.strictEqual(router.classifyApiError('Rate limit exceeded: 15 tokens per minute', 429), 'RATE_LIMIT_TPM');
        assert.strictEqual(router.classifyApiError('Rate limit exceeded: 60 requests per minute', 429), 'RATE_LIMIT_RPM');
        assert.strictEqual(router.classifyApiError('Model is overloaded', 503), 'PROVIDER_OVERLOADED');
        assert.strictEqual(router.classifyApiError('Internal server error', 500), 'SERVER_ERROR');
        assert.strictEqual(router.classifyApiError('Bad Request', 400), 'INVALID_REQUEST');
        assert.strictEqual(router.classifyApiError('Unauthorized API key', 401), 'UNAUTHORIZED');
        assert.strictEqual(router.classifyApiError('Permission denied', 403), 'FORBIDDEN');
        assert.strictEqual(router.classifyApiError('Model gemini-1.0 not found', 404), 'MODEL_UNAVAILABLE');
        assert.strictEqual(router.classifyApiError(new Error('ETIMEDOUT: Connection timed out')), 'NETWORK_TIMEOUT');
        assert.strictEqual(router.classifyApiError(new Error('ECONNRESET: Connection reset by peer')), 'CONNECTION_RESET');
        console.log('  ✅ [PASS] All 11 error types correctly classified in taxonomy');
        passed++;
    }

    // Test 2: Retry-After 120s numeric header MUST NOT be clamped to 60s
    {
        total++;
        console.log('\n--- TEST 2: Retry-After 120s Numeric Parsing ---');
        const delay120 = router.parseRetryDelay('', { 'retry-after': '120' });
        assert.strictEqual(delay120, 120000, 'Must parse 120s as 120,000ms without clamping to 60s');
        
        // Cooldown record
        const now = Date.now();
        router.recordQuotaError('gemini-3.5-flash', 429, 'Rate limit', 'key_test_123', { 'retry-after': '120' });
        const keyCooldown = router.modelCooldowns.get('gemini-3.5-flash:st_123');
        assert.ok(keyCooldown >= now + 120000, `Cooldown (${keyCooldown - now}ms) must be at least 120,000ms`);
        
        // Router must consider model UNAVAILABLE before 120s expires
        assert.strictEqual(router.isModelAvailable('gemini-3.5-flash', 'key_test_123'), false, 'Model must be unavailable during 120s cooldown');
        console.log('  ✅ [PASS] 120s delay respected and not clamped to 60s');
        passed++;
    }

    // Test 3: Retry-After HTTP Date parsing
    {
        total++;
        console.log('\n--- TEST 3: Retry-After HTTP Date Parsing ---');
        const futureDate = new Date(Date.now() + 95000).toUTCString();
        const dateDelay = router.parseRetryDelay('', { 'retry-after': futureDate });
        assert.ok(dateDelay >= 90000 && dateDelay <= 100000, `Parsed HTTP Date delay should be ~95s, got ${dateDelay}ms`);
        console.log(`  ✅ [PASS] HTTP Date parsed cleanly: ${dateDelay}ms`);
        passed++;
    }

    // Test 4: Provider-specific headers (x-ratelimit-reset, retry-after-ms)
    {
        total++;
        console.log('\n--- TEST 4: Provider Quota Reset Headers ---');
        const msDelay = router.parseRetryDelay('', { 'retry-after-ms': '45000' });
        assert.strictEqual(msDelay, 45000, 'Must parse retry-after-ms');

        const futureEpoch = Math.floor((Date.now() + 75000) / 1000);
        const resetDelay = router.parseRetryDelay('', { 'x-ratelimit-reset': String(futureEpoch) });
        assert.ok(resetDelay >= 70000 && resetDelay <= 78000, `Parsed x-ratelimit-reset should be ~75s, got ${resetDelay}ms`);
        console.log('  ✅ [PASS] Provider reset headers parsed correctly');
        passed++;
    }

    // Test 5: Per-Model Daily Quota Isolation & Full-Pool Key Rotation Guard (v8.1)
    {
        total++;
        console.log('\n--- TEST 5: Daily Quota Exhaustion & Key Rotation Guard ---');
        const keyA = 'AIzaSyA_test_key_alpha_1111';
        const keyB = 'AIzaSyB_test_key_beta_2222';
        const pool = [keyA, keyB];

        assert.strictEqual(router.isKeyExhausted(keyA), false);
        assert.strictEqual(router.isKeyExhausted(keyB), false);

        // Simulate Key A hits daily quota exhaustion on gemini-3.5-flash ONLY
        router.recordQuotaError(
            'gemini-3.5-flash',
            429,
            'Resource has been exhausted (e.g. check quota for DAILY per-day limit).',
            keyA
        );

        // v8.1: Key A is cooled down for gemini-3.5-flash, NOT globally banned for healthy models like gemini-3.5-flash-lite
        assert.strictEqual(router.isModelAvailable('gemini-3.5-flash', keyA), false, 'Key A must be unavailable for gemini-3.5-flash');
        assert.strictEqual(router.isModelAvailable('gemini-3.5-flash-lite', keyA), true, 'Key A must remain available for separate RPD bucket gemini-3.5-flash-lite');
        assert.strictEqual(router.isKeyExhausted(keyB), false, 'Key B must remain valid');

        // Rotate for gemini-3.5-flash: must skip cooled Key A and choose Key B
        const nextViable = router.getNextViableKey(pool, 0, 'gemini-3.5-flash');
        assert.ok(nextViable !== null, 'Must find viable key');
        assert.strictEqual(nextViable.key, keyB, 'Must select Key B for gemini-3.5-flash');

        // Simulate BOTH Key A and Key B exhaust ALL models in FALLBACK_POOL -> global markKeyExhausted activates
        for (const m of router.registry.FALLBACK_POOL) {
            router.recordQuotaError(m, 429, 'quota exceeded for quota metric: daily requests', keyA);
            router.recordQuotaError(m, 429, 'quota exceeded for quota metric: daily requests', keyB);
        }
        assert.strictEqual(router.isKeyExhausted(keyA), true, 'Key A must be marked globally exhausted when entire FALLBACK_POOL is dead');
        assert.strictEqual(router.isKeyExhausted(keyB), true, 'Key B must be marked globally exhausted when entire FALLBACK_POOL is dead');

        // Rotate: when all keys in pool are exhausted, must return null (NO INFINITE LOOP!)
        const allExhaustedResult = router.getNextViableKey(pool, 0);
        assert.strictEqual(allExhaustedResult, null, 'Must return null when all keys are exhausted');
        console.log('  ✅ [PASS] Per-model daily quota isolated cleanly; full-pool exhaustion halts infinite cycling');
        passed++;
    }

    // Test 6: Concurrency Token Reservation & Reconciliation
    {
        total++;
        console.log('\n--- TEST 6: Token Reservation and Reconciliation ---');
        const slot = await router.acquireDispatchSlot('gemini-3.5-flash', 2500, 5000);
        assert.ok(slot.granted, 'Slot should be granted');
        assert.ok(router.activeSlots.has(slot.slotId), 'Slot must be tracked in activeSlots');

        // Check pre-reserved tokens in TPM counter
        const reservedEntry = router.tokenUsage.find(e => e.slotId === slot.slotId);
        assert.ok(reservedEntry, 'Pre-reserved token entry must exist');
        assert.strictEqual(reservedEntry.tokens, 2500, 'Pre-reserved tokens must equal estimate');
        assert.strictEqual(reservedEntry.isReserved, true, 'Entry must be flagged as reserved');

        // Release slot upon completion with actual tokens used (e.g. 1800)
        router.releaseDispatchSlot(1800, 'gemini-3.5-flash', slot.slotId);
        assert.strictEqual(router.activeSlots.has(slot.slotId), false, 'Slot must be removed from activeSlots');
        assert.strictEqual(reservedEntry.tokens, 1800, 'Tokens must be reconciled to actual usage');
        assert.strictEqual(reservedEntry.isReserved, false, 'Entry must no longer be reserved');
        console.log('  ✅ [PASS] Concurrency slot successfully pre-reserved and reconciled');
        passed++;
    }

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE P0 MODEL ROUTER: ${passed}/${total} TESTS PASS (100%)`);
    console.log('===============================================================');
}

runTestSuite().catch(err => {
    console.error('❌ Test failed with error:', err);
    process.exit(1);
});
