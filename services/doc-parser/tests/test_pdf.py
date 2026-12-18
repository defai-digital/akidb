"""Tests for the PDF parser."""

import sys
from types import SimpleNamespace

from parser.parsers.pdf import PdfParser


class FakePage:
    images = []

    def extract_text(self):
        return None

    def extract_tables(self):
        return [[["customer", "year", "contract_amount"], ["HGC", "2025", "1200"]]]


class FakePdf:
    pages = [FakePage()]

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False


class FakePdfReader:
    metadata = {}
    pages = [object()]

    def __init__(self, _stream):
        pass


def test_pdf_table_content_is_included_in_retrieval_text(monkeypatch):
    monkeypatch.setitem(
        sys.modules,
        "pdfplumber",
        SimpleNamespace(open=lambda _stream: FakePdf()),
    )
    monkeypatch.setitem(sys.modules, "pypdf", SimpleNamespace(PdfReader=FakePdfReader))

    result = PdfParser().parse(b"fake pdf bytes", "contract.pdf")

    assert "customer HGC" in result.text
    assert "year 2025" in result.text
    assert "contract_amount 1200" in result.text
    assert result.tables[0].headers == ["customer", "year", "contract_amount"]


def test_pdf_is_available_accepts_loaded_modules(monkeypatch):
    monkeypatch.setitem(sys.modules, "pdfplumber", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "pypdf", SimpleNamespace())

    assert PdfParser().is_available()


def test_real_pdf_dependencies_preserve_text_page_count_and_metadata():
    """Exercise the installed PDF libraries without mocked readers or writers."""
    stream = b"BT /F1 12 Tf 40 100 Td (Cedar service port 7410) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream
        + b"\nendstream",
        b"<< /Title (Synthetic deployment guide) /Author (AkiDB tests) >>",
    ]
    content = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for number, body in enumerate(objects, start=1):
        offsets.append(len(content))
        content.extend(f"{number} 0 obj\n".encode() + body + b"\nendobj\n")
    xref_offset = len(content)
    content.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for offset in offsets[1:]:
        content.extend(f"{offset:010d} 00000 n \n".encode())
    content.extend(
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R /Info 6 0 R >>\n"
        f"startxref\n{xref_offset}\n%%EOF\n".encode()
    )

    result = PdfParser().parse(bytes(content), "synthetic-guide.pdf")

    assert result.page_count == 1
    assert result.text == "Cedar service port 7410"
    assert result.metadata["title"] == "Synthetic deployment guide"
    assert result.metadata["author"] == "AkiDB tests"
