import openpyxl
from xml.etree import ElementTree

# Standard Office 2007-2016 theme color defaults:
# 0: lt1 (white), 1: dk1 (black), 2: lt2, 3: dk2, 4: accent1, 5: accent2, 6: accent3, 7: accent4, 8: accent5, 9: accent6
DEFAULT_THEME_COLORS = [
    'FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646', '0563C1', '954F72'
]

# Standard Excel indexed colors (0 to 63)
INDEXED_COLORS = {
    0: '000000', 1: 'FFFFFF', 2: 'FF0000', 3: '00FF00', 4: '0000FF', 5: 'FFFF00', 6: 'FF00FF', 7: '00FFFF',
    8: '000000', 9: 'FFFFFF', 10: 'FF0000', 11: '00FF00', 12: '0000FF', 13: 'FFFF00', 14: 'FF00FF', 15: '00FFFF',
    16: '800000', 17: '008000', 18: '000080', 19: '808000', 20: '800080', 21: '008080', 22: 'C0C0C0', 23: '808080',
    24: '9999FF', 25: '993366', 26: 'FFFFCC', 27: 'CCFFFF', 28: '660066', 29: 'FF8080', 30: '0066CC', 31: 'CCCCFF',
    32: '000080', 33: 'FF00FF', 34: 'FFFF00', 35: '00FFFF', 36: '800080', 37: '800000', 38: '008080', 39: '0000FF',
    40: '00CCFF', 41: 'CCFFFF', 42: 'CCFFCC', 43: 'FFFF99', 44: '99CCFF', 45: 'FF99CC', 46: 'CC99FF', 47: 'FFCC99',
    48: '3366FF', 49: '33CCCC', 50: '99CC00', 51: 'FFCC00', 52: 'FF9900', 53: 'FF6600', 54: '666699', 55: '969696',
    56: '003366', 57: '339966', 58: '003300', 59: '333300', 60: '993300', 61: '993366', 62: '333399', 63: '333333'
}

def extract_workbook_theme_colors(wb):
    """Trích xuất bảng mã màu Theme chuẩn xác từ cấu trúc XML loaded_theme của file Excel."""
    if not hasattr(wb, 'loaded_theme') or not wb.loaded_theme:
        return list(DEFAULT_THEME_COLORS)
    try:
        root = ElementTree.fromstring(wb.loaded_theme)
        theme_colors = []
        for clrScheme in root.iter('{http://schemas.openxmlformats.org/drawingml/2006/main}clrScheme'):
            for child in clrScheme:
                val = None
                for srgbClr in child.iter('{http://schemas.openxmlformats.org/drawingml/2006/main}srgbClr'):
                    val = srgbClr.attrib.get('val')
                for sysClr in child.iter('{http://schemas.openxmlformats.org/drawingml/2006/main}sysClr'):
                    val = sysClr.attrib.get('lastClr', '000000')
                if val:
                    theme_colors.append(val.upper())
        if len(theme_colors) >= 10:
            # Map drawingML XML order [dk1, lt1, dk2, lt2, ...] to standard Excel Theme indices:
            # 0: lt1, 1: dk1, 2: lt2, 3: dk2, 4: accent1, 5: accent2, 6: accent3, 7: accent4, 8: accent5, 9: accent6
            mapped = [
                theme_colors[1] if len(theme_colors) > 1 else 'FFFFFF', # 0: lt1
                theme_colors[0] if len(theme_colors) > 0 else '000000', # 1: dk1
                theme_colors[3] if len(theme_colors) > 3 else 'EEECE1', # 2: lt2
                theme_colors[2] if len(theme_colors) > 2 else '1F497D', # 3: dk2
            ] + theme_colors[4:]
            return mapped
        return theme_colors if theme_colors else list(DEFAULT_THEME_COLORS)
    except Exception:
        return list(DEFAULT_THEME_COLORS)

def apply_tint(hex_rgb, tint):
    """Áp dụng hệ số tint (-1.0 đến +1.0) theo chuẩn Office OpenXML."""
    if not tint or abs(tint) < 1e-5:
        return hex_rgb.upper()
    try:
        clean_hex = hex_rgb.replace('#', '').strip()[-6:]
        r = int(clean_hex[0:2], 16)
        g = int(clean_hex[2:4], 16)
        b = int(clean_hex[4:6], 16)

        if tint > 0:
            # Shift towards white
            r = int(r * (1.0 - tint) + 255 * tint)
            g = int(g * (1.0 - tint) + 255 * tint)
            b = int(b * (1.0 - tint) + 255 * tint)
        else:
            # Shift towards black
            r = int(r * (1.0 + tint))
            g = int(g * (1.0 + tint))
            b = int(b * (1.0 + tint))

        r = max(0, min(255, r))
        g = max(0, min(255, g))
        b = max(0, min(255, b))
        return f"{r:02X}{g:02X}{b:02X}"
    except Exception:
        return hex_rgb.upper()

def get_cell_color_hex(cell, wb=None):
    """
    Giải mã màu sắc ô Excel (background/fill) toàn diện:
    - Trực tiếp qua RGB (cả 'FFxxxxxx' và 'xxxxxx')
    - Theme Color kèm hệ số Tint (giải mã palette XML)
    - Indexed Color chuẩn Excel
    Trả về chuỗi Hex 6 ký tự viết hoa (ví dụ: 'F478A7', 'FFFFFF', '92D050').
    """
    if not cell or not hasattr(cell, 'fill') or not cell.fill or not cell.fill.fill_type:
        return None
    
    start_color = cell.fill.start_color
    if not start_color:
        return None

    # Trường hợp 1: RGB trực tiếp
    if hasattr(start_color, 'type') and start_color.type == 'rgb':
        rgb_val = getattr(start_color, 'rgb', None)
        if isinstance(rgb_val, str) and len(rgb_val) >= 6:
            tint = getattr(start_color, 'tint', 0.0) or 0.0
            return apply_tint(rgb_val[-6:], tint)

    # Trường hợp 2: Theme Color
    if hasattr(start_color, 'type') and start_color.type == 'theme':
        theme_idx = getattr(start_color, 'theme', None)
        if isinstance(theme_idx, int):
            palette = extract_workbook_theme_colors(wb) if wb else DEFAULT_THEME_COLORS
            if 0 <= theme_idx < len(palette):
                base_color = palette[theme_idx]
            else:
                base_color = 'FFFFFF'
            tint = getattr(start_color, 'tint', 0.0) or 0.0
            return apply_tint(base_color, tint)

    # Trường hợp 3: Indexed Color
    if hasattr(start_color, 'type') and start_color.type == 'indexed':
        idx_val = getattr(start_color, 'indexed', None)
        if isinstance(idx_val, int) and idx_val in INDEXED_COLORS:
            tint = getattr(start_color, 'tint', 0.0) or 0.0
            return apply_tint(INDEXED_COLORS[idx_val], tint)

    # Fallback kiểm tra trực tiếp thuộc tính rgb
    try:
        raw_rgb = str(getattr(start_color, 'rgb', '') or '')
        if len(raw_rgb) >= 6 and not 'Values must be' in raw_rgb:
            return raw_rgb[-6:].upper()
    except Exception:
        pass

    return None
