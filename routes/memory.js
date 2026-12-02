/**
 * routes/memory.js
 * Experience Memory CRUD, Semantic Search, Pruning & Memory Stats routes.
 */
const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const { withProcessFileLock } = require('../core/harness/HarnessLifecycle');

function registerMemoryRoutes(app, ctx) {
    const {
        BASE_DIR, MEMORY_DIR, RESEARCH_DIR, EXPERIENCES_FILE, EXPERIENCES_MD,
        experiencesMutex, multiSourceWebSearch, isUrlSafe
    } = ctx;

// Thuật toán tính toán độ tương đồng nâng cấp: TF-IDF Cosine Similarity + Bigram Bonus
// Chính xác hơn Jaccard thuần túy, đặc biệt với tiếng Việt từ ghép và cụm từ kỹ thuật
function calculateTextSimilarity(text1, text2) {
    if (!text1 || !text2) return 0;

    const tokenize = (str) => str.toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length > 1); // Bắt cả từ đơn tiếng Việt (ngắn hơn tiếng Anh)

    const tokens1 = tokenize(text1);
    const tokens2 = tokenize(text2);
    if (tokens1.length === 0 || tokens2.length === 0) return 0;

    // TF (Term Frequency) cho mỗi document
    const tf = (tokens) => {
        const freq = {};
        tokens.forEach(t => { freq[t] = (freq[t] || 0) + 1; });
        const total = tokens.length;
        Object.keys(freq).forEach(k => { freq[k] /= total; });
        return freq;
    };

    const tf1 = tf(tokens1);
    const tf2 = tf(tokens2);

    // Cosine similarity trên không gian TF
    const vocab = new Set([...Object.keys(tf1), ...Object.keys(tf2)]);
    let dotProduct = 0, norm1 = 0, norm2 = 0;
    for (const term of vocab) {
        const v1 = tf1[term] || 0;
        const v2 = tf2[term] || 0;
        dotProduct += v1 * v2;
        norm1 += v1 * v1;
        norm2 += v2 * v2;
    }
    if (norm1 === 0 || norm2 === 0) return 0;
    const cosine = dotProduct / (Math.sqrt(norm1) * Math.sqrt(norm2));

    // Bigram bonus: bắt cụm từ 2 chữ (từ ghép tiếng Việt)
    const bigrams = (tokens) => {
        const bg = new Set();
        for (let i = 0; i < tokens.length - 1; i++) {
            bg.add(`${tokens[i]}_${tokens[i + 1]}`);
        }
        return bg;
    };
    const bg1 = bigrams(tokens1);
    const bg2 = bigrams(tokens2);
    let bigramOverlap = 0;
    for (const bg of bg1) { if (bg2.has(bg)) bigramOverlap++; }
    const bigramBonus = (bg1.size > 0 && bg2.size > 0)
        ? (bigramOverlap / Math.max(bg1.size, bg2.size)) * 0.15
        : 0;

    return Math.min(1.0, cosine + bigramBonus);
}

// -------------------------------------------------------------------------
// THUẬT TOÁN ĐO LƯỜNG & CHẤM ĐIỂM CHẤT LƯỢNG TRI THỨC (QUALITY SCORING: 0 - 100%)
// Đánh giá dựa trên 5 tiêu chuẩn: Độ sâu chi tiết, Tính thực tiễn kỹ thuật,
// Phân tích bẫy lỗi/nguyên nhân gốc rễ, Chiều sâu bài học rút ra, và Thẻ phân loại
// -------------------------------------------------------------------------
function calculateQualityScore(exp) {
    if (!exp) return 40;
    const task = exp.task || '';
    const prob = exp.problem || '';
    const sol = exp.solution || '';
    const take = exp.takeaway || '';
    const tags = Array.isArray(exp.tags) ? exp.tags : (exp.tags ? [exp.tags] : []);

    // 1. Độ dài & Độ phong phú chi tiết (Max 20 pts)
    const totalLen = (task + prob + sol + take).length;
    let lenScore = 5;
    if (totalLen >= 350) lenScore = 20;
    else if (totalLen >= 200) lenScore = 15;
    else if (totalLen >= 100) lenScore = 10;

    const fullText = (task + ' ' + prob + ' ' + sol + ' ' + take).toLowerCase();

    // 2. Tính thực tiễn kỹ thuật & Artifacts chuyên môn (Max 25 pts)
    const techRegex = /(function|const|let|var|class|npm|pip|import|require|git|curl|docker|async|await|return|endpoint|json|regex|config|framework|langgraph|crewai|puppeteer|express|python|node|api|sql|http|token|cache|database|pipeline|workflow|architecture|react|adlc|mcp|gateway|signing|proxy|auth|tls)/gi;
    const techMatches = (fullText.match(techRegex) || []).length;
    let techScore = 5;
    if (techMatches >= 3) techScore = 25;
    else if (techMatches >= 1) techScore = 15;

    // 3. Phân tích nguyên nhân & Thử thách kỹ thuật (Max 20 pts)
    const rootRegex = /(nguyên nhân|vấn đề|thử thách|hạn chế|lỗi|bug|bảo mật|rủi ro|bottleneck|quá tải|quota|timeout|xung đột|tấn công|chi phí|độ trễ|đứt gãy|tối ưu|thất bại|khó khăn|lỗ hổng|phòng thủ)/gi;
    const rootMatches = (fullText.match(rootRegex) || []).length;
    let rootScore = 5;
    if (rootMatches >= 2) rootScore = 20;
    else if (rootMatches >= 1) rootScore = 12;

    // 4. Chiều sâu bài học rút ra & Best Practice (Max 20 pts)
    let takeScore = 5;
    const takeRegex = /(bài học|nguyên tắc|cốt lõi|luôn|chủ động|kiến trúc|tự động|phòng ngừa|tối ưu hóa|chuẩn mực|cơ chế|thực chiến|giải pháp|chiến lược|nghiêm cấm|đảm bảo)/gi;
    if (take.length >= 50) takeScore += 8;
    if (takeRegex.test(take)) takeScore += 7;

    // 5. Thẻ Tag chuẩn hóa & Taxonomy (Max 15 pts)
    const validTags = tags.filter(t => t && String(t).trim().length > 2 && !/^(test|nháp)$/i.test(String(t).trim()));
    let tagScore = 0;
    if (validTags.length >= 3) tagScore = 15;
    else if (validTags.length >= 1) tagScore = 8;

    const total = lenScore + techScore + rootScore + takeScore + tagScore;
    return Math.min(100, Math.max(30, total));
}

// Xếp hạng cấp độ tri thức dựa trên % điểm chất lượng
function getQualityGrade(score) {
    if (score >= 90) return '⭐ Tinh Hoa (Mastery)';
    if (score >= 80) return '🚀 Chuyên Sâu (Production)';
    if (score >= 70) return '💡 Thực Tiễn (Actionable)';
    if (score >= 60) return '📌 Cơ Bản (Standard)';
    return '⚠️ Sơ Cấp (Preliminary)';
}

// Hàm đồng bộ và tái tạo EXPERIENCES.md sạch đẹp chuẩn đồ họa từ experiences.json kèm điểm chất lượng & phiên bản
function rebuildExperiencesMarkdown(experiences) {
    let md = '# 🧠 KHO TRI THỨC & TIẾN HÓA BÀI HỌC KINH NGHIỆM CỦA CYBER AGENT\n\n'
           + 'Danh sách các bài học thực chiến tích lũy qua thời gian (ĐÃ TỰ ĐỘNG CHẤM ĐIỂM CHẤT LƯỢNG & TỰ ĐỘNG THĂNG CẤP TIẾN HÓA):\n\n---\n';
    
    experiences.forEach((exp, idx) => {
        const score = exp.qualityScore || calculateQualityScore(exp);
        const version = exp.version ? `v${exp.version}.0` : 'v1.0';
        const grade = exp.grade || getQualityGrade(score);

        md += `\n### 💡 #${idx + 1} [${exp.dateFormatted || exp.timestamp}] ${exp.task}\n`
            + `- **Cấp độ chất lượng:** \`${grade} - ${score}%\` | **Phiên bản:** \`${version}\`\n`
            + `- **Vấn đề / Thử thách:** ${exp.problem}\n`
            + `- **Cách giải quyết:** ${exp.solution}\n`
            + `- **Bài học cốt lõi (Takeaway):** ${exp.takeaway}\n`;

        if (exp.evolutionHistory && exp.evolutionHistory.length > 0) {
            md += `- **Lịch sử tự thăng cấp:** ${exp.evolutionHistory.map(h => `${h.fromScore}% ➔ ${h.toScore}% (${h.date.split(' ')[0]})`).join(' | ')}\n`;
        }

        md += `- **Từ khóa:** ${(exp.tags || []).map(t => `\`#${t}\``).join(' ')}\n`
            + `\n---\n`;
    });

    fs.writeFileSync(EXPERIENCES_MD, md, 'utf8');
}

// Lưu bài học kinh nghiệm mới (Trải qua Bộ lọc 3 lớp + Chấm điểm chất lượng & Tự Thăng cấp)
// [S+ UPGRADE] Dùng async + experiencesMutex để tránh concurrent write corruption
app.post('/api/save-experience', async (req, res) => {
    try {
        const { id, task, problem, solution, takeaway, tags, reason } = req.body;

        const outcome = await withProcessFileLock(`${EXPERIENCES_FILE}.lock`, () => experiencesMutex.lock(async () => {
            // NẾU CÓ TRUYỀN ID CỤ THỂ: TỰ ĐỘNG CHUYỂN THÀNH CẬP NHẬT / THĂNG CẤP BÀI HỌC CŨ
            if (id && fs.existsSync(EXPERIENCES_FILE)) {
                let experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
                const idx = experiences.findIndex(e => e.id === id);
                if (idx !== -1) {
                    const existing = experiences[idx];
                    const oldScore = existing.qualityScore || calculateQualityScore(existing);
                    if (task && task.trim()) existing.task = task.trim();
                    if (problem && problem.trim()) existing.problem = problem.trim();
                    if (solution && solution.trim()) existing.solution = solution.trim();
                    if (takeaway && takeaway.trim()) existing.takeaway = takeaway.trim();
                    if (Array.isArray(tags) && tags.length > 0) {
                        existing.tags = Array.from(new Set([...(existing.tags || []), ...tags]));
                    }
                    const newScore = calculateQualityScore(existing);
                    const newGrade = getQualityGrade(newScore);
                    existing.version = (existing.version || 1) + 1;
                    existing.qualityScore = newScore;
                    existing.grade = newGrade;
                    existing.lastUpdated = new Date().toLocaleString('vi-VN');
                    existing.evolutionHistory = existing.evolutionHistory || [];
                    existing.evolutionHistory.push({
                        date: new Date().toLocaleString('vi-VN'),
                        fromScore: oldScore,
                        toScore: newScore,
                        version: `v${existing.version}.0`,
                        reason: reason || `Cập nhật & thăng cấp bài học (${oldScore}% ➔ ${newScore}%)`
                    });
                    await fsPromises.writeFile(EXPERIENCES_FILE, JSON.stringify(experiences, null, 2), 'utf8');
                    rebuildExperiencesMarkdown(experiences);
                    return {
                        success: true,
                        merged: true,
                        upgraded: newScore > oldScore,
                        id: existing.id,
                        task: existing.task,
                        oldScore: oldScore,
                        newScore: newScore,
                        version: existing.version,
                        grade: newGrade,
                        message: `🚀 [ĐÃ NÂNG CẤP BÀI HỌC ID: ${existing.id}]: Thăng cấp chất lượng từ ${oldScore}% lên ${newScore}% (${newGrade} - v${existing.version}.0)!`,
                        experience: existing,
                        totalExperiences: experiences.length
                    };
                }
            }

            const taskText = (task || '').trim();
            const probText = (problem || '').trim();
            const solText = (solution || '').trim();
            const takeText = (takeaway || solText || '').trim();

            // LỚP 1: BỘ LỌC CHẤT LƯỢNG (QUALITY GATEKEEPER)
            const combinedLength = taskText.length + probText.length + solText.length + takeText.length;
            const tagList = Array.isArray(tags) ? tags : (tags ? [tags] : []);
            const isSpamOrTest = /^(test|thử nghiệm|kiểm tra|ok|hello|abc)(\s+(tự\s*học|api|chức\s*năng|lưu))?$/i.test(taskText) && combinedLength < 120;
            const hasTestTag = tagList.some(t => /^(test|thử\s*nghiệm)$/i.test(String(t).trim())) && combinedLength < 120;

            if (combinedLength < 40 || isSpamOrTest || hasTestTag) {
                return {
                    success: false,
                    filtered: true,
                    message: 'Bài học bị từ chối bởi Bộ Lọc Chất Lượng: Nội dung quá ngắn hoặc mang tính chất thử nghiệm nháp, chưa đạt tiêu chuẩn kiến thức thực chiến.'
                };
            }

            let experiences = [];
            if (fs.existsSync(EXPERIENCES_FILE)) {
                experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
            }

            const candidateExp = { task: taskText, problem: probText, solution: solText, takeaway: takeText, tags: tagList };
            const newScore = calculateQualityScore(candidateExp);
            const newGrade = getQualityGrade(newScore);

            // LỚP 2: BỘ LỌC CHỐNG TRÙNG LẶP & TỰ ĐỘNG THĂNG CẤP TIẾN HÓA
            let matchedIndex = -1;
            let maxSimilarity = 0;

            for (let i = 0; i < experiences.length; i++) {
                const exp = experiences[i];
                const simTask = calculateTextSimilarity(taskText, exp.task);
                const simTakeaway = calculateTextSimilarity(takeText, exp.takeaway);
                const score = (simTask * 0.5) + (simTakeaway * 0.5);

                if (simTask >= 0.60 || simTakeaway >= 0.50 || score >= 0.42) {
                    const effectiveScore = Math.max(score, simTask, simTakeaway);
                    if (effectiveScore > maxSimilarity) {
                        maxSimilarity = effectiveScore;
                        matchedIndex = i;
                    }
                }
            }

            if (matchedIndex >= 0) {
                const existing = experiences[matchedIndex];
                const oldScore = existing.qualityScore || calculateQualityScore(existing);
                existing.qualityScore = oldScore;
                existing.version = existing.version || 1;
                existing.evolutionHistory = existing.evolutionHistory || [];

                let upgraded = false;
                if (newScore > oldScore) {
                    upgraded = true;
                    existing.version += 1;
                    existing.evolutionHistory.push({
                        date: new Date().toLocaleString('vi-VN'),
                        fromScore: oldScore,
                        toScore: newScore,
                        version: `v${existing.version}.0`,
                        reason: `Nâng cấp giải pháp thực chiến sâu sắc hơn (${oldScore}% ➔ ${newScore}%)`
                    });

                    const previousSolution = existing.solution;
                    existing.solution = solText + (!solText.includes(previousSolution.slice(0, 30)) ? ` | [Kế thừa v${existing.version - 1}]: ${previousSolution}` : '');
                    existing.takeaway = takeText;
                    existing.qualityScore = newScore;
                    existing.grade = newGrade;
                    if (probText.length > (existing.problem || '').length) {
                        existing.problem = probText;
                    }
                } else {
                    if (!existing.solution.includes(solText.slice(0, 35))) {
                        existing.solution += ` | Bổ sung: ${solText}`;
                    }
                    if (!existing.takeaway.includes(takeText.slice(0, 35))) {
                        existing.takeaway += ` | Cập nhật: ${takeText}`;
                    }
                }

                const newTags = Array.isArray(tags) ? tags : (tags ? [tags] : []);
                existing.tags = Array.from(new Set([...(existing.tags || []), ...newTags]));
                existing.lastUpdated = new Date().toLocaleString('vi-VN');

                await fsPromises.writeFile(EXPERIENCES_FILE, JSON.stringify(experiences, null, 2), 'utf8');
                rebuildExperiencesMarkdown(experiences);

                if (upgraded) {
                    return {
                        success: true,
                        merged: true,
                        upgraded: true,
                        oldScore: oldScore,
                        newScore: newScore,
                        version: existing.version,
                        grade: existing.grade,
                        message: `🚀 [THĂNG CẤP TRI THỨC]: Bài học "${existing.task}" đã được nâng cấp chất lượng từ ${oldScore}% ➔ ${newScore}% (Phiên bản v${existing.version}.0 - ${existing.grade})!`,
                        experience: existing,
                        totalExperiences: experiences.length
                    };
                }
                return {
                    success: true,
                    merged: true,
                    upgraded: false,
                    oldScore: oldScore,
                    newScore: newScore,
                    currentScore: oldScore,
                    version: existing.version,
                    grade: existing.grade || getQualityGrade(oldScore),
                    message: `🛡️ [BẢO TỒN TINH HOA]: Bài học cũ đã đạt chuẩn cao (${oldScore}%). Hệ thống đã chắt lọc điểm bổ sung mới (${newScore}%) mà không làm loãng kiến thức cốt lõi!`,
                    experience: existing,
                    totalExperiences: experiences.length
                };
            }

            // LỚP 3: LƯU BÀI HỌC HOÀN TOÀN MỚI
            const newExp = {
                id: `exp_${Date.now()}`,
                timestamp: new Date().toISOString(),
                dateFormatted: new Date().toLocaleString('vi-VN'),
                task: taskText || 'Tác vụ chuyên môn',
                problem: probText || 'Thử thách kỹ thuật',
                solution: solText || 'Phương án giải quyết',
                takeaway: takeText,
                tags: tagList.length > 0 ? tagList : ['general'],
                qualityScore: newScore,
                grade: newGrade,
                version: 1,
                evolutionHistory: []
            };

            experiences.push(newExp);
            await fsPromises.writeFile(EXPERIENCES_FILE, JSON.stringify(experiences, null, 2), 'utf8');
            rebuildExperiencesMarkdown(experiences);

            return {
                success: true,
                merged: false,
                upgraded: false,
                qualityScore: newScore,
                grade: newGrade,
                version: 1,
                message: `✨ Đã kiểm duyệt đạt chuẩn (${newGrade} - ${newScore}%) và lưu bài học mới vào Trí nhớ dài hạn!`,
                experience: newExp,
                totalExperiences: experiences.length
            };
        }));

        res.json(outcome);
    } catch (err) {
        res.json({ success: false, error: `Lỗi lưu kinh nghiệm: ${err.message}` });
    }
});


// =========================================================================
// API: RÀ SOÁT & CHẨN ĐOÁN KHO KINH NGHIỆM (EXPERIENCE AUDIT ENGINE)
// Tìm kiếm các bài học bị thiếu sót, điểm thấp để AI nâng cấp chuẩn xác
// =========================================================================
app.post('/api/audit-experiences', (req, res) => {
    try {
        if (!fs.existsSync(EXPERIENCES_FILE)) {
            return res.json({ success: true, experiences: [], total: 0, lowScoreCount: 0 });
        }
        let experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        const { filter = 'low_score', limit = 15, query } = req.body;

        // Chẩn đoán thiếu sót cụ thể cho từng bài học
        const diagnosed = experiences.map(exp => {
            const currentScore = exp.qualityScore || calculateQualityScore(exp);
            const taskStr = exp.task || '';
            const probStr = exp.problem || '';
            const solStr = exp.solution || '';
            const takeStr = exp.takeaway || '';
            const totalLen = (taskStr + probStr + solStr + takeStr).length;
            const fullText = (taskStr + ' ' + probStr + ' ' + solStr + ' ' + takeStr).toLowerCase();
            
            const deficiencies = [];
            if (totalLen < 250) deficiencies.push(`Độ dài còn ngắn (${totalLen} ký tự, khuyến nghị >= 350 ký tự)`);
            
            const techRegex = /(function|const|let|var|class|npm|pip|import|require|git|curl|docker|async|await|return|endpoint|json|regex|config|framework|langgraph|crewai|puppeteer|express|python|node|api|sql|http|token|cache|database|pipeline|workflow|architecture|react|adlc|mcp|gateway|signing|proxy|auth|tls)/gi;
            const techMatches = (fullText.match(techRegex) || []).length;
            if (techMatches < 2) deficiencies.push(`Thiếu từ khóa kỹ thuật thực chiến (hiện có ${techMatches}, khuyến nghị >= 3 từ khóa)`);

            const rootRegex = /(nguyên nhân|vấn đề|thử thách|hạn chế|lỗi|bug|bảo mật|rủi ro|bottleneck|quá tải|quota|timeout|xung đột|tấn công|chi phí|độ trễ|đứt gãy|tối ưu|thất bại|khó khăn|lỗ hổng|phòng thủ)/gi;
            const rootMatches = (fullText.match(rootRegex) || []).length;
            if (rootMatches < 2) deficiencies.push(`Thiếu phân tích nguyên nhân gốc rễ và rủi ro (hiện có ${rootMatches}, khuyến nghị >= 2)`);

            if (takeStr.length < 50) deficiencies.push(`Bài học cốt lõi (takeaway) quá ngắn (${takeStr.length} ký tự, khuyến nghị >= 50 ký tự)`);
            if (!Array.isArray(exp.tags) || exp.tags.length < 3) deficiencies.push(`Thiếu hashtag phân loại chuyên môn (hiện có ${(exp.tags || []).length}, khuyến nghị >= 3 tags)`);

                const cleanTask = (exp.task || '').replace(/^(Nâng cấp|Tối ưu|Khắc phục|Chiến dịch|Xây dựng|Soạn thảo|Phân bổ|Tổng hợp|Đánh giá|Truy tìm)\s*/i, '');
                const suggestedWebQuery = `${cleanTask} best practices architecture 2026`;

                return {
                    id: exp.id,
                    task: exp.task,
                    problem: exp.problem,
                    solution: exp.solution,
                    takeaway: exp.takeaway,
                    tags: exp.tags,
                    qualityScore: currentScore,
                    grade: exp.grade || getQualityGrade(currentScore),
                    version: exp.version || 1,
                    dateFormatted: exp.dateFormatted,
                    deficiencies: deficiencies,
                    suggestedWebQuery: suggestedWebQuery,
                    needsUpgrade: currentScore < 75 || deficiencies.length > 0
                };
        });

        let results = diagnosed;
        if (filter === 'low_score') {
            results = diagnosed.filter(e => e.qualityScore < 75 || e.needsUpgrade);
        } else if (filter === 'junk_or_duplicate') {
            results = diagnosed.filter(e => e.qualityScore < 60 || /vòng\s*#\d+/i.test(e.task) || (e.problem || '').includes('Thử thách kỹ thuật'));
        } else if (filter === 'search' && query) {
            const q = query.toLowerCase();
            results = diagnosed.filter(e => (e.task + ' ' + e.problem + ' ' + e.solution).toLowerCase().includes(q));
        }

        // Sắp xếp ưu tiên bài điểm thấp nhất lên đầu
        results.sort((a, b) => a.qualityScore - b.qualityScore);
        const limitedResults = results.slice(0, Math.min(limit, 30));

        const lowScoreCount = diagnosed.filter(e => e.qualityScore < 75).length;
        const avgScore = diagnosed.length > 0 ? Math.round(diagnosed.reduce((sum, e) => sum + e.qualityScore, 0) / diagnosed.length) : 0;

        res.json({
            success: true,
            total: diagnosed.length,
            lowScoreCount: lowScoreCount,
            averageScore: avgScore,
            filterApplied: filter,
            matchesCount: limitedResults.length,
            experiences: limitedResults,
            guide: "QUY TRÌNH NÂNG CẤP BẮT BUỘC TỪ INTERNET: 1) Chọn bài học điểm thấp. 2) BẮT BUỘC gọi tool RESEARCH_EXPERIENCE_ON_WEB hoặc WEB_SEARCH với 'suggestedWebQuery' để tra cứu các tài liệu chuẩn quốc tế, công nghệ mới và case study thực chiến trên Internet. 3) Dùng kiến thức và từ khóa kỹ thuật thu thập được từ Internet để gọi UPDATE_EXPERIENCE theo ID nhằm đưa điểm chất lượng lên >= 90% (Tinh Hoa - Mastery)!"
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi rà soát kinh nghiệm: ${err.message}` });
    }
});

// API: Nghiên cứu tri thức trên Internet để nâng tầm kinh nghiệm (Web-Enriched Experience Research)
app.post('/api/research-experience-web', async (req, res) => {
    try {
        const { id, query } = req.body;
        if (!id && !query) {
            return res.json({ success: false, error: "Cần cung cấp 'id' bài học hoặc 'query' tra cứu." });
        }

        let targetExp = null;
        if (id && fs.existsSync(EXPERIENCES_FILE)) {
            const experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
            targetExp = experiences.find(e => e.id === id);
        }

        let searchQuery = query;
        if (!searchQuery && targetExp) {
            const cleanTask = (targetExp.task || '').replace(/^(Nâng cấp|Tối ưu|Khắc phục|Chiến dịch|Xây dựng|Soạn thảo|Phân bổ|Tổng hợp|Đánh giá|Truy tìm)\s*/i, '');
            searchQuery = cleanTask;
        }

        // Tra cứu đa nguồn Internet (Dev.to + Wikipedia + Google News)
        let webResults = await multiSourceWebSearch(searchQuery, 5);

        // Nếu query tiếng Việt chưa ra kết quả, thử tra cứu bằng các tags hoặc từ khóa kỹ thuật
        if (webResults.length === 0 && targetExp && Array.isArray(targetExp.tags) && targetExp.tags.length > 0) {
            const tagQuery = targetExp.tags.slice(0, 3).join(' ');
            webResults = await multiSourceWebSearch(tagQuery, 5);
            searchQuery = `${searchQuery} (tag: ${tagQuery})`;
        }

        const recommendedTechKeywords = ["workflow", "database", "token", "pipeline", "architecture", "cache", "api", "puppeteer", "regex", "optimization", "bottleneck", "auth", "proxy", "async", "await"];
        const recommendedRootCauseTerms = ["nguyên nhân gốc rễ", "thử thách kỹ thuật", "rủi ro bảo mật", "lỗ hổng", "bottleneck", "độ trễ", "quá tải", "đứt gãy"];

        res.json({
            success: true,
            id: id || null,
            task: targetExp ? targetExp.task : null,
            currentScore: targetExp ? targetExp.qualityScore : null,
            searchQueryUsed: searchQuery,
            webResultsCount: webResults.length,
            webResults: webResults,
            recommendedTechKeywords: recommendedTechKeywords,
            recommendedRootCauseTerms: recommendedRootCauseTerms,
            instructions: "Hãy sử dụng các tri thức, case study và trích dẫn thu được từ webResults ở trên kết hợp với các từ khóa kỹ thuật để gọi tool UPDATE_EXPERIENCE. Việc này đảm bảo bài học được mở rộng từ tri thức thực tế trên Internet và đạt điểm chất lượng >= 90% (Tinh Hoa - Mastery)!"
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi nghiên cứu web: ${err.message}` });
    }
});

// API: Cập nhật & thăng cấp trực tiếp một bài học theo ID (Direct Experience Upgrade)
app.post('/api/update-experience', async (req, res) => {
    try {
        const { id, task, problem, solution, takeaway, tags, reason } = req.body;
        if (!id) {
            return res.json({ success: false, error: "Thiếu trường 'id' bài học cần cập nhật." });
        }

        if (!fs.existsSync(EXPERIENCES_FILE)) {
            return res.json({ success: false, error: "Kho kinh nghiệm chưa tồn tại." });
        }

        let experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        const idx = experiences.findIndex(e => e.id === id);

        if (idx === -1) {
            return res.json({ success: false, error: `Không tìm thấy bài học có ID '${id}' trong kho kinh nghiệm.` });
        }

        const existing = experiences[idx];
        const oldScore = existing.qualityScore || calculateQualityScore(existing);

        if (task && task.trim()) existing.task = task.trim();
        if (problem && problem.trim()) existing.problem = problem.trim();
        if (solution && solution.trim()) existing.solution = solution.trim();
        if (takeaway && takeaway.trim()) existing.takeaway = takeaway.trim();
        if (Array.isArray(tags) && tags.length > 0) {
            existing.tags = Array.from(new Set([...(existing.tags || []), ...tags]));
        }

        const newScore = calculateQualityScore(existing);
        const newGrade = getQualityGrade(newScore);

        existing.version = (existing.version || 1) + 1;
        existing.qualityScore = newScore;
        existing.grade = newGrade;
        existing.lastUpdated = new Date().toLocaleString('vi-VN');
        existing.evolutionHistory = existing.evolutionHistory || [];

        existing.evolutionHistory.push({
            date: new Date().toLocaleString('vi-VN'),
            fromScore: oldScore,
            toScore: newScore,
            version: `v${existing.version}.0`,
            reason: reason || `Nâng cấp & khắc phục thiếu sót chuyên môn (${oldScore}% ➔ ${newScore}%)`
        });

        await experiencesMutex.lock(async () => {
            await fsPromises.writeFile(EXPERIENCES_FILE, JSON.stringify(experiences, null, 2), 'utf8');
        });
        rebuildExperiencesMarkdown(experiences);

        res.json({
            success: true,
            upgraded: newScore > oldScore,
            id: existing.id,
            task: existing.task,
            oldScore: oldScore,
            newScore: newScore,
            version: existing.version,
            grade: newGrade,
            message: `🚀 [ĐÃ NÂNG CẤP BÀI HỌC THÀNH CÔNG]: Bài học '${existing.task}' (ID: ${existing.id}) đã được thăng cấp từ ${oldScore}% lên ${newScore}% (${newGrade} - Phiên bản v${existing.version}.0)!`,
            experience: existing
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi cập nhật kinh nghiệm: ${err.message}` });
    }
});

// API: Xóa bỏ các bài học rác / không cần thiết theo ID
app.post('/api/delete-experience', async (req, res) => {
    try {
        const { id, ids, reason } = req.body;
        const targetIds = new Set();
        if (id) targetIds.add(id);
        if (Array.isArray(ids)) ids.forEach(i => targetIds.add(i));

        if (targetIds.size === 0) {
            return res.json({ success: false, error: "Cần cung cấp 'id' hoặc 'ids' các bài học cần xóa." });
        }

        if (!fs.existsSync(EXPERIENCES_FILE)) {
            return res.json({ success: true, message: "Kho kinh nghiệm đang trống.", deletedCount: 0 });
        }

        let experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        const originalCount = experiences.length;

        const filtered = experiences.filter(e => !targetIds.has(e.id));
        const deletedCount = originalCount - filtered.length;

        await experiencesMutex.lock(async () => {
            await fsPromises.writeFile(EXPERIENCES_FILE, JSON.stringify(filtered, null, 2), 'utf8');
        });
        rebuildExperiencesMarkdown(filtered);

        res.json({
            success: true,
            deletedCount: deletedCount,
            remainingCount: filtered.length,
            message: `🗑️ Đã xóa thành công ${deletedCount} bài học không cần thiết (Lý do: ${reason || 'Loại bỏ bài học rác / trùng lặp theo chỉ đạo'}). Kho kinh nghiệm còn lại ${filtered.length} bài học tinh hoa.`
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi xóa kinh nghiệm: ${err.message}` });
    }
});

// Lấy tất cả kinh nghiệm đã học
app.get('/api/get-experiences', (req, res) => {
    try {
        if (!fs.existsSync(EXPERIENCES_FILE)) {
            return res.json({ success: true, experiences: [], total: 0 });
        }
        const experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        res.json({ success: true, experiences: experiences.reverse(), total: experiences.length });
    } catch (err) {
        res.json({ success: false, error: `Lỗi đọc kinh nghiệm: ${err.message}` });
    }
});

/**
 * BỘ DÒ & DUYỆT GIÁ TRỊ KINH NGHIỆM (Intelligent Experience Vetting & Gatekeeper Engine)
 * Phân tích và thẩm định xem một câu hỏi/nhiệm vụ có thực sự xứng đáng để AI đầu tư thời gian
 * lên mạng tra cứu (WEB_SEARCH) và đúc kết thành kinh nghiệm dài hạn (SAVE_EXPERIENCE) hay không.
 * 
 * 4 Miền Tri Thức Giá Trị Cao Được Ưu Tiên:
 * 1. COMMUNICATION_MASTERY: Biểu cảm & Cách nói chuyện / Giao tiếp / Đàm phán / Tâm lý / EQ
 * 2. WORKFLOW_MASTERY: Quy trình & Cách làm việc Chuẩn mực / SOP / Best Practices / Clean Architecture
 * 3. DELEGATION_MASTERY: Nghệ thuật Giao việc & Quản trị / Phân quyền / Tiêu chí bàn giao / Giám sát
 * 4. TECHNICAL_CHALLENGE: Thử thách Kỹ thuật Chuyên sâu / Lỗi dị thường / Công nghệ mới 2026
 * 
 * Loại trừ Tuyệt đối:
 * - Chào hỏi, xã giao ("hello", "chào", "hi", "bạn là ai", v.v.)
 * - Câu hỏi đố vui cơ bản, kiến thức phổ thông đại trà
 * - Tác vụ đơn giản trong tầm giải quyết trực tiếp của LLM
 */
function classifyExperienceWorthy(query) {
    if (!query || typeof query !== 'string') {
        return {
            worthyToLearn: false,
            domain: "TRIVIAL_OR_EMPTY",
            domainName: "Rỗng Hoặc Không Xác Định",
            reason: "Truy vấn không chứa nội dung hợp lệ.",
            suggestedSearchQuery: "",
            suggestedFocus: ""
        };
    }

    const raw = query.trim();
    const qLower = raw.toLowerCase();

    // 1. BỘ LỌC CHẶN XÃ GIAO / ĐƠN GIẢN / KHÔNG ĐÁNG HỌC (Strict Anti-Trivial Filter)
    const isGreetingOrCasual = /^(chào|hello|hi|hey|alo|halo|chao ban|chào bạn|xin chào|good morning|good evening|bye|tạm biệt|cảm ơn|thank|thanks|ok|okay|yes|no)\b/i.test(qLower) && raw.length <= 40;
    const isBasicIdentity = /(bạn là ai|tên bạn là gì|who are you|bạn có khỏe không|hôm nay thế nào|mấy giờ rồi|thời tiết thế nào)/i.test(qLower);
    const isBasicMathOrFact = /^(\d+[\s\+\-\*\/]+\d+|thủ đô của|mặt trời mọc|con mèo có mấy)/i.test(qLower);
    const isUltraShortGeneric = raw.length < 10 && !/(giao việc|biểu cảm|nói chuyện|quy trình|sop|lỗi|bug|cách)/i.test(qLower);

    if (isGreetingOrCasual || isBasicIdentity || isBasicMathOrFact || isUltraShortGeneric) {
        return {
            worthyToLearn: false,
            domain: "TRIVIAL_OR_CONVERSATIONAL",
            domainName: "Giao Tiếp Xã Giao & Thông Thường",
            reason: "Yêu cầu mang tính chào hỏi, giao tiếp cơ bản hoặc kiến thức phổ thông trong tầm tay. Giải quyết trực tiếp ngay lập tức, KHÔNG tốn thời gian tra cứu mạng hay nạp vào trí nhớ dài hạn.",
            suggestedSearchQuery: "",
            suggestedFocus: ""
        };
    }

    // 2. MIỀN 1: BIỂU CẢM & CÁCH NÓI CHUYỆN / GIAO TIẾP (COMMUNICATION_MASTERY)
    const commPatterns = [
        /biểu\s*cảm/i, /cách\s*nói\s*chuyện/i, /cách\s*giao\s*tiếp/i, /nghệ\s*thuật\s*giao\s*tiếp/i,
        /giao\s*tiếp\s*khéo/i, /kỹ\s*năng\s*giao\s*tiếp/i, /ứng\s*xử/i, /đàm\s*phán/i, /thuyết\s*phục/i,
        /tâm\s*lý\s*khách\s*hàng/i, /xử\s*lý\s*phàn\s*nàn/i, /xử\s*lý\s*từ\s*chối/i, /khách\s*hàng\s*tức\s*giận/i,
        /ngữ\s*điệu/i, /văn\s*phong/i, /xưng\s*hô/i, /cách\s*chào\s*hỏi/i, /cold\s*outreach/i, /cold\s*email/i,
        /cold\s*message/i, /proposal/i, /kịch\s*bản\s*chốt\s*sale/i, /kịch\s*bản\s*nhắn\s*tin/i, /khen\s*ngợi/i,
        /từ\s*chối\s*khéo/i, /xoa\s*dịu/i, /thấu\s*cảm/i, /eq/i, /emotional\s*intelligence/i, /tone\s*of\s*voice/i,
        /body\s*language/i, /active\s*listening/i, /lắng\s*nghe\s*tích\s*cực/i, /xung\s*đột/i, /hòa\s*giải/i,
        /khiếu\s*nại/i, /chăm\s*sóc\s*khách\s*hàng/i, /giao\s*tiếp\s*doanh\s*nghiệp/i
    ];
    if (commPatterns.some(p => p.test(qLower))) {
        return {
            worthyToLearn: true,
            domain: "COMMUNICATION_MASTERY",
            domainName: "Biểu Cảm & Nghệ Thuật Giao Tiếp",
            priority: "TOP_TIER",
            reason: "Chủ đề thuộc miền Nghệ thuật Giao tiếp, Biểu cảm và Tâm lý ứng xử chuyên sâu - Đây là năng lực cốt lõi giúp AI tương tác tinh tế, thuyết phục và chuyên nghiệp như chuyên gia hàng đầu.",
            suggestedSearchQuery: `${raw} best practices communication psychology negotiation tactics`,
            suggestedFocus: "Nghiên cứu tâm lý học hành vi, nghệ thuật đàm phán Harvard, kỹ năng giao tiếp tinh tế, ngữ điệu và văn phong chuyên nghiệp theo ngữ cảnh."
        };
    }

    // 3. MIỀN 2: CÁCH LÀM VIỆC & QUY TRÌNH CHUẨN MỰC (WORKFLOW_MASTERY)
    const workPatterns = [
        /cách\s*làm\s*việc/i, /quy\s*trình\s*làm\s*việc/i, /quy\s*trình\s*chuẩn/i, /tiêu\s*chuẩn\s*làm\s*việc/i,
        /workflow/i, /sop\b/i, /standard\s*operating\s*procedure/i, /best\s*practice/i, /tối\s*ưu\s*quy\s*trình/i,
        /quản\s*lý\s*thời\s*gian/i, /phương\s*pháp\s*làm\s*việc/i, /agile/i, /scrum/i, /kanban/i, /deep\s*work/i,
        /tiêu\s*chuẩn\s*kỹ\s*thuật/i, /clean\s*code/i, /refactoring/i, /kiến\s*trúc\s*hệ\s*thống/i, /code\s*review/i,
        /ci\/cd/i, /devops\s*workflow/i, /giải\s*quyết\s*vấn\s*đề/i, /root\s*cause\s*analysis/i, /5\s*whys/i,
        /tổ\s*chức\s*công\s*việc/i, /hiệu\s*suất\s*công\s*việc/i, /tối\s*ưu\s*năng\s*suất/i, /phong\s*cách\s*làm\s*việc/i
    ];
    if (workPatterns.some(p => p.test(qLower))) {
        return {
            worthyToLearn: true,
            domain: "WORKFLOW_MASTERY",
            domainName: "Quy Trình & Cách Làm Việc Chuẩn Mực",
            priority: "TOP_TIER",
            reason: "Chủ đề thuộc miền Quy trình & Phương pháp làm việc tối ưu - Cần tích lũy các tiêu chuẩn chuẩn hóa (SOP), kiến trúc sạch và best practices quốc tế.",
            suggestedSearchQuery: `${raw} standard operating procedure best practices industry standards`,
            suggestedFocus: "Nghiên cứu quy trình chuẩn hóa SOP, best practices kỹ thuật quốc tế, tối ưu hóa năng suất và phương pháp luận chuyên sâu."
        };
    }

    // 4. MIỀN 3: CÁCH GIAO VIỆC & QUẢN TRỊ ĐỘI NGŨ / TÁC NHÂN (DELEGATION_MASTERY)
    const delegPatterns = [
        /cách\s*giao\s*việc/i, /giao\s*việc/i, /ủy\s*quyền/i, /phân\s*quyền/i, /phân\s*công/i, /giao\s*nhiệm\s*vụ/i,
        /quản\s*trị\s*nhân\s*sự/i, /quản\s*lý\s*chuyên\s*viên/i, /quản\s*lý\s*cấp\s*dưới/i, /điều\s*phối\s*nhóm/i,
        /tiêu\s*chí\s*bàn\s*giao/i, /tiêu\s*chí\s*nghiệm\s*thu/i, /kpi/i, /okr/i, /smart\s*goals/i, /bant/i,
        /feedback\s*xây\s*dựng/i, /phản\s*hồi\s*nhân\s*viên/i, /giám\s*sát\s*tiến\s*độ/i, /tránh\s*vi\s*mô/i,
        /micro-?management/i, /leadership/i, /lãnh\s*đạo/i, /quản\s*trị\s*rủi\s*ro/i, /task\s*delegation/i,
        /accountability/i, /multi-agent\s*orchestration/i, /ma\s*trận\s*raci/i, /raci/i, /đôn\s*đốc/i, /nhắc\s*nhở\s*tiến\s*độ/i
    ];
    if (delegPatterns.some(p => p.test(qLower))) {
        return {
            worthyToLearn: true,
            domain: "DELEGATION_MASTERY",
            domainName: "Nghệ Thuật Giao Việc & Quản Trị Đội Ngũ",
            priority: "TOP_TIER",
            reason: "Chủ đề thuộc miền Nghệ thuật Giao việc và Quản trị - Cần nắm vững nguyên tắc ủy quyền chuẩn SMART/BANT, tiêu chuẩn nghiệm thu và phản hồi thúc đẩy nhân sự.",
            suggestedSearchQuery: `${raw} effective task delegation leadership management frameworks`,
            suggestedFocus: "Nghiên cứu nguyên tắc ủy quyền chuẩn SMART/BANT, nghệ thuật phản hồi mang tính xây dựng, cơ chế giám sát và phối hợp đa tác nhân."
        };
    }

    // 5. MIỀN 4: THỬ THÁCH KỸ THUẬT & CÔNG NGHỆ CHUYÊN SÂU (TECHNICAL_CHALLENGE)
    const techPatterns = [
        /lỗi\s*(dị\s*thường|nghiêm\s*trọng|phức\s*tạp|hiểm\s*hóc|không\s*rõ|lạ)/i, /crash/i, /memory\s*leak/i,
        /race\s*condition/i, /deadlock/i, /concurrency/i, /tối\s*ưu\s*hiệu\s*năng/i, /performance\s*tuning/i,
        /microservices/i, /lỗ\s*hổng\s*bảo\s*mật/i, /security\s*vulnerability/i, /cve-\d+/i, /zero-?day/i,
        /anti-?bot/i, /puppeteer\s*stealth/i, /cloudflare\s*bypass/i, /oauth2/i, /distributed\s*system/i,
        /hệ\s*thống\s*phân\s*tán/i, /database\s*indexing/i, /query\s*optimization/i, /thuật\s*toán/i,
        /mô\s*hình\s*ai\s*mới/i, /llm\s*agent\s*runtime/i, /prompt\s*engineering\s*advanced/i, /docker/i, /kubernetes/i
    ];
    if (techPatterns.some(p => p.test(qLower))) {
        return {
            worthyToLearn: true,
            domain: "TECHNICAL_CHALLENGE",
            domainName: "Thử Thách Kỹ Thuật & Công Nghệ Chuyên Sâu",
            priority: "HIGH_TIER",
            reason: "Chủ đề kỹ thuật phức tạp, tiềm ẩn rủi ro hệ thống hoặc công nghệ mới - Cần tra cứu tài liệu chính thức và case study quốc tế để xây dựng giải pháp bền vững.",
            suggestedSearchQuery: `${raw} deep dive troubleshooting solution guide`,
            suggestedFocus: "Nghiên cứu tài liệu chính thức, RFC, GitHub issues và case study thế giới để xử lý triệt để bài toán khó."
        };
    }

    // 6. MIỀN 5: NGHIÊN CỨU HỌC THUẬT, PHÂN TÍCH CHUYÊN SÂU & TIỀM NĂNG CON NGƯỜI (RESEARCH_AND_ACADEMIC)
    const researchPatterns = [
        /phân\s*tích\s*(sâu|chi\s*tiết|toàn\s*diện)?/i, /nghiên\s*cứu\s*(sâu|chi\s*tiết|toàn\s*diện)?/i,
        /tìm\s*hiểu\s*(về|sâu)?/i, /sức\s*mạnh\s*tiềm\s*năng/i, /tiềm\s*năng\s*con\s*người/i,
        /não\s*bộ/i, /thần\s*kinh\s*học/i, /sinh\s*lý\s*học/i, /khoa\s*học/i, /báo\s*cáo\s*canonical/i,
        /thẩm\s*định\s*học\s*thuật/i, /kiểm\s*chứng\s*khoa\s*học/i, /tổng\s*quan\s*thị\s*trường/i, /chiến\s*lược\s*toàn\s*diện/i
    ];
    if (researchPatterns.some(p => p.test(qLower))) {
        return {
            worthyToLearn: true,
            domain: "RESEARCH_AND_ACADEMIC",
            domainName: "Nghiên Cứu Học Thuật & Phân Tích Chuyên Sâu",
            priority: "TOP_TIER",
            reason: "Chủ đề học thuật/nghiên cứu chuyên sâu — BẮT BUỘC triệu tập Hội đồng Chuyên gia ('FORM_SPECIALIST_TEAM') và tra cứu Internet ('WEB_SEARCH' PubMed/Google Scholar) để kiểm chứng thực nghiệm trước khi xuất bản báo cáo canonical.",
            suggestedSearchQuery: `${raw} scientific peer reviewed research mechanisms`,
            suggestedFocus: "Tra cứu tài liệu học thuật gốc (PubMed, Nature, Science), đối chiếu cơ chế phân tử và thẩm định qua Hội đồng Chuyên gia."
        };
    }

    // 7. TRƯỜNG HỢP CÂU HỎI THƯỜNG / KHÔNG THUỘC MIỀN ƯU TIÊN
    const words = raw.split(/\s+/).filter(Boolean);
    const hasDeepInquiry = /(nghiên\s*cứu\s*sâu|phân\s*tích\s*chi\s*tiết|chiến\s*lược\s*toàn\s*diện|tổng\s*quan\s*thị\s*trường)/i.test(qLower);
    if (words.length >= 8 && hasDeepInquiry) {
        return {
            worthyToLearn: true,
            domain: "COMPLEX_INQUIRY",
            domainName: "Nghiên Cứu Chuyên Sâu Theo Yêu Cầu",
            priority: "MEDIUM_TIER",
            reason: "Yêu cầu có tính phức tạp và đòi hỏi nghiên cứu dữ liệu sâu rộng.",
            suggestedSearchQuery: `${raw} in-depth analysis guide`,
            suggestedFocus: "Thu thập dữ liệu thực tế và phân tích đa chiều."
        };
    }

    // Mặc định: Câu hỏi bình thường, nhiệm vụ trong tầm tay -> Không cần tra mạng tốn thời gian
    return {
        worthyToLearn: false,
        domain: "STANDARD_TASK",
        domainName: "Tác Vụ Tiêu Chuẩn Trong Tầm Tay",
        reason: "Yêu cầu nằm trong phạm vi năng lực sẵn có của AI. Nên thực thi trực tiếp, không cần tốn thời gian tra cứu mạng hay lưu trữ kinh nghiệm thừa.",
        suggestedSearchQuery: "",
        suggestedFocus: ""
    };
}

// API: Thẩm định xem chủ đề/nhiệm vụ có đáng bỏ thời gian tra cứu mạng & đúc kết kinh nghiệm hay không
app.post('/api/vet-experience-need', (req, res) => {
    try {
        const { query } = req.body;
        const vetting = classifyExperienceWorthy(query);
        res.json({ success: true, query, ...vetting });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

// Tìm kiếm kinh nghiệm liên quan theo độ phù hợp kết hợp Bộ Dò & Duyệt Giá Trị Kinh Nghiệm
app.post('/api/search-experiences', (req, res) => {
    try {
        const { query } = req.body;
        const vetting = classifyExperienceWorthy(query);

        if (!fs.existsSync(EXPERIENCES_FILE)) {
            if (vetting.worthyToLearn) {
                return res.json({
                    success: true,
                    query: query || '',
                    matches: [],
                    totalMatches: 0,
                    memoryStatus: "WORTHY_TO_LEARN",
                    worthyToLearn: true,
                    domain: vetting.domain,
                    domainName: vetting.domainName,
                    priority: vetting.priority,
                    reason: vetting.reason,
                    suggestedSearchQuery: vetting.suggestedSearchQuery,
                    suggestedFocus: vetting.suggestedFocus,
                    instruction: `🎯 [BỘ DÒ & DUYỆT TRI THỨC]: Phát hiện chủ đề thuộc miền giá trị cao "${vetting.domainName}". Kho trí nhớ hiện chưa có bài học. BẠN NÊN DÀNH THỜI GIAN LÊN MẠNG TRA CỨU ('WEB_SEARCH' hoặc 'RESEARCH_EXPERIENCE_ON_WEB') với từ khóa: "${vetting.suggestedSearchQuery}" để thu thập tri thức chuẩn thế giới, sau đó giải quyết nhiệm vụ và đúc kết bài học tinh hoa bằng 'SAVE_EXPERIENCE'.`
                });
            } else {
                return res.json({
                    success: true,
                    query: query || '',
                    matches: [],
                    totalMatches: 0,
                    memoryStatus: "RESOLVE_DIRECTLY",
                    worthyToLearn: false,
                    domain: vetting.domain,
                    domainName: vetting.domainName,
                    reason: vetting.reason,
                    instruction: `⚡ [BỘ DÒ & DUYỆT TRI THỨC]: Yêu cầu "${query || ''}" nằm trong tầm giải quyết trực tiếp hoặc mang tính giao tiếp thông thường. TUYỆT ĐỐI KHÔNG tốn thời gian tra cứu Internet và KHÔNG lưu bài học rác vào Trí nhớ. Hãy giải quyết trực tiếp và súc tích bằng năng lực sẵn có!`
                });
            }
        }

        const experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        if (!query) {
            return res.json({ success: true, matches: experiences.slice(-5).reverse(), total: experiences.length, vetting });
        }

        const qLower = query.toLowerCase().trim();
        const cleanQueryWords = qLower.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 2);

        // Xếp hạng theo độ liên quan thực chất & chống dương tính giả (Anti-False-Positive Engine)
        const matches = experiences.map(exp => {
            const fullText = `${exp.task} ${exp.problem} ${exp.solution} ${exp.takeaway} ${(exp.tags || []).join(' ')}`.toLowerCase();
            let score = 0;
            
            // 1. Cụm từ nguyên vẹn trùng khớp
            if (qLower.length >= 6 && fullText.includes(qLower)) {
                score += 25;
            }

            // 2. Độ tương đồng với đề tài bài toán (task) và bài học cốt lõi (takeaway)
            const simTask = calculateTextSimilarity(query, exp.task);
            const simTakeaway = calculateTextSimilarity(query, exp.takeaway);
            score += simTask * 15;
            score += simTakeaway * 8;

            // 3. Khớp tags
            const tags = (exp.tags || []).map(t => String(t).toLowerCase());
            let matchedTagCount = 0;
            cleanQueryWords.forEach(w => {
                if (tags.some(t => t === w || t.replace(/_/g, ' ').includes(w))) {
                    matchedTagCount++;
                }
            });
            score += matchedTagCount * 2;

            // 4. Đo tỷ lệ từ khóa thực chất của query có mặt trong bài học
            let matchedWordsInFullText = 0;
            cleanQueryWords.forEach(w => {
                if (fullText.includes(w)) matchedWordsInFullText++;
            });
            const wordRatio = cleanQueryWords.length > 0 ? (matchedWordsInFullText / cleanQueryWords.length) : 0;

            return { exp, score, simTask, simTakeaway, wordRatio, matchedWordsInFullText };
        })
        .filter(item => {
            // Cụm từ trùng khớp hoàn toàn: Luôn duyệt
            if (item.score >= 25) return true;
            // Đề tài nhiệm vụ (task) có độ tương đồng cao: Luôn duyệt
            if (item.simTask >= 0.18) return true;
            // Với truy vấn từ 3 từ trở lên: Yêu cầu tối thiểu 40% từ khóa của truy vấn phải xuất hiện VÀ điểm đạt chuẩn >= 2.5
            if (cleanQueryWords.length >= 3) {
                return item.wordRatio >= 0.40 && item.score >= 2.5;
            }
            // Với truy vấn ngắn (1-2 từ): Bắt buộc phải có từ khóa xuất hiện VÀ điểm >= 2.0
            return item.matchedWordsInFullText >= 1 && item.score >= 2.0;
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 5) // Chỉ lấy tối đa 5 kinh nghiệm tinh hoa nhất
        .map(item => item.exp);

        if (matches.length === 0) {
            if (vetting.worthyToLearn) {
                return res.json({
                    success: true,
                    query: query,
                    matches: [],
                    totalMatches: 0,
                    memoryStatus: "WORTHY_TO_LEARN",
                    worthyToLearn: true,
                    domain: vetting.domain,
                    domainName: vetting.domainName,
                    priority: vetting.priority,
                    reason: vetting.reason,
                    suggestedSearchQuery: vetting.suggestedSearchQuery,
                    suggestedFocus: vetting.suggestedFocus,
                    instruction: `🎯 [BỘ DÒ & DUYỆT TRI THỨC]: Phát hiện chủ đề thuộc miền giá trị cao "${vetting.domainName}". Kho trí nhớ hiện chưa có bài học. BẠN NÊN DÀNH THỜI GIAN LÊN MẠNG TRA CỨU ('WEB_SEARCH' hoặc 'RESEARCH_EXPERIENCE_ON_WEB') với từ khóa: "${vetting.suggestedSearchQuery}" để thu thập tri thức chuẩn thế giới, sau đó giải quyết nhiệm vụ và đúc kết bài học tinh hoa bằng 'SAVE_EXPERIENCE'.`
                });
            } else {
                return res.json({
                    success: true,
                    query: query,
                    matches: [],
                    totalMatches: 0,
                    memoryStatus: "RESOLVE_DIRECTLY",
                    worthyToLearn: false,
                    domain: vetting.domain,
                    domainName: vetting.domainName,
                    reason: vetting.reason,
                    instruction: `⚡ [BỘ DÒ & DUYỆT TRI THỨC]: Yêu cầu "${query}" nằm trong tầm giải quyết trực tiếp hoặc mang tính giao tiếp thông thường. TUYỆT ĐỐI KHÔNG tốn thời gian tra cứu Internet và KHÔNG lưu bài học rác vào Trí nhớ. Hãy giải quyết trực tiếp và súc tích bằng năng lực sẵn có!`
                });
            }
        }

        res.json({
            success: true,
            query: query,
            matches: matches,
            totalMatches: matches.length,
            memoryStatus: "FOUND",
            worthyToLearn: vetting.worthyToLearn,
            domain: vetting.domain,
            domainName: vetting.domainName,
            priority: vetting.priority,
            reason: vetting.reason,
            suggestedSearchQuery: vetting.suggestedSearchQuery,
            suggestedFocus: vetting.suggestedFocus,
            vetting: vetting,
            instruction: `Đã tìm thấy ${matches.length} bài học kinh nghiệm phù hợp trong kho trí nhớ. Hãy áp dụng các bài học và giải pháp này để hoàn thành nhiệm vụ.`
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi tìm kiếm kinh nghiệm: ${err.message}` });
    }
});

// API: Tự động tìm kiếm phương án vá lỗi từ kho kinh nghiệm (Self-Healing Remedy Lookup Engine)
app.post('/api/find-remedy-for-error', (req, res) => {
    try {
        const { error, toolName, context } = req.body;
        if (!error) return res.json({ found: false });
        if (!fs.existsSync(EXPERIENCES_FILE)) return res.json({ found: false });

        const experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        const errLower = (error + ' ' + (toolName || '') + ' ' + (context || '')).toLowerCase();

        // Tách từ khóa lỗi
        const errWords = errLower.split(/[\s,.:;!?'"()\[\]{}\/\\_-]+/).filter(w => w.length >= 3 && !['error', 'failed', 'cannot', 'null', 'undefined', 'exception', 'false'].includes(w));

        const scored = experiences.map(exp => {
            const taskStr = (exp.task || '').toLowerCase();
            const probStr = (exp.problem || '').toLowerCase();
            const solStr = (exp.solution || '').toLowerCase();
            const tagsStr = (exp.tags || []).join(' ').toLowerCase();
            const full = `${taskStr} ${probStr} ${solStr} ${tagsStr}`;

            let matchScore = 0;
            errWords.forEach(word => {
                if (probStr.includes(word)) matchScore += 4; // Khớp vấn đề trong quá khứ
                else if (taskStr.includes(word)) matchScore += 3;
                else if (tagsStr.includes(word)) matchScore += 2;
                else if (solStr.includes(word)) matchScore += 1;
            });

            if (toolName && full.includes(toolName.toLowerCase())) matchScore += 3;

            return { exp, matchScore };
        })
        .filter(item => item.matchScore >= 4)
        .sort((a, b) => b.matchScore - a.matchScore);

        if (scored.length > 0) {
            const best = scored[0].exp;
            return res.json({
                found: true,
                matchScore: scored[0].matchScore,
                remedy: {
                    id: best.id,
                    task: best.task,
                    problem: best.problem,
                    solution: best.solution,
                    takeaway: best.takeaway,
                    grade: best.grade,
                    qualityScore: best.qualityScore
                }
            });
        }

        res.json({ found: false });
    } catch (err) {
        res.json({ found: false, error: err.message });
    }
});

// API: Tinh lọc và dọn dẹp kho kinh nghiệm (Memory Pruning)
app.post('/api/prune-experiences', async (req, res) => {
    try {
        if (!fs.existsSync(EXPERIENCES_FILE)) {
            return res.json({ success: true, message: 'Kho kinh nghiệm đang trống.', removedCount: 0 });
        }

        let experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        const originalCount = experiences.length;

        // 1. Loại bỏ các bài test nháp, quá ngắn hoặc vô nghĩa
        experiences = experiences.filter(exp => {
            const taskStr = (exp.task || '').trim();
            const totalLen = taskStr.length + (exp.problem || '').length + (exp.solution || '').length + (exp.takeaway || '').length;
            const tagList = Array.isArray(exp.tags) ? exp.tags : (exp.tags ? [exp.tags] : []);
            const isTest = /^(test|thử nghiệm|kiểm tra)(\s+(tự\s*học|api|chức\s*năng|lưu|bộ nhớ))?$/i.test(taskStr);
            const hasTestTag = tagList.some(t => /^(test|thử\s*nghiệm)$/i.test(String(t).trim()));
            const isTrivialSolution = /^(gọi api thành công|hoạt động trơn tru|ok|done|test)$/i.test((exp.solution || '').trim());
            
            if (totalLen < 40) return false;
            if (isTest && (isTrivialSolution || hasTestTag || totalLen < 120)) return false;
            if (hasTestTag && totalLen < 120) return false;
            return true;
        });

        // 2. Gộp các bài học trùng lặp còn sót lại & Chuẩn hóa điểm chất lượng
        let deduped = [];
        for (const exp of experiences) {
            let found = false;
            for (let d of deduped) {
                const simTask = calculateTextSimilarity(exp.task, d.task);
                const simTakeaway = calculateTextSimilarity(exp.takeaway, d.takeaway);
                const score = (simTask * 0.5) + (simTakeaway * 0.5);
                if (simTask >= 0.60 || simTakeaway >= 0.50 || score >= 0.42) {
                    found = true;
                    const dScore = d.qualityScore || calculateQualityScore(d);
                    const expScore = exp.qualityScore || calculateQualityScore(exp);
                    d.version = d.version || 1;
                    d.evolutionHistory = d.evolutionHistory || [];

                    if (expScore > dScore) {
                        d.version += 1;
                        d.evolutionHistory.push({
                            date: new Date().toLocaleString('vi-VN'),
                            fromScore: dScore,
                            toScore: expScore,
                            version: `v${d.version}.0`,
                            reason: `Dọn dẹp & hợp nhất bài học chất lượng cao hơn (${dScore}% ➔ ${expScore}%)`
                        });
                        const prevSol = d.solution;
                        d.solution = exp.solution + (!exp.solution.includes(prevSol.slice(0, 30)) ? ` | [Kế thừa]: ${prevSol}` : '');
                        d.takeaway = exp.takeaway;
                        d.qualityScore = expScore;
                        d.grade = getQualityGrade(expScore);
                    } else {
                        if (!d.solution.includes(exp.solution.slice(0, 35))) {
                            d.solution += ` | Bổ sung: ${exp.solution}`;
                        }
                        if (!d.takeaway.includes(exp.takeaway.slice(0, 35))) {
                            d.takeaway += ` | Cập nhật: ${exp.takeaway}`;
                        }
                        d.qualityScore = dScore;
                        d.grade = d.grade || getQualityGrade(dScore);
                    }
                    d.tags = Array.from(new Set([...(d.tags || []), ...(exp.tags || [])]));
                    break;
                }
            }
            if (!found) {
                exp.qualityScore = exp.qualityScore || calculateQualityScore(exp);
                exp.grade = exp.grade || getQualityGrade(exp.qualityScore);
                exp.version = exp.version || 1;
                exp.evolutionHistory = exp.evolutionHistory || [];
                deduped.push(exp);
            }
        }

        const removedCount = originalCount - deduped.length;
        await experiencesMutex.lock(async () => {
            await fsPromises.writeFile(EXPERIENCES_FILE, JSON.stringify(deduped, null, 2), 'utf8');
        });
        rebuildExperiencesMarkdown(deduped);

        res.json({
            success: true,
            message: `Đã dọn dẹp và tinh lọc kho kinh nghiệm: Loại bỏ ${removedCount} mục rác/trùng lặp, bảo tồn trọn vẹn ${deduped.length} bài học tinh hoa!`,
            originalCount: originalCount,
            currentCount: deduped.length,
            removedCount: removedCount
        });
    } catch (err) {
        res.json({ success: false, error: `Lỗi tinh lọc kinh nghiệm: ${err.message}` });
    }
});

// =========================================================================

// Memory Stats — Thống kê toàn diện kho trí nhớ dài hạn
app.get('/api/memory-stats', (req, res) => {
    try {
        let experiences = [];
        if (fs.existsSync(EXPERIENCES_FILE)) {
            experiences = JSON.parse(fs.readFileSync(EXPERIENCES_FILE, 'utf8') || '[]');
        }
        const totalScore = experiences.reduce((sum, e) => sum + (e.qualityScore || 0), 0);
        const avgScore = experiences.length > 0 ? Math.round(totalScore / experiences.length) : 0;

        // Top tags
        const tagCount = {};
        experiences.forEach(e => (e.tags || []).forEach(t => { if (t) tagCount[t] = (tagCount[t] || 0) + 1; }));
        const topTags = Object.entries(tagCount).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([tag, count]) => ({ tag, count }));

        // Score distribution
        const dist = { mastery: 0, production: 0, actionable: 0, standard: 0, preliminary: 0 };
        experiences.forEach(e => {
            const s = e.qualityScore || 0;
            if (s >= 90) dist.mastery++;
            else if (s >= 80) dist.production++;
            else if (s >= 70) dist.actionable++;
            else if (s >= 60) dist.standard++;
            else dist.preliminary++;
        });

        const expSize = fs.existsSync(EXPERIENCES_FILE) ? fs.statSync(EXPERIENCES_FILE).size : 0;
        const mdSize = fs.existsSync(EXPERIENCES_MD) ? fs.statSync(EXPERIENCES_MD).size : 0;
        const researchCount = fs.existsSync(RESEARCH_DIR) ? fs.readdirSync(RESEARCH_DIR).length : 0;

        res.json({
            success: true,
            summary: {
                totalExperiences: experiences.length,
                averageQualityScore: avgScore,
                topScore: experiences.length > 0 ? Math.max(...experiences.map(e => e.qualityScore || 0)) : 0,
                totalVersions: experiences.reduce((s, e) => s + (e.version || 1), 0)
            },
            scoreDistribution: dist,
            topTags,
            storage: {
                experiencesJson: `${Math.round(expSize / 1024)} KB`,
                experiencesMd: `${Math.round(mdSize / 1024)} KB`,
                researchFiles: researchCount
            },
            recentExperiences: experiences.slice(-3).reverse().map(e => ({
                id: e.id, task: e.task, qualityScore: e.qualityScore, grade: e.grade, dateFormatted: e.dateFormatted
            }))
        });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});
}

module.exports = { registerMemoryRoutes };
