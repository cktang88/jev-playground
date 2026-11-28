# /// script
# requires-python = ">=3.10"
# dependencies = ["bev-decisions==0.2.5"]
#
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
#
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# ///
"""Reference outputs of Beveridge's Python feature extraction (bev-decisions 0.2.5, bev/_core/features.py) for
test/bev-features.test.mjs, which checks the JavaScript port (public/js/local/bev-features.mjs) against them.

    uv run tools/reference/bev_features_reference.py      # rewrites test/fixtures/bev-features.json

The inputs cover money in every format, ISO/DMY/MDY dates (and invalid ones), clock times, numbers next to
units, IP-keyed log lines for time windows, numeric runs, quoted terms, JSON state, Unicode, and Python
float() edge cases in options ("1e3", " 12 ", "nan", "0x10", "").
"""
import json, sys, math, dataclasses
from bev._core.features import extract, facts, state_facts, option_feats, value_features

CASES = [
 {
  "state": "Subject: Charged twice for order 88412. I was billed $49.99 twice on 3 October 2026. Please refund one payment today.",
  "questions": [
   "Is the refund above $40?",
   "Was the customer billed more than 1 time?",
   "How many charges are listed?"
  ],
  "options": [
   "billing",
   "tech",
   "49.99",
   "2",
   "1e3",
   " 12 ",
   "nan",
   "0x10",
   ""
  ]
 },
 {
  "state": "2026-10-01 09:00:01 login failed user=alice ip=10.0.0.5\n2026-10-01 09:01:30 login failed user=alice ip=10.0.0.5\n2026-10-01 09:02:10 login failed user=alice ip=10.0.0.5\n2026-10-01 09:20:00 login ok user=bob ip=10.0.0.9\n2026-10-01 09:21:00 login failed user=bob ip=10.0.0.9\ncpu 12 40 3\ncpu 14 85 3\ncpu 13 90 4\ncpu 15 95 9",
  "questions": [
   "Were there more than 2 failed logins from 10.0.0.5 within a 5-minute window?",
   "How many lines mention 'login failed'?",
   "Did cpu usage stay above 50 for consecutive lines?"
  ],
  "options": [
   "cpu",
   "login failed",
   "3",
   "alice",
   "10.0.0.5"
  ]
 },
 {
  "state": "Invoice INV-2291 issued Sept 2, 2026, due 2 Oct 2026. Items: 4 pallets at USD 250.00 each, shipping 80 USD, discount $1.5k. Meeting at 14:30, call 9:05. Version 3.2.1 shipped. 99% uptime, 120ms latency, Feb 30 2026 is invalid, 31 June 2026 too.",
  "questions": [
   "Is the total over $1,000?",
   "Is the due date after 2026-10-01?",
   "Was latency below 200ms?"
  ],
  "options": [
   "over",
   "under",
   "1000",
   "250.00"
  ]
 },
 {
  "state": {
   "account": "acc_9f31",
   "mrr_usd": 1890,
   "notes": "renewal on 2026-11-02, champion left"
  },
  "questions": [
   "Is MRR above 1500?"
  ],
  "options": [
   "churn",
   "renew"
  ]
 },
 {
  "state": "Ünïcödé ½ price: €40 — naïve test 5x faster, v2.0 build_7 x9 3.5.6 abc123 12abc",
  "questions": [
   "Is it 5 times faster?"
  ],
  "options": [
   "faster",
   "slower"
  ]
 }
]
cases = CASES
def clean(x):
    if isinstance(x, float) and (math.isnan(x) or math.isinf(x)): return repr(x)
    if isinstance(x, (list, tuple)): return [clean(i) for i in x]
    if isinstance(x, dict): return {k: clean(v) for k, v in x.items()}
    return x
out = []
for c in cases:
    st = c["state"] if isinstance(c["state"], str) else json.dumps(c["state"])
    out.append(clean({
        "state": st,
        "extract": [dataclasses.asdict(v) for v in extract(st)],
        "state_facts": [dataclasses.asdict(f) for f in state_facts(st)],
        "facts": [[dataclasses.asdict(f) for f in facts(st, q)] for q in c["questions"]],
        "q_extract": [[dataclasses.asdict(v) for v in extract(q)] for q in c["questions"]],
        "option_feats": option_feats(st, c["options"]),
        "value_features": [value_features(v) for v in extract(st)],
        "questions": c["questions"], "options": c["options"],
    }))
json.dump(out, open(sys.argv[1] if len(sys.argv) > 1 else "test/fixtures/bev-features.json", "w"))
