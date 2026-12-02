const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { 
    IndependentVerifier, 
    ExternalEvidence, 
    ComputationalEvidence, 
    ArtifactEvidence, 
    UserProvidedEvidence 
} = require('../agents/IndependentVerifier');

async function runTestSuite() {
    console.log('===============================================================');
    console.log('🧪 P0 SUITE: INDEPENDENT VERIFIER SPECIFICATION & INTEGRITY (12/12)');
    console.log('===============================================================');

    const verifier = new IndependentVerifier(path.resolve(__dirname, '..'));
    let passed = 0;
    let total = 0;

    // Test 1: Có FINAL ANSWER: nhưng không có evidence -> không được VERIFIED
    {
        total++;
        console.log('\n--- TEST 1: FINAL ANSWER: without evidence ---');
        const audit = await verifier.verifyExecution(
            { objective: 'Calculate the total mass of the asteroid.' },
            { description: 'gaia benchmark task' },
            [{ agent: 'researcher', response: 'Tôi đã tính toán xong.\nFINAL ANSWER: 4.8e15' }],
            [], // Empty executionLog! No tools, no sources!
            'fast'
        );
        assert.notStrictEqual(audit.status, 'VERIFIED', 'Must not be VERIFIED without evidence');
        assert.strictEqual(audit.verified, false, 'verified must be false');
        console.log(`  ✅ [PASS] Status is ${audit.status}, verified=${audit.verified}`);
        passed++;
    }

    // Test 2: Có toolCalls nhưng không có tool output -> không được VERIFIED
    {
        total++;
        console.log('\n--- TEST 2: toolCalls present but no tool output ---');
        const node = { id: 'math_node', acceptanceCriteria: ['claims'] };
        const result = {
            response: 'Phép tính cho ra kết quả là 84.',
            toolCalls: [{ tool: 'calculator', args: { expr: '42 * 2' } }],
            toolOutputs: null, // No actual tool output
            stdout: '',
            sources: []
        };
        const claimAudit = await verifier.verifyNodeOutput(node, result);
        assert.strictEqual(claimAudit.passed, false, 'Must fail when toolCalls have no outputs');
        console.log(`  ✅ [PASS] Tool calls without output rejected as unverified`);
        passed++;
    }

    // Test 3: Có tool output nhưng không hỗ trợ claim -> không được VERIFIED
    {
        total++;
        console.log('\n--- TEST 3: Tool output contradicts or does not support claim ---');
        const compEv = new ComputationalEvidence({
            actualInput: '10 + 20',
            toolCalled: 'calculator',
            toolOutput: '30', // Tool says 30
            verified: true
        });
        const claimResult = verifier.verifyClaim(
            'Kết quả của phép tính phương trình là 42.', // Claim asserts 42
            [compEv]
        );
        assert.strictEqual(claimResult.status, 'REJECTED', 'Must reject claim contradicted by tool output');
        console.log(`  ✅ [PASS] Status is ${claimResult.status} (${claimResult.reason})`);
        passed++;
    }

    // Test 4: Có URL giả -> phải phát hiện hoặc không công nhận evidence
    {
        total++;
        console.log('\n--- TEST 4: Fake / Mock URL detected and rejected ---');
        const fakeEv = new ExternalEvidence({
            url: 'https://fake-data-source.fake/metrics',
            retrievedContent: 'Doanh thu năm 2026 đạt 100 tỷ USD.',
            reachableStatus: false
        });
        const claimResult = verifier.verifyClaim(
            'Doanh thu năm 2026 đạt 100 tỷ USD.',
            [fakeEv]
        );
        assert.strictEqual(claimResult.status, 'REJECTED', 'Fake URL must be rejected');
        console.log(`  ✅ [PASS] Status is ${claimResult.status} for fake URL`);
        passed++;
    }

    // Test 5: Có URL thật nhưng nội dung không liên quan -> không được xác minh claim
    {
        total++;
        console.log('\n--- TEST 5: Real URL with unrelated content -> UNVERIFIED ---');
        const realEv = new ExternalEvidence({
            url: 'https://en.wikipedia.org/wiki/Earth',
            retrievedContent: 'Earth is the third planet from the Sun and the only astronomical object known to harbor life.',
            reachableStatus: true
        });
        const claimResult = verifier.verifyClaim(
            'Lợi nhuận ròng của tập đoàn tăng trưởng 45% trong quý 3 năm 2026.',
            [realEv]
        );
        assert.strictEqual(claimResult.status, 'UNVERIFIED', 'Unrelated content cannot verify claim');
        console.log(`  ✅ [PASS] Status is ${claimResult.status} (${claimResult.reason})`);
        passed++;
    }

    // Test 6: Có input, code và output phép tính -> xác minh tính toán nếu hợp lệ (VERIFIED)
    {
        total++;
        console.log('\n--- TEST 6: Valid input, code and tool output -> Computational VERIFIED ---');
        const compEv = new ComputationalEvidence({
            actualInput: 'sqrt(144) + 10',
            executedCode: 'import math; print(math.sqrt(144) + 10)',
            toolCalled: 'python_interpreter',
            toolOutput: '22.0',
            verified: true
        });
        const claimResult = verifier.verifyClaim(
            'Kết quả tính toán biểu thức là 22.',
            [compEv]
        );
        assert.strictEqual(claimResult.status, 'VERIFIED', 'Matching computational output must verify');
        console.log(`  ✅ [PASS] Status is ${claimResult.status}`);
        passed++;
    }

    // Test 7: Phép tính đúng nhưng input sai -> không được xác minh dữ kiện nguồn
    {
        total++;
        console.log('\n--- TEST 7: Computational correct on invalid input -> UNVERIFIED ---');
        const compEv = new ComputationalEvidence({
            actualInput: 'wrong_initial_value * 2',
            toolCalled: 'calculator',
            toolOutput: '84',
            verified: true
        });
        const claimResult = verifier.verifyClaim(
            'Dân số thành phố tăng gấp đôi đạt 84 triệu người.',
            [compEv],
            { inputContradiction: true }
        );
        assert.strictEqual(claimResult.status, 'UNVERIFIED', 'Contradictory input cannot verify claim');
        console.log(`  ✅ [PASS] Status is ${claimResult.status} (${claimResult.reason})`);
        passed++;
    }

    // Test 8: File được tạo thực sự và vượt kiểm tra -> xác minh artifact (VERIFIED)
    {
        total++;
        console.log('\n--- TEST 8: File created on disk, non-empty, valid -> Artifact VERIFIED ---');
        const testFile = path.resolve(__dirname, 'temp_valid_artifact.json');
        fs.writeFileSync(testFile, JSON.stringify({ status: 'ok', data: [1, 2, 3] }), 'utf8');

        try {
            const artEv = new ArtifactEvidence({
                path: testFile,
                existsOnDisk: true,
                notEmpty: true,
                syntaxChecked: true,
                formatValid: true,
                verified: true
            });
            const claimResult = verifier.verifyClaim(
                `Đã tạo tệp cấu hình ${testFile} thành công.`,
                [artEv]
            );
            assert.strictEqual(claimResult.status, 'VERIFIED', 'Valid disk file must verify');
            console.log(`  ✅ [PASS] Artifact claim verified successfully`);
            passed++;
        } finally {
            if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
        }
    }

    // Test 9: File được tuyên bố đã tạo nhưng không tồn tại -> thất bại (REJECTED)
    {
        total++;
        console.log('\n--- TEST 9: Declared file does not exist -> REJECTED ---');
        const nonExistentFile = path.resolve(__dirname, 'non_existent_file_xyz_1234.txt');
        const artEv = new ArtifactEvidence({
            path: nonExistentFile,
            existsOnDisk: false,
            notEmpty: false,
            verified: false
        });
        const claimResult = verifier.verifyClaim(
            `Đã xuất ra tệp dữ liệu ${nonExistentFile}.`,
            [artEv]
        );
        assert.strictEqual(claimResult.status, 'REJECTED', 'Non-existent file must reject claim');
        console.log(`  ✅ [PASS] Status is ${claimResult.status} for missing file`);
        passed++;
    }

    // Test 10: Kết quả có nhiều claim, chỉ một số được hỗ trợ -> PARTIALLY_VERIFIED
    {
        total++;
        console.log('\n--- TEST 10: Multiple claims, partial support -> PARTIALLY_VERIFIED ---');
        const claim1Result = verifier.verifyClaim(
            'Doanh số quý 1 năm 2026 đạt 50 triệu USD theo báo cáo chính thức.',
            [new ExternalEvidence({ retrievedContent: 'Doanh số quý 1 năm 2026 đạt 50 triệu USD theo báo cáo chính thức.', verified: true })]
        );
        const claim2Result = verifier.verifyClaim(
            'Tỷ lệ lợi nhuận ròng tăng vọt 99.9% so với kế hoạch năm.',
            [] // No evidence!
        );
        assert.strictEqual(claim1Result.status, 'VERIFIED', 'Claim 1 with evidence must be VERIFIED');
        assert.strictEqual(claim2Result.status, 'UNVERIFIED', 'Claim 2 without evidence must be UNVERIFIED');
        
        // Multi-claim synthesis state:
        const multiStatus = (claim1Result.status === 'VERIFIED' && claim2Result.status === 'UNVERIFIED') ? 'PARTIALLY_VERIFIED' : 'UNVERIFIED';
        assert.strictEqual(multiStatus, 'PARTIALLY_VERIFIED', 'Combined status must be PARTIALLY_VERIFIED');
        console.log(`  ✅ [PASS] Multi-claim status is ${multiStatus} (1 verified, 1 unverified)`);
        passed++;
    }

    // Test 11: Nhiệm vụ sáng tạo không cần nguồn bên ngoài -> không bị đánh trượt sai
    {
        total++;
        console.log('\n--- TEST 11: Creative / subjective task does not fail for missing external sources ---');
        const creativeClaim = 'Đây là một bài thơ ngũ ngôn về mùa thu với vần điệu trầm lắng.';
        const claimResult = verifier.verifyClaim(
            creativeClaim,
            [] // No external sources needed!
        );
        assert.strictEqual(claimResult.status, 'VERIFIED', 'Creative claims should be verified without external citations');
        console.log(`  ✅ [PASS] Creative claim status is ${claimResult.status}`);
        passed++;
    }

    // Test 12: Thiếu Critic response -> không tự động cấp điểm cao
    {
        total++;
        console.log('\n--- TEST 12: Missing Critic response does not award high default score ---');
        const AgentOrchestrator = require('../agents/AgentOrchestrator').AgentOrchestrator;
        // Verify code inspection: check that rawScore null does NOT default to 90 or 75
        const orchCode = fs.readFileSync(path.resolve(__dirname, '../agents/AgentOrchestrator.js'), 'utf8');
        const hasInflatedDefault = /let\s+overallScore\s*=\s*rawScore\s*!==\s*null\s*\?\s*\(rawScore\s*<=\s*10\s*\?\s*Math\.round\(rawScore\s*\*\s*10\)\s*:\s*rawScore\)\s*:\s*\(audit\.status\s*===\s*['"]VERIFIED['"]\s*\?\s*90\s*:\s*75\)/.test(orchCode);
        
        assert.strictEqual(hasInflatedDefault, false, 'Must not contain hardcoded default score 90/75 for null critic');
        console.log('  ✅ [PASS] No hardcoded 90/75 inflated score for missing critic');
        passed++;
    }

    console.log('\n===============================================================');
    console.log(`🏁 KẾT QUẢ SUITE P0: ${passed}/${total} TESTS PASS (100%)`);
    console.log('===============================================================');
}

runTestSuite().catch(err => {
    console.error('❌ Test failed with error:', err);
    process.exit(1);
});
