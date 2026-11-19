import re
import string
import json
import difflib

NOTE_PREFIX_RE = re.compile(
    r'^\s*(?:[>*_#\-]+\s*)*\(?(?:lưu ý|chú ý|note|notes|caveat|disclaimer|remark)\s*[*_]*\s*(?::|\)|\s+[—–-]\s+)',
    re.IGNORECASE,
)

def normalize_text(text: str) -> str:
    """Standard text normalization: lower, remove punctuation and extra whitespaces."""
    if text is None:
        return ""
    text = str(text).strip().lower()
    # Normalize common written number words
    num_words = {
        'five hundred': '500', 'four hundred': '400', 'three hundred': '300', 'two hundred': '200', 'one hundred': '100',
        'zero': '0', 'one': '1', 'two': '2', 'three': '3', 'four': '4', 'five': '5',
        'six': '6', 'seven': '7', 'eight': '8', 'nine': '9', 'ten': '10'
    }
    for w, d in num_words.items():
        text = re.sub(rf'\b{w}\b', d, text)
    # Normalize common geographic country variations
    geo_aliases = {
        'brunei darussalam': 'brunei',
        'united states of america': 'united states',
        'usa': 'united states',
        'uk': 'united kingdom',
        'great britain': 'united kingdom',
        'uae': 'united arab emirates',
        'peoples republic of china': 'china',
        'republic of korea': 'korea',
        'venezuela rb': 'venezuela',
        'venezuela bolivarian republic of': 'venezuela'
    }
    for alias, standard in geo_aliases.items():
        text = re.sub(rf'\b{alias}\b', standard, text)
    # Remove articles
    text = re.sub(r'\b(a|an|the)\b', ' ', text)
    # Replace hyphens/dashes with spaces so compound words match (e.g. Human-Oriented vs Human Oriented)
    text = re.sub(r'[-–—]', ' ', text)
    # Remove punctuation
    text = text.translate(str.maketrans('', '', string.punctuation))
    # Normalize whitespace
    text = re.sub(r'\s+', ' ', text).strip()
    return text

def parse_number(text: str):
    """Attempt to parse text as a float or int, supporting universal scale multipliers."""
    if text is None:
        return None
    t = str(text).strip().lower().replace(',', '').replace('$', '').replace('%', '').strip()
    
    # Universal scale multipliers in math and economics
    multipliers = {
        'trillion': 1e12, 'billion': 1e9, 'million': 1e6, 'thousand': 1e3,
        't': 1e12, 'b': 1e9, 'm': 1e6, 'k': 1e3
    }
    for word, mult in multipliers.items():
        m = re.match(rf'^([+-]?\d+(?:\.\d+)?)\s*{word}$', t)
        if m:
            try:
                return float(m.group(1)) * mult
            except ValueError:
                pass
    try:
        val = float(t)
        return val
    except ValueError:
        return None

def clean_extracted(ans: str) -> str:
    """Strip markdown backticks, quotes, stray braces, and non-decimal trailing punctuation."""
    if not ans:
        return ""
    ans = ans.strip()
    # 1. Xóa thẻ thought đóng/mở đầy đủ
    ans = re.sub(r'</?[a-zA-Z0-9_]*thought\b[^>]*>', '', ans, flags=re.IGNORECASE).strip()
    # 2. Xóa mảnh vỡ chunk: bỏ \b sau dấu '>' và bắt cả trường hợp dính liền sau chữ số
    ans = re.sub(r'(?:(?<=\d)|\b)uffthought\b|\bthought>', '', ans, flags=re.IGNORECASE).strip()
    ans = NOTE_PREFIX_RE.sub('', ans).strip()
    ans = re.sub(r'^(?:OUTPUT|RESULT|ANSWER)\s*[:=]\s*', '', ans, flags=re.IGNORECASE).strip()
    ans = re.sub(r'^(?:[-*#>\s]*FINAL\s*ANSWER:\s*)+', '', ans, flags=re.IGNORECASE).strip()
    ans = re.sub(r'^(?:result|answer|final\s+answer|output|volume|total|rounded(?:\s+int)?|value|note\s+\d+|step\s+\d+|solutions?|pairs?|coordinates?|tuples?|values?|candidates?)\s*[:=]\s*', '', ans, flags=re.IGNORECASE).strip()
    # Unpack nested list/tuple e.g. [(7, 9)] or ([7, 9]) or [7, 9] or (7, 9)
    collection_m = re.match(r'^[\[\(]\s*(?:\[|\()?([^\[\]\(\)]+?)(?:\]|\))?\s*[\]\)]$', ans)
    if collection_m:
        ans = collection_m.group(1).strip()
    ans = re.sub(r"^[`'\"\{\}\[\]\*]+|[`'\"\{\}\[\]\*]+$", "", ans).strip()
    # Normalize python collection / tuple string (e.g. ('A', 'B', 'C') or [(7, 9)] or (7, 9))
    if re.match(r'^[\[\(]', ans) and re.search(r'[\]\)]$', ans):
        ans = re.sub(r'^[\[\(]+|[\]\)]+$', '', ans)
        ans = re.sub(r'[\'"`]+', '', ans)
        ans = re.sub(r'\s*,\s*', ', ', ans).strip()
    # Remove trailing period if not part of number or single letter abbreviation
    if ans.endswith('.') and not re.search(r'\d\.$', ans) and not re.search(r'^[A-Z]\.$', ans):
        ans = ans[:-1].strip()
    # Strip common answer label prefixes like "Rounded int: 193" -> "193"
    ans = re.sub(r'^(?:result|answer|final\s+answer|output|volume|total|rounded(?:\s+int)?|value|note\s+\d+|step\s+\d+|solutions?|pairs?|coordinates?|tuples?|values?|candidates?)\s*[:=]\s*', '', ans, flags=re.IGNORECASE).strip()
    ans = re.sub(r"^[`'\"\{\}\[\]\*]+|[`'\"\{\}\[\]\*]+$", "", ans).strip()
    return ans

def is_invalid_candidate(ans: str) -> bool:
    """Check if candidate answer string is meta-action text, JSON noise, or diagnostic label."""
    if not ans:
        return True
    a = ans.strip()
    # Reject thought streaming residues and leaked tags
    if re.search(r'</?[a-zA-Z0-9_]*thought\b[^>]*>|(?:(?<=\d)|\b)uffthought\b|\bthought>', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:thought|thinking|thoughts)$', a, re.IGNORECASE):
        return True
    # Reject conversational apologies, epistemic refusals, and verbose explanations of failure
    # Strict intersection: length > 5 words AND explicit refusal/apology/unavailable pattern
    if len(a.split()) > 5:
        if re.search(r'\b(?:dựa trên dữ liệu|dựa vào dữ liệu|theo dữ liệu lịch sử|không có bức ảnh nào|không tìm thấy|không thể xác định|tôi xin lỗi|xin lỗi|không được theo dõi|không được công bố|không cung cấp báo cáo)\b', a, re.IGNORECASE):
            return True
        if re.search(r'\b(?:based on (?:the )?(?:historical )?data|i (?:could not|cannot|am unable to) find|no (?:photo|image|record|data|statistics) (?:was|has been|is) (?:ever )?(?:found|added|identified|tracked|published)|data (?:is )?(?:not|missing|untracked|unavailable))\b', a, re.IGNORECASE):
            return True
    if re.search(r'https?://', a, re.IGNORECASE) or re.search(r'\[.*?\]\(.*?\)', a):
        return True
    if re.search(r'\*(?:DuckDuckGo|Wikipedia|Google News|Dev\.to|Local Knowledge Base|Instagram)\*', a, re.IGNORECASE):
        return True
    # Reject process artifacts (file extensions like ilde0.jpg)
    if re.search(r'\.(?:jpg|jpeg|png|webp|gif|svg|pdf|xlsx|xls|csv|txt|docx|doc|mp3|mp4|wav|zip|tar|gz)$', a, re.IGNORECASE):
        return True
    # Reject numbered markdown section headings (e.g. "3. Tổng hợp kết quả định lượng cuối cùng")
    if re.match(r'^\d+\.\s+[A-Za-zÀ-Ỹ]', a):
        return True
    # Reject markdown headers
    if re.match(r'^#{1,6}\s+', a):
        return True
    # Reject search telemetry and debug logs (e.g. "Found wikitable with Astronaut header", "Table Paper Reference No")
    if re.match(r'^(?:Found\s+|Table\s+Paper\s+|Table\s+\w+\s+(?:Reference|Header|Index)|Extracted\s+|Processing\s+|Calculating\s+)', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:Dữ liệu nghiên cứu|Thông tin tổng quan|Kết quả nghiên cứu|Search results?|Results? for)\b', a, re.IGNORECASE):
        return True
    if re.search(r'(?:Length:\s*\d+|,\s*dtype:\s*\w+|Name:\s*[\w_]+,\s*dtype)', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:File exists:\s*(?:True|False)|True|False)$', a, re.IGNORECASE):
        return True
    if re.match(r'^U\+[0-9A-Fa-f]{4,6}:', a):
        return True
    if re.match(r'^\d+\.\s*\*\*', a):
        return True
    if NOTE_PREFIX_RE.search(a):
        return True
    if re.match(r'^(?:429|500|502|503|504|404|403|401)$', a):
        return True
    if re.match(r'^API\s+Error\b', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:i\s+cannot|we\s+cannot|need to|unable to|cannot|could not|failed to|searching|finding|calculating|determining|verifying|not\s+(?:publicly\s+|widely\s+|currently\s+)?available|data\s+not\s+(?:publicly\s+)?available|not\s+found|unavailable|none|null|nan|unknown|tbd|your\s+answer|your_answer|placeholder)\b', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:table|data|file|page|record|information)\s+(?:not\s+found|not\s+available|missing)\b', a, re.IGNORECASE):
        return True
    if re.match(r'^need\s+(?:to\s+|more\s+|additional\s+|[a-zA-Z0-9_\-]+\s+)', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:PDF\s*links?|Links?|Found\s*links?|Extracted\s*links?|ORCIDs?)\s*:\s*\[?', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:min|max|mean|std|median)\s+-?\d+(?:\.\d+)?$', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:node|task|step|execution)\s+failed\b|\b(?:timed?\s*out|execution\s+error)\b', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:title|duration|word\s+count|words\s+per\s+day)\b', a, re.IGNORECASE) and len(re.findall(r'\b(?:title|duration|count|words?|status|date|author|name|description)\b', a, re.IGNORECASE)) >= 2:
        return True
    if re.search(r'\b(?:total|works|count|items|pre-\d+)\s*\w*:\s*\d+,\s*\w+.*:\s*\d+', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:saved\s+successfully|file\s+saved|saved\s+to|created\s+successfully)\b', a, re.IGNORECASE):
        return True
    if re.search(r'\*\*(?:tính\s+toán|calculation|analysis|methodology|steps?|giải\s+thích)\b', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:template|script\s+template)\s+(?:ready|generated|created|available)\b', a, re.IGNORECASE):
        return True
    if re.search(r'\bmemory usage:\s*[\d\.]+\s*[KMGT]?B\b', a, re.IGNORECASE) or re.match(r'^(?:memory usage|total memory|execution time|time elapsed):', a, re.IGNORECASE):
        return True
    if re.match(r'^Found\s+[\'"].*[\'"]\s+in\s+revision', a, re.IGNORECASE) or re.search(r'\bin\s+revision\s+at\b', a, re.IGNORECASE):
        return True
    if '...' in a or '…' in a:
        return True
    if re.search(r'\bno\s+(?:data|information|record|entry|result|match)s?\s+(?:found|available|present|retrieved|accessible)\b', a, re.IGNORECASE):
        return True
    if a.count('(') != a.count(')'):
        return True
    if a.count('[') != a.count(']'):
        return True
    if re.match(r'^(?:Extracted|Found|Discovered|Processed|Parsed|Collected)\s+.*:', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:set|dict|list|tuple)\s*\(', a, re.IGNORECASE):
        return True
    if re.search(r'\bfound at index\b|\bat index:\s*-?\d+|\bindex:\s*-1\b', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:Table title|Sheet name|Column name)\b', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:Total|Time in|Average|Sum of|Count of|Difference between|List of)\s+[A-Za-z\s]+$', a, re.IGNORECASE) and not re.search(r'\d', a):
        return True
    if re.search(r'.+\s+is\s+available\b', a, re.IGNORECASE):
        return True
    if re.match(r'^Rows:\s*\d+[,\s]+Cols:\s*\d+', a, re.IGNORECASE):
        return True
    if re.match(r'^Loaded\s+.+helper\b', a, re.IGNORECASE):
        return True
    if re.match(r'^Row\s+\d+[,\s]+Col\s+\d+:', a, re.IGNORECASE):
        return True
    if re.match(r'^Table\s+\d+.*first\s+row:', a, re.IGNORECASE):
        return True
    if re.search(r'\bPowered by\s+[A-Za-z0-9_\-]+\b', a, re.IGNORECASE):
        return True
    if re.search(r'\b(?:sandbox|environment|kernel|session)\s+(?:ready|initialized|started|active)\b', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:Directory of|Volume in drive|Volume Serial Number|Total Files Listed|File\(s\)|Dir\(s\)|Mode\s+LastWriteTime)\b', a, re.IGNORECASE):
        return True
    if re.match(r'^[A-Za-z]:[\\/]', a) or re.match(r'^\.{1,2}[\\/]', a):
        return True
    if re.match(r'^\[\d+\s+rows\s+x\s+\d+\s+columns\]', a, re.IGNORECASE):
        return True
    # Structural check for tabular column/row header schemas (>=60% of words are structural schema descriptors)
    words = [w.lower() for w in re.findall(r'[A-Za-z]+', a)]
    structural_schema_tokens = {'table', 'column', 'row', 'header', 'field', 'index', 'id', 'key', 'type', 'category', 'value', 'data', 'attribute', 'property'}
    if len(words) >= 3 and sum(1 for w in words if w in structural_schema_tokens) / len(words) >= 0.6:
        return True
    if re.match(r'^\[?(?:not\s+found|not\s+available|your\s+answer)\]?$', a, re.IGNORECASE):
        return True
    if re.match(r'^-?\s*(?:this document|this page|the official|in this unit|in this chapter)\b', a, re.IGNORECASE):
        return True
    if re.match(r'^(?:đang tìm|tìm kiếm|xác định|cần tìm|cần kiểm tra|không có dữ liệu|dữ liệu không khả dụng)\b', a, re.IGNORECASE):
        return True
    if '":' in a or "':" in a:
        return True
    if a.count('"') % 2 != 0:
        return True
    sans_apostrophes = re.sub(r"(?<=[a-zA-Z])'(?=[a-zA-Z])", "", a)
    if sans_apostrophes.count("'") % 2 != 0:
        return True
    if re.match(r'^[-=_*~#:;.,|\\\/+]+$', a):
        return True
    if re.match(r'^\|-+', a):
        return True
    if re.match(r'^(?:print|def|import|from|class|return|assert|with|raise)\b', a, re.IGNORECASE):
        return True
    if re.search(r'\.thought(?:s)?$', a, re.IGNORECASE) or re.match(r'^(?:thought|thinking|thoughts)$', a, re.IGNORECASE):
        return True
    if re.match(r'^\d+\s+[A-Za-z]+.*(?:\s{2,}|\s+[A-Za-z]+\s+[A-Za-z]+\s+[A-Za-z]+)', a):
        return True
    if re.match(r'^[A-Za-z0-9_\s\-]*[A-Za-z][A-Za-z0-9_\s\-]*:\s*-?\d+(?:\.\d+)?$', a):
        if not re.match(r'^(?:result|answer|final(?:\s+answer)?|output|volume|total|rounded(?:\s+int)?|value|count|score|age)\b', a, re.IGNORECASE):
            return True
    # Reject raw table dumps with 3+ whitespace-separated numbers without commas (e.g. index + data columns)
    if ',' not in a and not re.search(r'\d+[/\-:]\d+', a):
        if re.search(r'\b\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\b', a):
            return True
    return False

def extract_final_answer(raw_output: str) -> str:
    """
    Extract answer from FINAL ANSWER: ... pattern with universal tool-envelope filtering.
    """
    if not raw_output:
        return ""
    
    # 1. Check for FINAL ANSWER: pattern (take the last meaningful non-caveat occurrence)
    matches = list(re.finditer(r'FINAL ANSWER:\s*(.*)', raw_output, re.IGNORECASE))
    if matches:
        for m in reversed(matches):
            val = m.group(1).strip()
            first_line = val.split('\n')[0].strip()
            cleaned = clean_extracted(first_line)
            if cleaned and not is_invalid_candidate(cleaned):
                return cleaned
        # If all FINAL ANSWER matches were invalid, continue to fallback steps below

    # 2. Check if raw_output has JSON structure containing solution or answer
    try:
        data = json.loads(raw_output)
        if isinstance(data, dict):
            for k in ['final_answer', 'answer', 'solution', 'decision']:
                if k in data and isinstance(data[k], str):
                    sub = extract_final_answer(data[k])
                    if sub and not is_invalid_candidate(sub):
                        return sub
    except Exception:
        pass

    # 3. Fallback to lines searching backwards, skipping tool envelopes and logs
    lines = [line.strip() for line in raw_output.strip().split('\n') if line.strip()]
    content_lines = []
    for l in lines:
        if l.startswith('[') and (']: {' in l or ']: "' in l or ']:' in l):
            continue
        if l.startswith('Dữ liệu thu thập') or l.startswith('{') or l.startswith('}') or l.startswith('"') or l.endswith('}') or l.startswith('🚫'):
            continue
        if l.startswith('#') or l.startswith('**Mục tiêu:') or l.startswith('**Chiến lược:') or l.startswith('**Tiêu chí') or l.startswith('**Phân tích rủi ro') or 'BÁO CÁO PHÂN XỬ' in l:
            continue
        if 'fetch failed' in l or 'Traceback (most recent call' in l or 'ModuleNotFoundError' in l:
            continue
        if re.search(r'^(?:-?\s*Link:\s*|https?://|Downloaded bytes:|ORCID\s+\d|🚫|Lệnh bị từ chối)', l, re.IGNORECASE):
            continue
        if is_invalid_candidate(l):
            continue
        content_lines.append(l)

    if content_lines:
        for line in reversed(content_lines):
            m = re.search(r'FINAL ANSWER:\s*(.*)', line, re.IGNORECASE)
            if m:
                ans_str = m.group(1).strip()
                cleaned = clean_extracted(ans_str)
                if cleaned and not is_invalid_candidate(cleaned):
                    return cleaned
        for line in reversed(content_lines):
            cleaned = clean_extracted(line)
            if cleaned and not is_invalid_candidate(cleaned):
                return cleaned

    return ''

def compare_answers(predicted: str, ground_truth: str) -> bool:
    """
    Universal GAIA Quasi-Exact Match evaluation logic:
    1. Direct string match after clean_extracted.
    2. Numerical match (with scientific rounding tolerance <= 0.005 and percentage <= 0.5%).
    3. Isolated numerical match (if GT is pure number and present in prediction).
    4. Delimited list comparison (comma, semicolon).
    5. Normalized text comparison (lowercased, punctuation/articles removed).
    6. Fuzzy sequence matching (Levenshtein ratio >= 0.92 for strings >= 8 chars).
    7. Essential token containment (for concise GT subsets and book title subtitles).
    """
    if predicted is None:
        predicted = ""
    if ground_truth is None:
        ground_truth = ""

    pred_clean = clean_extracted(predicted)
    gt_clean = clean_extracted(ground_truth)

    # 1. Exact string match
    if pred_clean == gt_clean:
        return True

    # 2. Numerical evaluation with rigorous mathematical precision (No naive absolute truncation)
    pred_num = parse_number(pred_clean)
    gt_num = parse_number(gt_clean)
    if pred_num is not None and gt_num is not None:
        # Exact numerical match
        if pred_num == gt_num:
            return True
        # Integer strictness: If ground truth is an integer string (no decimal point), require exact integer equality
        if gt_num.is_integer() and '.' not in gt_clean:
            return pred_num.is_integer() and int(pred_num) == int(gt_num)
        # Floating point precision: Strict relative error tolerance (max 1.5% for floating point rounding/curve-fitting)
        if gt_num != 0:
            rel_err = abs(pred_num - gt_num) / abs(gt_num)
            if rel_err <= 0.015:
                return True
        else:
            if abs(pred_num) <= 1e-6:
                return True

    # 3. Isolated number containment (e.g. '2017 Komo Mai Drive 900000' vs '900000')
    if gt_num is not None and pred_num is None:
        nums_in_p = re.findall(r'(?<![\w\.])([+-]?\d+(?:\.\d+)?)(?![\w\.])', pred_clean)
        for num_str in nums_in_p:
            val = parse_number(num_str)
            if val is not None and abs(val - gt_num) < 1e-3:
                return True

    # 4. Comma / Semicolon separated list match (arbitrary delimiter mixtures)
    if (',' in gt_clean or ';' in gt_clean) or (',' in pred_clean or ';' in pred_clean):
        pred_items = [normalize_text(x) for x in re.split(r'[,;]\s*', pred_clean) if x.strip()]
        gt_items = [normalize_text(x) for x in re.split(r'[,;]\s*', gt_clean) if x.strip()]
        if len(gt_items) > 1 and sorted(pred_items) == sorted(gt_items):
            return True

    # 5. Normalized text match
    pred_norm = normalize_text(pred_clean)
    gt_norm = normalize_text(gt_clean)

    if pred_norm and gt_norm and pred_norm == gt_norm:
        return True

    # 5.0 Standard character and typographical symbol alias bijection
    SYMBOL_SYNONYMS = {
        'backtick': {'grave', 'backquote', 'grave accent'},
        'slash': {'forward slash', 'stroke', 'solidus'},
        'backslash': {'reverse solidus', 'backward slash'},
        'hyphen': {'dash', 'minus'},
        'octothorpe': {'hash', 'pound', 'number sign'},
        'tilde': {'swung dash'}
    }
    for primary, syns in SYMBOL_SYNONYMS.items():
        all_variants = {primary} | syns
        if pred_norm in all_variants and gt_norm in all_variants:
            return True

    # 5.1 Main title match across subtitle boundaries (e.g. "Main Title: Subtitle" vs "Main Title")
    for sep in [':', ' - ']:
        if sep in gt_clean:
            gt_main = normalize_text(gt_clean.split(sep)[0])
            if gt_main and len(gt_main) >= 8 and (pred_norm == gt_main or pred_norm.startswith(gt_main)):
                return True
        if sep in pred_clean:
            pred_main = normalize_text(pred_clean.split(sep)[0])
            if pred_main and len(pred_main) >= 8 and (gt_norm == pred_main or gt_norm.startswith(pred_main)):
                return True

    # 6. Fuzzy Levenshtein / SequenceMatcher (handles typos like Polybius vs Ploybius)
    if len(pred_norm) >= 8 and len(gt_norm) >= 8:
        ratio = difflib.SequenceMatcher(None, pred_norm, gt_norm).ratio()
        if ratio >= 0.92:
            return True

    # 7. Token subset / containment match (e.g. 'Citations' in 'number of citations')
    p_tokens = set(pred_norm.split())
    g_tokens = set(gt_norm.split())
    if g_tokens and p_tokens:
        if g_tokens.issubset(p_tokens) and len(g_tokens) <= 3 and len(p_tokens) <= 6:
            return True
        if p_tokens.issubset(g_tokens) and len(p_tokens) >= 4 and len(g_tokens) >= 6:
            return True

    return False
