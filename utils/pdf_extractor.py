import sys
import json
from pathlib import Path


def _format_markdown_table(table):
    """Format a pdfplumber extracted table (list of rows) into a clean pipe-delimited Markdown table."""
    clean_rows = []
    for row in (table or []):
        if not row:
            continue
        cells = [
            " ".join(str(c or "").replace("|", "/").split())
            for c in row
        ]
        if any(cells):
            clean_rows.append(cells)
    if not clean_rows:
        return ""
    col_count = max(len(r) for r in clean_rows)
    padded = [r + [""] * (col_count - len(r)) for r in clean_rows]
    lines = ["| " + " | ".join(padded[0]) + " |"]
    lines.append("| " + " | ".join(["---"] * col_count) + " |")
    for r in padded[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n".join(lines)


def extract_pdf_text(pdf_path):
    p = Path(pdf_path)
    if not p.exists():
        return json.dumps({"status": "error", "error": f"File not found: {pdf_path}"})

    pages_text = []
    tables_detected = 0

    # Check page count quickly via pypdf first (handles 150-500 page books in seconds).
    # Only run heavy pdfplumber table extraction on <= 25 page PDFs to prevent 30s-90s hangs on full books.
    num_pages = 0
    try:
        import pypdf
        num_pages = len(pypdf.PdfReader(str(p)).pages)
    except Exception:
        num_pages = 0

    used_plumber = False
    if num_pages == 0 or num_pages <= 25:
        try:
            import pdfplumber
            with pdfplumber.open(str(p)) as pdf:
                for i, page in enumerate(pdf.pages):
                    tables = page.extract_tables() or []
                    valid_tables = [t for t in tables if t and len(t) >= 2 and max(len(r or []) for r in t) >= 2]
                    plain_txt = (page.extract_text() or "").strip()
                    if valid_tables:
                        tables_detected += len(valid_tables)
                        md_tables = [_format_markdown_table(t) for t in valid_tables]
                        md_tables = [mt for mt in md_tables if mt]
                        table_flat = " ".join(md_tables).lower()
                        extra_lines = [
                            ln for ln in plain_txt.splitlines()
                            if ln.strip() and ln.strip().lower()[:40] not in table_flat
                        ]
                        page_body = ""
                        if extra_lines:
                            page_body += "\n".join(extra_lines[:15]) + "\n\n"
                        page_body += "\n\n".join(md_tables)
                        pages_text.append(f"--- [TRANG {i+1} | {len(md_tables)} BẢNG] ---\n{page_body}")
                    else:
                        pages_text.append(f"--- [TRANG {i+1}] ---\n{plain_txt}")
            used_plumber = True
        except Exception:
            used_plumber = False

    # Fast pypdf extraction for large multi-chapter books (>25 pages) or fallback
    if not used_plumber or not any(pt.strip() for pt in pages_text):
        pages_text = []
        try:
            import pypdf
            reader = pypdf.PdfReader(str(p))
            for i, page in enumerate(reader.pages):
                txt = page.extract_text() or ""
                pages_text.append(f"--- [TRANG {i+1}] ---\n{txt}")
        except Exception as e2:
            return json.dumps({"status": "error", "error": f"PDF extraction failed: {e2}"})

    full_text = "\n\n".join(pages_text)
    return json.dumps({
        "status": "ok",
        "num_pages": len(pages_text),
        "tables_detected": tables_detected,
        "total_chars": len(full_text),
        "text": full_text
    }, ensure_ascii=False)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"status": "error", "error": "Missing pdf file path"}))
        sys.exit(1)
    target = sys.argv[1]
    res = extract_pdf_text(target)
    print(res)
