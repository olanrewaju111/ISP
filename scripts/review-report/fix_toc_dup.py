#!/usr/bin/env python3
# fix_toc_dup.py — remove the duplicated first TOC entry (hyperlink form with empty PAGEREF cache)
import re, shutil, zipfile, os

DOCX = "/home/z/my-project/download/Heedfx_ISP_Requirements_Review_Report.docx"
TMP = "/tmp/tocfix"

def main():
    if os.path.exists(TMP):
        shutil.rmtree(TMP)
    os.makedirs(TMP)
    with zipfile.ZipFile(DOCX) as z:
        z.extractall(TMP)

    doc_path = os.path.join(TMP, "word", "document.xml")
    with open(doc_path, encoding="utf-8") as f:
        doc = f.read()

    i = doc.find("TOC \\h")
    sep = doc.find('fldCharType="separate"', i)

    # the duplicated entry is a hyperlink element right after the TOC separate,
    # inside the same paragraph as the field begin/instr/separate runs
    hl_start = doc.find("<w:hyperlink", sep)
    hl_end = doc.find("</w:hyperlink>", hl_start) + len("</w:hyperlink>")
    para = doc[hl_start:hl_end]

    assert 'w:anchor="_Toc1"' in para and "PAGEREF _Toc1" in para, "unexpected hyperlink element"
    cached = re.findall(r"<w:t[^>]*>([^<]*)</w:t>", para)
    assert cached == ["1. Executive Summary"], f"unexpected text content: {cached}"

    doc = doc[:hl_start] + doc[hl_end:]
    print("removed duplicated hyperlink-form TOC entry (len", len(para), ")")

    # verify no other hyperlink+PAGEREF entries remain in the TOC region
    field_end = doc.find('fldCharType="end"', sep - 100)
    region = doc[sep:field_end]
    extra = re.findall(r'w:anchor="_Toc\d+"', region)
    print("remaining hyperlink anchors inside TOC field:", len(extra))

    with open(doc_path, "w", encoding="utf-8") as f:
        f.write(doc)

    os.remove(DOCX)
    with zipfile.ZipFile(DOCX, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _, files in os.walk(TMP):
            for name in files:
                full = os.path.join(root, name)
                z.write(full, os.path.relpath(full, TMP))
    print("rezipped ->", DOCX)

if __name__ == "__main__":
    main()
