with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Update _isMetaObjectiveOrGeneric
old_meta = """        // 1. Placeholder tokens & generic template words
        if (/^(?:số|number|scalar|answer|đáp án|giá trị|value|result|placeholder|none|null|nan|undefined|n\/a|tbd|pending)$/i.test(trimmed)) return true;"""

new_meta = """        // 1. Placeholder tokens & generic template words
        if (/^(?:số|number|scalar|answer|đáp án|giá trị|value|result|placeholder|none|null|nan|undefined|n\/a|tbd|pending|not available|not found|unavailable|undetermined|unknown|unspecified|cannot determine)$/i.test(trimmed)) return true;"""

# 2. Add Code-First Automation to Axiom 1
old_ax1 = """   - PHẠM VI PHỦ ĐỊNH TRONG MỆNH ĐỀ LIÊN TỪ (DE MORGAN NEGATION SCOPE):
     Trong câu có cấu trúc phủ định kết hợp liên từ tuyển 'entities that do not [A or B]':
     Theo luật De Morgan, phạm vi phủ định bao trùm toàn bộ: not (A or B) <=> (not A) and (not B). Khi viết mã lọc dữ liệu, BẮT BUỘC áp dụng phép giao của hai điều kiện phủ định: (cond_A == False) & (cond_B == False)."""

new_ax1 = """   - PHẠM VI PHỦ ĐỊNH TRONG MỆNH ĐỀ LIÊN TỪ (DE MORGAN NEGATION SCOPE):
     Trong câu có cấu trúc phủ định kết hợp liên từ tuyển 'entities that do not [A or B]':
     Theo luật De Morgan, phạm vi phủ định bao trùm toàn bộ: not (A or B) <=> (not A) and (not B). Khi viết mã lọc dữ liệu, BẮT BUỘC áp dụng phép giao của hai điều kiện phủ định: (cond_A == False) & (cond_B == False).
   - BẮT BUỘC DÙNG MÃ THỰC THI CHO MỌI PHÉP ĐẾM & THỐNG KÊ TRỰC TUYẾN (CODE-FIRST AUTOMATION):
     Khi cần đếm số lượng tài nguyên (ảnh, liên kết, số lần xuất hiện, bảng biểu) trên các trang web hoặc tài liệu:
     TUYỆT ĐỐI CẤM phỏng đoán hoặc tuyên bố 'không khả thi với công cụ hiện tại' / 'Not available'.
     BẮT BUỘC viết mã Python tải nội dung (qua requests/urllib) và bóc tách cấu trúc (BeautifulSoup, regex) để đếm tự động bằng mã máy."""

# 3. Add Strict Criterion & Super-class preservation to Axiom 3
old_ax3 = """   - NGHỊCH ĐẢO QUAN HỆ BỘ PHẬN - THỂ THỐNG NHẤT (PART-WHOLE INVERSE RELATIONAL REASONING):
     Khi một đặc tính hoặc hướng vector được gán cho một BỘ PHẬN CỤC BỘ của một hệ thống:
     1. Xác định hướng/thuộc tính của chính bộ phận đó trong hệ quy chiếu không gian.
     2. Xác định mối quan hệ chuyển đổi hình học giữa bộ phận và hệ quy chiếu chính của thể thống nhất (ví dụ: bộ phận đối diện 180° so với mặt định danh chính, hoặc cổng đầu ra ngược chiều với cổng đầu vào).
     3. Thực hiện phép nghịch đảo quan hệ để suy ra hướng/thuộc tính của thể thống nhất trước khi áp dụng các quy tắc phân loại của thể thống nhất. TUYỆT ĐỐI KHÔNG đồng nhất thuộc tính của bộ phận với thuộc tính của thể thống nhất."""

new_ax3 = """   - NGHỊCH ĐẢO QUAN HỆ BỘ PHẬN - THỂ THỐNG NHẤT (PART-WHOLE INVERSE RELATIONAL REASONING):
     Khi một đặc tính hoặc hướng vector được gán cho một BỘ PHẬN CỤC BỘ của một hệ thống:
     1. Xác định hướng/thuộc tính của chính bộ phận đó trong hệ quy chiếu không gian.
     2. Xác định mối quan hệ chuyển đổi hình học giữa bộ phận và hệ quy chiếu chính của thể thống nhất (ví dụ: bộ phận đối diện 180° so với mặt định danh chính, hoặc cổng đầu ra ngược chiều với cổng đầu vào).
     3. Thực hiện phép nghịch đảo quan hệ để suy ra hướng/thuộc tính của thể thống nhất trước khi áp dụng các quy tắc phân loại của thể thống nhất. TUYỆT ĐỐI KHÔNG đồng nhất thuộc tính của bộ phận với thuộc tính của thể thống nhất.
   - ĐỒNG NHẤT TIÊU CHÍ ĐẶC THÙ & XÁC THỰC THÀNH VIÊN CHÍNH THỨC (STRICT CRITERION & MEMBERSHIP INVARIANCE):
     Khi bài toán yêu cầu một tiêu chuẩn phân loại xác định (ví dụ: điểm xếp loại chữ cái, mã chứng nhận đặc thù, thành viên chính thức của một liên minh/khối):
     TUYỆT ĐỐI KHÔNG nới lỏng sang tiêu chí khái quát (như có bài đánh giá chung, là quan sát viên/ứng viên). Phải kiểm tra đúng trường dữ liệu đặc thù được yêu cầu.
   - BẢO TỒN SIÊU LỚP DANH MỤC (TAXONOMIC SUPER-CLASS PRESERVATION):
     Khi truy vấn yêu cầu một danh mục tổng quát hoặc siêu lớp (chi/bộ sinh học, nhóm ngành kinh tế, phân loại chung):
     TUYỆT ĐỐI KHÔNG tự tiện giới hạn vào một cá thể đơn lẻ. Bắt buộc thu thập dữ liệu trên toàn bộ các thành viên thuộc siêu lớp đó rồi lấy tổng hợp."""

content_norm = content.replace('\r\n', '\n')
old_meta_norm = old_meta.replace('\r\n', '\n')
new_meta_norm = new_meta.replace('\r\n', '\n')
old_ax1_norm = old_ax1.replace('\r\n', '\n')
new_ax1_norm = new_ax1.replace('\r\n', '\n')
old_ax3_norm = old_ax3.replace('\r\n', '\n')
new_ax3_norm = new_ax3.replace('\r\n', '\n')

content_norm = content_norm.replace(old_meta_norm, new_meta_norm, 1)
content_norm = content_norm.replace(old_ax1_norm, new_ax1_norm, 1)
content_norm = content_norm.replace(old_ax3_norm, new_ax3_norm, 1)

if '\r\n' in content:
    content_norm = content_norm.replace('\n', '\r\n')

with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'w', encoding='utf-8') as f:
    f.write(content_norm)

print("SUCCESS: Patched AgentOrchestrator.js with Code-First and Strict Criteria!")
