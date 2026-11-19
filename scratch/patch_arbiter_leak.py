with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Update lines 1340-1342 (rawSol length < 200)
old_rawSol = """                            } else if (rawSol.length < 200 && !this._isInvalidTelemetryOrLink(rawSol)) {
                                extractedAns = rawSol;
                            }"""

new_rawSol = """                            } else if (/^-?\\d+(?:\\.\\d+)?$/.test(rawSol) && !this._isMetaObjectiveOrGeneric(rawSol)) {
                                extractedAns = rawSol;
                            }"""

# 2. Update lines 1401-1403 (cleanPriorText length < 200)
old_cleanPrior = """                            } else if (cleanPriorText.length < 200) {
                                extractedAns = cleanPriorText.trim();
                            }"""

new_cleanPrior = """                            } else if (/^-?\\d+(?:\\.\\d+)?$/.test(cleanPriorText.trim()) && !this._isMetaObjectiveOrGeneric(cleanPriorText)) {
                                extractedAns = cleanPriorText.trim();
                            }"""

# 3. Add action descriptions & status notices to _isMetaObjectiveOrGeneric
old_meta = """        // 3. Meta-surrender and unresolved task statements (Reject internal deliberation leaks)
        if (/^(?:need to|unable to|cannot|could not|failed to|not found|unknown|unclear|refine logic|tbd|pending|không thể|chưa thể|cần tinh chỉnh)/i.test(trimmed)) return true;
        if (/^(?:i need|we need|it is necessary to|there is no)\\b/i.test(trimmed)) return true;"""

new_meta = """        // 3. Meta-surrender and unresolved task statements (Reject internal deliberation leaks)
        if (/^(?:need to|unable to|cannot|could not|failed to|not found|unknown|unclear|refine logic|tbd|pending|không thể|chưa thể|cần tinh chỉnh)/i.test(trimmed)) return true;
        if (/^(?:i need|we need|it is necessary to|there is no)\\b/i.test(trimmed)) return true;

        // 4. Action descriptions, query phrases, and status notices (never valid answers)
        if (/^(?:searching|looking|finding|querying|checking|investigating|inspecting|processing|fetching|retrieving)\\b/i.test(trimmed)) return true;
        if (/^(?:đang tìm|tìm kiếm|xác định|cần tìm|cần kiểm tra|truy vấn|đang xử lý|kết quả phân tích)\\b/i.test(trimmed)) return true;
        if (/^(?:dữ liệu không khả dụng|không có dữ liệu|not available|unavailable|none|null|nan|tbd)\\b/i.test(trimmed)) return true;"""

content_norm = content.replace('\r\n', '\n')
old_rawSol_norm = old_rawSol.replace('\r\n', '\n')
new_rawSol_norm = new_rawSol.replace('\r\n', '\n')
old_cleanPrior_norm = old_cleanPrior.replace('\r\n', '\n')
new_cleanPrior_norm = new_cleanPrior.replace('\r\n', '\n')
old_meta_norm = old_meta.replace('\r\n', '\n')
new_meta_norm = new_meta.replace('\r\n', '\n')

assert old_rawSol_norm in content_norm, "old_rawSol not found"
assert old_cleanPrior_norm in content_norm, "old_cleanPrior not found"
assert old_meta_norm in content_norm, "old_meta not found"

content_norm = content_norm.replace(old_rawSol_norm, new_rawSol_norm, 1)
content_norm = content_norm.replace(old_cleanPrior_norm, new_cleanPrior_norm, 1)
content_norm = content_norm.replace(old_meta_norm, new_meta_norm, 1)

if '\r\n' in content:
    content_norm = content_norm.replace('\n', '\r\n')

with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'w', encoding='utf-8') as f:
    f.write(content_norm)

print("SUCCESS: Patched arbiter leak in AgentOrchestrator.js!")
