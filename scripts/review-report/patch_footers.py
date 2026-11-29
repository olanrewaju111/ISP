#!/usr/bin/env python3
# patch_footers.py — WPS compatibility post-processing for the review report
# 1) Map each section's footer via rels; patch instrText PAGE with explicit format switch
#    (front matter -> \* ROMAN, body -> \* arabic)
# 2) Remove empty <w:pgNumType/> elements (cover section artifact)
import re, shutil, sys, zipfile, os

DOCX = "/home/z/my-project/download/Heedfx_ISP_Requirements_Review_Report.docx"
TMP = "/tmp/review_patch"

def main():
    if os.path.exists(TMP):
        shutil.rmtree(TMP)
    os.makedirs(TMP)
    with zipfile.ZipFile(DOCX) as z:
        z.extractall(TMP)

    doc_path = os.path.join(TMP, "word", "document.xml")
    with open(doc_path, encoding="utf-8") as f:
        doc = f.read()

    # 2) remove empty pgNumType artifacts
    doc, n_empty = re.subn(r"<w:pgNumType/>", "", doc)
    with open(doc_path, "w", encoding="utf-8") as f:
        f.write(doc)
    print(f"removed {n_empty} empty <w:pgNumType/>")

    # 1) footerReference ids in sectPr order of appearance
    refs = re.findall(r'<w:footerReference w:type="default" r:id="(rId\d+)"/>', doc)
    print("default footerReference order:", refs)

    rels_path = os.path.join(TMP, "word", "_rels", "document.xml.rels")
    with open(rels_path, encoding="utf-8") as f:
        rels = f.read()
    id2target = dict(re.findall(r'<Relationship Id="(rId\d+)"[^>]*Target="(footer\d+\.xml)"', rels))
    print("rels footer map:", id2target)

    # de-duplicate consecutive identical targets while preserving order
    targets = [id2target[r] for r in refs if r in id2target]
    ordered = []
    for t in targets:
        if t not in ordered:
            ordered.append(t)

    if len(ordered) < 2:
        print("WARNING: expected 2 distinct footers (front matter + body); got", ordered)

    fmt_for = {}
    if ordered:
        fmt_for[ordered[0]] = "ROMAN"    # front matter section footer
    if len(ordered) > 1:
        for t in ordered[1:]:
            fmt_for[t] = "arabic"        # body section footer(s)

    for target, fmt in fmt_for.items():
        fpath = os.path.join(TMP, "word", target)
        with open(fpath, encoding="utf-8") as f:
            xml = f.read()
        new_xml, n = re.subn(
            r"(<w:instrText[^>]*>)\s*PAGE\s*(</w:instrText>)",
            rf"\1 PAGE \\* {fmt} \\* MERGEFORMAT \2",
            xml,
        )
        with open(fpath, "w", encoding="utf-8") as f:
            f.write(new_xml)
        print(f"patched {target}: {n} PAGE field(s) -> \\* {fmt}")

    # rezip
    out = DOCX
    if os.path.exists(out):
        os.remove(out)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _, files in os.walk(TMP):
            for name in files:
                full = os.path.join(root, name)
                rel = os.path.relpath(full, TMP)
                z.write(full, rel)
    print("rezipped ->", out)

if __name__ == "__main__":
    main()
