with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'r', encoding='utf-8') as f:
    lines = f.readlines()

new_recurrence = [
    '   - CHỈ SỐ ĐỆ QUY & NGƯỠNG PHƯƠNG TRÌNH (RECURRENCE & THRESHOLD INDEX INVARIANCE):\n',
    '     Khi bài toán yêu cầu xác định chỉ số n nhỏ nhất để thỏa mãn phương trình đệ quy hoặc điều kiện so sánh hai trạng thái liên tiếp E(n) = E(n+1):\n',
    '     Chỉ số cần báo cáo là chỉ số cơ sở n của vế trái biểu thức, TUYỆT ĐỐI KHÔNG lấy chỉ số bước kế tiếp n+1.\n'
]

new_part_whole = [
    '   - NGHỊCH ĐẢO QUAN HỆ BỘ PHẬN - THỂ THỐNG NHẤT (PART-WHOLE INVERSE RELATIONAL REASONING):\n',
    '     Khi một đặc tính hoặc hướng vector được gán cho một BỘ PHẬN CỤC BỘ của một hệ thống:\n',
    '     1. Xác định hướng/thuộc tính của chính bộ phận đó trong hệ quy chiếu không gian.\n',
    '     2. Xác định mối quan hệ chuyển đổi hình học giữa bộ phận và hệ quy chiếu chính của thể thống nhất (ví dụ: bộ phận đối diện 180° so với mặt định danh chính, hoặc cổng đầu ra ngược chiều với cổng đầu vào).\n',
    '     3. Thực hiện phép nghịch đảo quan hệ để suy ra hướng/thuộc tính của thể thống nhất trước khi áp dụng các quy tắc phân loại của thể thống nhất. TUYỆT ĐỐI KHÔNG đồng nhất thuộc tính của bộ phận với thuộc tính của thể thống nhất.\n'
]

# lines[237:240] is lines 238, 239, 240
# lines[249:254] is lines 250, 251, 252, 253, 254
lines[249:254] = new_part_whole
lines[237:240] = new_recurrence

with open(r'C:\Users\Nam\Desktop\AI agent\agents\AgentOrchestrator.js', 'w', encoding='utf-8') as f:
    f.writelines(lines)

print('SUCCESS: Replaced cleanly by slice!')
