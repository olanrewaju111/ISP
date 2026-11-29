#!/usr/bin/env python3
"""Patch Heedfx sales-report docx footers: PAGE format switches per section,
strip empty pgNumType, and inject cached TOC page numbers measured from the
rendered PDF (body start detected dynamically so multi-page TOCs work)."""
import re, zipfile, shutil, subprocess, os

path = "/home/z/my-project/download/Heedfx_ISP_Sales_Reporting_Specification.docx"
pdf = "/home/z/my-project/download/Heedfx_ISP_Sales_Reporting_Specification.pdf"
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
fmts = []
for sect in re.findall(r"<w:sectPr[^>]*>.*?</w:sectPr>", doc, flags=re.S):
    m = re.search(r'<w:footerReference[^>]*w:type="default"[^>]*r:id="([^"]+)"', sect)
    if not m:
        m = re.search(r'<w:footerReference[^>]*r:id="([^"]+)"', sect)
    sect_footer_targets.append(rel_map.get(m.group(1)) if m else None)
    fm = re.search(r'<w:pgNumType[^>]*w:fmt="([^"]+)"', sect)
    fmts.append(fm.group(1) if fm else None)
print("section footers (in order):", sect_footer_targets)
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

# 3. TOC cached page numbers measured from the rendered PDF
doc = data["word/document.xml"].decode("utf-8")
doc, n_dirty = re.subn(r' w:dirty="true"', "", doc)
print(f"removed {n_dirty} w:dirty attribute(s)")

def page_text_map():
    npages = 0
    for line in subprocess.run(["pdfinfo", pdf], capture_output=True, text=True).stdout.splitlines():
        if line.startswith("Pages:"):
            npages = int(line.split()[-1])
    pages = {}
    for pg in range(1, npages + 1):
        txt = subprocess.run(["pdftotext", "-f", str(pg), "-l", str(pg), pdf, "-"],
                             capture_output=True, text=True).stdout
        pages[pg] = " ".join(txt.split())
    return pages

pages_text = page_text_map()
# body start = last page containing the first body heading (first occurrence is the TOC)
anchor = "1. Executive Summary"
occ = [pg for pg, t in sorted(pages_text.items()) if anchor in t]
assert occ, "body anchor heading not found in PDF"
body_start = occ[-1]
print(f"body starts at pdf page {body_start} (TOC occupies pages 2..{body_start-1})")

HEADINGS = [
    "1. Executive Summary",
    "2. Sales Data Model and Reporting Foundations",
    "2.1 What Counts as a Sale", "2.2 Money, Identity and Recognition Rules",
    "2.3 Reporting Periods and Time Zones", "2.4 Shared Report Infrastructure",
    "3. Role View 1 - Agent Sales Report",
    "3.1 Audience, Scope and Gate Status", "3.2 KPI Header",
    "3.3 Report Sections and Columns", "3.4 Calculations and Edge Cases", "3.5 API Contract",
    "4. Role View 2 - Agent Manager Sales Report",
    "4.1 Audience and Scope", "4.2 KPI Header and Agent League Table",
    "4.3 Stock Health and Exception Views", "4.4 Commission Accrual and Targets", "4.5 API Contract",
    "5. Role View 3 - Marketing Manager Sales Report",
    "5.1 Audience and Scope", "5.2 KPI Header", "5.3 Revenue Mix and Channel Attribution",
    "5.4 Promotion Performance", "5.5 Acquisition, Retention and Trends", "5.6 API Contract",
    "6. Role View 4 - Finance Manager Sales Report",
    "6.1 Audience and Scope", "6.2 KPI Header", "6.3 Revenue Recognition and Funding",
    "6.4 Payment Funnel and Provider Mix", "6.5 Wallet Liabilities and the Zero-Drift Proof",
    "6.6 Agent Wholesale Reconciliation", "6.7 Refunds, Reversals and Reconciliation Exceptions",
    "6.8 API Contract",
    "7. Cross-Cutting Design",
    "7.1 Permission and Scope Matrix", "7.2 Drill-Down and Export Patterns",
    "7.3 Performance and Materialisation", "7.4 Audit, Privacy and Formatting", "7.5 Verification Hooks",
    "8. Implementation Status and Delivery Roadmap",
    "8.1 Current State", "8.2 Delivery Phases", "8.3 Dependencies on Standing Gates",
    "9. Requirement Mapping and Assumptions",
]

heading_page = {}
for h in HEADINGS:
    hn = " ".join(h.split())
    found = None
    for pg in sorted(pages_text):
        if pg < body_start:
            continue
        if hn in pages_text[pg]:
            found = pg - (body_start - 1)  # body page number, Arabic from 1
            break
    if found is None:
        print(f"WARN: heading not located in PDF: {h}")
    else:
        heading_page[h] = found

# 3a. remove the docx-js original TOC hyperlink entry (duplicates the first
#     placeholder entry; add_toc_placeholders inserts plain-text entries after it)
main_field = re.search(r'<w:p>(?:(?!</w:p>).)*?TOC \\h(?:(?!</w:p>).)*?</w:p>', doc, flags=re.S)
if main_field:
    para = main_field.group(0)
    para2, n_hl = re.subn(r'<w:hyperlink[^>]*>.*?</w:hyperlink>', "", para, count=1, flags=re.S)
    if n_hl:
        begins = para2.count('w:fldCharType="begin"')
        ends = para2.count('w:fldCharType="end"')
        if ends < begins:
            para2 = para2.replace("</w:p>", '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>', 1)
        doc = doc.replace(para, para2, 1)
        print("removed original docx-js TOC entry; field end balanced:", ends < begins, "->", para2.count('w:fldCharType="end"'), "/", para2.count('w:fldCharType="begin"'))

# 3b. inject measured page numbers into the plain-text TOC placeholder paragraphs
injected = 0
def fix_toc_para(m):
    global injected
    para = m.group(0)
    tm = re.search(r'<w:t[^>]*>([^<]+)</w:t>', para)
    if not tm:
        return para
    label = " ".join(tm.group(1).replace("&amp;", "&").split())
    page = heading_page.get(label)
    if page is None:
        for h, p in heading_page.items():
            if label.endswith(h) or h.endswith(label):
                page = p
                break
    if page is None:
        print(f"no page found for '{label}'")
        return para
    parts = list(re.finditer(r'<w:t[^>]*>[^<]*</w:t>', para))
    last = parts[-1]
    para = para[:last.start()] + f'<w:t>{page}</w:t>' + para[last.end():]
    injected += 1
    return para

doc = re.sub(r'<w:p>(?:(?!</w:p>).)*?<w:pStyle w:val="TOC[123]"/>(?:(?!</w:p>).)*?</w:p>', fix_toc_para, doc, flags=re.S)
print(f"injected measured page numbers into {injected} TOC placeholder paragraphs")
data["word/document.xml"] = doc.encode("utf-8")

with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
    for n in names:
        zout.writestr(n, data[n])
shutil.move(tmp, path)
print("post-processing done")
