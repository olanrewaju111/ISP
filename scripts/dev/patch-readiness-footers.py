#!/usr/bin/env python3
"""Patch Heedfx readiness docx footers: PAGE format switches per section + strip empty pgNumType."""
import re, sys, zipfile, shutil, os

path = "/home/z/my-project/download/Heedfx_ISP_Production_Readiness_GoLive_Plan.docx"
tmp = path + ".tmp"

with zipfile.ZipFile(path, "r") as zin:
    names = zin.namelist()
    data = {n: zin.read(n) for n in names}

doc = data["word/document.xml"].decode("utf-8")

# 1. remove empty pgNumType (docx-js emits it on sections without pageNumbers)
doc = doc.replace("<w:pgNumType/>", "")

# 2. map each sectPr's footerReference to its footer file, in section order
rels = data["word/_rels/document.xml.rels"].decode("utf-8")
rel_map = dict(re.findall(r'<Relationship[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"', rels))
sect_footer_targets = []
for sect in re.findall(r"<w:sectPr[^>]*>.*?</w:sectPr>", doc, flags=re.S):
    m = re.search(r'<w:footerReference[^>]*w:type="default"[^>]*r:id="([^"]+)"', sect)
    if not m:
        m = re.search(r'<w:footerReference[^>]*r:id="([^"]+)"', sect)
    sect_footer_targets.append(rel_map.get(m.group(1)) if m else None)
print("section footers (in order):", sect_footer_targets)

# sections with pageNumbers: fmt attribute tells us roman vs decimal
fmts = []
for sect in re.findall(r"<w:sectPr[^>]*>.*?</w:sectPr>", doc, flags=re.S):
    m = re.search(r'<w:pgNumType[^>]*w:fmt="([^"]+)"', sect)
    fmts.append(m.group(1) if m else None)
print("section pgNumType fmt:", fmts)

def patch_footer(fname, switch):
    key = "word/" + fname
    if key not in data:
        print("missing", key); return
    xml = data[key].decode("utf-8")
    new_xml, n = re.subn(
        r"(<w:instrText[^>]*>)\s*PAGE\s*(</w:instrText>)",
        r"\1 PAGE \\* " + switch + r" \\* MERGEFORMAT \2",
        xml,
    )
    if n:
        data[key] = new_xml.encode("utf-8")
        print(f"patched {fname}: {n} PAGE field(s) -> \\* {switch}")

for target, fmt in zip(sect_footer_targets, fmts):
    if not target:
        continue
    if fmt == "upperRoman":
        patch_footer(target, "ROMAN")
    elif fmt in ("decimal", None):
        patch_footer(target, "arabic")

data["word/document.xml"] = doc.encode("utf-8")

# 3. TOC entries: docx-js emits PAGEREF fields with EMPTY cached results, which
#    LibreOffice renders as nothing. Inject the real page numbers (measured from a
#    rendered PDF of this same docx: body page = pdf page - 2) as cached field
#    results. Word users can still right-click -> Update Field; the shipped PDF
#    simply shows correct numbers deterministically.
doc = data["word/document.xml"].decode("utf-8")
doc, n_dirty = re.subn(r' w:dirty="true"', "", doc)
print(f"removed {n_dirty} w:dirty attribute(s)")

def toc_page_map():
    """heading text -> body page number, measured from the rendered PDF."""
    import glob, subprocess, os
    pdf = "/home/z/my-project/download/Heedfx_ISP_Production_Readiness_GoLive_Plan.pdf"
    if not os.path.exists(pdf):
        return {}
    npages = 0
    for line in subprocess.run(["pdfinfo", pdf], capture_output=True, text=True).stdout.splitlines():
        if line.startswith("Pages:"):
            npages = int(line.split()[-1])
    mapping = {}
    for pg in range(3, npages + 1):  # skip cover + TOC page
        txt = subprocess.run(["pdftotext", "-f", str(pg), "-l", str(pg), pdf, "-"],
                             capture_output=True, text=True).stdout
        norm = " ".join(txt.split())
        mapping[pg] = norm
    return mapping

pages_text = toc_page_map()
HEADINGS = [
    "1. Executive Summary", "2. Verification Baseline & Current State",
    "3. P0 Go-Live Blockers", "3.1 Flutterwave live credentials (P0-1)",
    "3.2 RADIUS shared secrets and NAS addresses (P0-2)",
    "3.3 Signed mobile release build (P0-3)", "4. Pre-Go-Live Readiness Checklist (P1)",
    "4.1 Security and secrets", "4.2 Data layer, backups and retention",
    "4.3 AAA and network cutover", "4.4 Payments and finance", "4.5 Mobile release",
    "4.6 Monitoring and operations", "5. Load & Resilience Test Plan",
    "6. Go-Live Cutover Runbook", "7. Rollback & Incident Response",
    "8. Sign-off Matrix & Standing Decision Gates",
]
heading_page = {}
for h in HEADINGS:
    hn = " ".join(h.split())
    for pg in sorted(pages_text):
        if hn in pages_text[pg]:
            heading_page[h] = pg - 2  # body page number (Arabic, starts at pdf page 3)
            break
missing = [h for h in HEADINGS if h not in heading_page]
if missing:
    print("WARN: headings not located in PDF:", missing)

# map _TocN -> heading text by walking hyperlink blocks in order
toc_entries = re.findall(r'<w:hyperlink w:history="1" w:anchor="(_Toc\d+)">.*?<w:t xml:space="preserve">([^<]+)</w:t>', doc, flags=re.S)
injected = 0
for anchor, text in toc_entries:
    label = " ".join(text.replace("&amp;", "&").split())
    page = heading_page.get(label)
    if page is None:
        # H2 entries embed subsection text exactly; try suffix match
        for h, p in heading_page.items():
            if label.endswith(h) or h.endswith(label):
                page = p
                break
    if page is None:
        print(f"no page found for {anchor} '{label}'")
        continue
    field = re.compile(
        r'(<w:instrText xml:space="preserve">PAGEREF ' + anchor + r' \\h</w:instrText><w:fldChar w:fldCharType="separate"/>)(<w:fldChar w:fldCharType="end"/>)'
    )
    doc, n = field.subn(r'\1<w:t>' + str(page) + r'</w:t>\2', doc, count=1)
    injected += n
print(f"injected cached page numbers into {injected}/{len(toc_entries)} PAGEREF fields")
data["word/document.xml"] = doc.encode("utf-8")

with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
    for n in names:
        zout.writestr(n, data[n])
shutil.move(tmp, path)
print("post-processing done")
