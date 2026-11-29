# fr_chart.py — Figure 1: functional requirements per SRS module
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.font_manager as fm

# Verified counts (regex-extracted from SRS text)
modules = [
    ("FUP \u2014 Fair Usage Policy", 20),
    ("SUB \u2014 Subscription Mgmt", 18),
    ("WAL \u2014 Wallet Mgmt", 15),
    ("VCH \u2014 Voucher Inventory", 14),
    ("RAD \u2014 FreeRADIUS/Accounting", 14),
    ("REN \u2014 Auto Renewal", 13),
    ("PRO \u2014 Promotions", 13),
    ("PRD \u2014 Product Catalogue", 10),
    ("IAM \u2014 Identity & Access", 10),
    ("CUS \u2014 Customer Mgmt", 10),
    ("USG \u2014 Usage & Reporting", 8),
    ("SVC \u2014 Service Mgmt", 8),
    ("PAY \u2014 Payment Integration", 8),
    ("AGT \u2014 Agent Mgmt", 8),
    ("GW \u2014 Gateway Integration", 8),
    ("SUP \u2014 Customer Support", 7),
    ("NTF \u2014 Notifications", 7),
    ("ADV \u2014 Advertising", 5),
]
modules.reverse()  # horizontal bars read top-down
labels = [m[0] for m in modules]
values = [m[1] for m in modules]

ACCENT = "#529286"
NAVY = "#0B1C2C"
GREY = "#8A97A0"

fig, ax = plt.subplots(figsize=(8.6, 6.8), dpi=150, constrained_layout=True)
bars = ax.barh(labels, values, color=ACCENT, height=0.62, zorder=3)
ax.set_xlim(0, 22)
ax.xaxis.set_ticks(range(0, 22, 2))
ax.grid(axis="x", color="#DDE5E3", linewidth=0.8, zorder=0)
ax.set_axisbelow(True)
for spine in ["top", "right", "bottom"]:
    ax.spines[spine].set_visible(False)
ax.spines["left"].set_color("#C5CFCC")
ax.tick_params(axis="y", labelsize=9.5, colors=NAVY, length=0)
ax.tick_params(axis="x", labelsize=9, colors=GREY)
ax.set_xlabel("Number of functional requirements", fontsize=10, color=NAVY)

for bar, v in zip(bars, values):
    ax.text(v + 0.25, bar.get_y() + bar.get_height() / 2, str(v),
            va="center", ha="left", fontsize=9.5, color=NAVY, fontweight="bold")

ax.set_title("SRS functional requirements by module (196 total)",
             fontsize=12, color=NAVY, fontweight="bold", pad=10)

fig.savefig("/home/z/my-project/scripts/review-report/fr_distribution.png", dpi=150)
print("chart saved")
