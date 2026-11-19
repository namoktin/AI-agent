with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Update _isMetaObjectiveOrGeneric to reject surrender / meta-failure phrases
old_meta = """        // 2. Syntax fragments & punctuation noise
        if (/^[\\{\\}\\[\\]\\(\\)",:\\s]+$/.test(trimmed)) return true;
        if (/^(?:affiliation":|name":|id":|type":)\\s*\\{?$/i.test(trimmed)) return true;
        if (trimmed.endsWith('": {') || trimmed.endsWith('":')) return true;"""

new_meta = """        // 2. Syntax fragments & punctuation noise
        if (/^[\\{\\}\\[\\]\\(\\)",:\\s]+$/.test(trimmed)) return true;
        if (/^(?:affiliation":|name":|id":|type":)\\s*\\{?$/i.test(trimmed)) return true;
        if (trimmed.endsWith('": {') || trimmed.endsWith('":')) return true;

        // 3. Meta-surrender and unresolved task statements (Reject internal deliberation leaks)
        if (/^(?:need to|unable to|cannot|could not|failed to|not found|unknown|unclear|refine logic|tbd|pending|không thể|chưa thể|cần tinh chỉnh)/i.test(trimmed)) return true;
        if (/^(?:i need|we need|it is necessary to|there is no)\\b/i.test(trimmed)) return true;"""

content_norm = content.replace('\r\n', '\n')
old_meta_norm = old_meta.replace('\r\n', '\n')
new_meta_norm = new_meta.replace('\r\n', '\n')

if old_meta_norm in content_norm:
    content_norm = content_norm.replace(old_meta_norm, new_meta_norm, 1)
    print("SUCCESS: Updated _isMetaObjectiveOrGeneric")
else:
    print("FAILED: old_meta not found")

# 2. Add Exhaustive Finite-Set Search, De Morgan Negation Scope, and Temporal Revision Snapshot
old_axioms = """   - CHỈ SỐ ĐỆ QUY & NGƯỠNG PHƯƠNG TRÌNH (RECURRENCE & THRESHOLD INDEX INVARIANCE):
     Khi bài toán yêu cầu xác định chỉ số n nhỏ nhất để thỏa mãn phương trình đệ quy hoặc điều kiện so sánh hai trạng thái liên tiếp E(n) = E(n+1):
     Chỉ số cần báo cáo là chỉ số cơ sở n của vế trái biểu thức, TUYỆT ĐỐI KHÔNG lấy chỉ số bước kế tiếp n+1.

2. TIÊN ĐỀ NEO THỜI GIAN & PHÂN VÙNG QUY CHUẨN (TEMPORAL ANCHORING & OPERATIONAL REGIMES):
   - Mọi truy vấn về trạng thái, cấu trúc, số liệu hoặc quy chuẩn của một hệ thống BẮT BUỘC phải được neo chặt (anchor) vào đúng cửa sổ thời gian t_query trong đề bài.
   - TUYỆT ĐỐI KHÔNG dùng trạng thái hiện tại (t_now) để suy diễn cho thời điểm lịch sử (t_0). Mọi dữ liệu phải lấy từ bản lưu trữ/snapshot đúng tại thời điểm đó. Khi tính khoảng thời gian (delta t), điểm đầu và điểm cuối phải cùng thuộc mốc thời gian trong tư liệu, không lấy thời gian máy tính hiện tại.
   - Chuyển đổi phân vùng quy chuẩn (Operational Regime Shift): Khi áp dụng một bảng dữ liệu hoặc quy tắc tra cứu theo thời gian, BẮT BUỘC xác định thời điểm truy vấn thuộc chế độ vận hành tiêu chuẩn hay chế độ đặc biệt/ngoại lệ được hệ thống đó quy định."""

new_axioms = """   - CHỈ SỐ ĐỆ QUY & NGƯỠNG PHƯƠNG TRÌNH (RECURRENCE & THRESHOLD INDEX INVARIANCE):
     Khi bài toán yêu cầu xác định chỉ số n nhỏ nhất để thỏa mãn phương trình đệ quy hoặc điều kiện so sánh hai trạng thái liên tiếp E(n) = E(n+1):
     Chỉ số cần báo cáo là chỉ số cơ sở n của vế trái biểu thức, TUYỆT ĐỐI KHÔNG lấy chỉ số bước kế tiếp n+1.
   - DUYỆT CẠN TẬP HỢP CỰC TRỊ (EXHAUSTIVE FINITE-SET ENUMERATION):
     Khi yêu cầu tìm phần tử đạt giá trị cực trị (nhỏ nhất, lớn nhất, đầu tiên, muộn nhất) trong một tập hợp hữu hạn các thực thể:
     BẮT BUỘC lập danh sách toàn bộ các phần tử thuộc tập hợp đó, tính toán/tra cứu chỉ số cho từng phần tử và so sánh trên toàn tập. CẤM TUYỆT ĐỐI việc chỉ chọn ngẫu nhiên một vài phần tử tiêu biểu để so sánh vì sẽ gây bỏ sót kết quả.
   - PHẠM VI PHỦ ĐỊNH TRONG MỆNH ĐỀ LIÊN TỪ (DE MORGAN NEGATION SCOPE):
     Trong câu có cấu trúc phủ định kết hợp liên từ tuyển 'entities that do not [A or B]':
     Theo luật De Morgan, phạm vi phủ định bao trùm toàn bộ: not (A or B) <=> (not A) and (not B). Khi viết mã lọc dữ liệu, BẮT BUỘC áp dụng phép giao của hai điều kiện phủ định: (cond_A == False) & (cond_B == False).

2. TIÊN ĐỀ NEO THỜI GIAN & PHÂN VÙNG QUY CHUẨN (TEMPORAL ANCHORING & OPERATIONAL REGIMES):
   - Mọi truy vấn về trạng thái, cấu trúc, số liệu hoặc quy chuẩn của một hệ thống BẮT BUỘC phải được neo chặt (anchor) vào đúng cửa sổ thời gian t_query trong đề bài.
   - TUYỆT ĐỐI KHÔNG dùng trạng thái hiện tại (t_now) để suy diễn cho thời điểm lịch sử (t_0). Mọi dữ liệu phải lấy từ bản lưu trữ/snapshot đúng tại thời điểm đó. Khi tính khoảng thời gian (delta t), điểm đầu và điểm cuối phải cùng thuộc mốc thời gian trong tư liệu, không lấy thời gian máy tính hiện tại.
   - TRUY VẾT SNAPSHOT LỊCH SỬ (TEMPORAL REVISION RETRIEVAL): Khi truy vấn số liệu từ một trang web/nguồn trực tuyến tại một thời điểm lịch sử trong quá khứ, dữ liệu hiện tại không thể thay thế. Bắt buộc tra cứu bản lưu trữ lịch sử, revision history hoặc tài liệu phát hành đúng năm đó.
   - Chuyển đổi phân vùng quy chuẩn (Operational Regime Shift): Khi áp dụng một bảng dữ liệu hoặc quy tắc tra cứu theo thời gian, BẮT BUỘC xác định thời điểm truy vấn thuộc chế độ vận hành tiêu chuẩn hay chế độ đặc biệt/ngoại lệ được hệ thống đó quy định."""

old_axioms_norm = old_axioms.replace('\r\n', '\n')
new_axioms_norm = new_axioms.replace('\r\n', '\n')

if old_axioms_norm in content_norm:
    content_norm = content_norm.replace(old_axioms_norm, new_axioms_norm, 1)
    print("SUCCESS: Updated CORE_TIER5_AXIOMS")
else:
    print("FAILED: old_axioms not found")

if '\r\n' in content:
    content_norm = content_norm.replace('\n', '\r\n')

with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'w', encoding='utf-8') as f:
    f.write(content_norm)

print("FILE SAVED SUCCESSFULLY!")
