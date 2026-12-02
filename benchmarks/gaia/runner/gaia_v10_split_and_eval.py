#!/usr/bin/env python3
"""
benchmarks/gaia/runner/gaia_v10_split_and_eval.py
Phase 6.3 Clean Dev/Val/Holdout Split, Answer-Free Optimization Partitioning,
Failure Taxonomy Analyzer & First-Attempt vs Final-Verified Official GAIA Reporter.
- NEVER modifies benchmarks/gaia/runner/scoring.py
- NEVER exposes ground truth answers into Training/Optimization manifests
"""

import json
import hashlib
import argparse
from pathlib import Path
from collections import Counter

import sys
CURRENT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CURRENT_DIR))
from scoring import extract_final_answer, compare_answers

BASE_DIR = CURRENT_DIR.parent
DATA_DIR = BASE_DIR / "data"
RESULTS_DIR = BASE_DIR / "results"


def deterministic_split_bucket(task_id: str) -> str:
    h = int(hashlib.sha256(f"v10_split::{task_id}".encode("utf-8")).hexdigest()[:8], 16) % 100
    if h < 40:
        return "train_optimization"
    if h < 70:
        return "validation"
    return "holdout"


def build_answer_free_splits(output_path: Path = None):
    tasks = json.loads((DATA_DIR / "tasks_for_agent.json").read_text(encoding="utf-8"))
    splits = {
        "level2": {"train_optimization": [], "validation": [], "holdout": []},
        "level3": {"train_optimization": [], "validation": [], "holdout": []},
    }
    for t in tasks:
        lvl = t.get("level")
        key = f"level{lvl}"
        if key not in splits:
            continue
        bucket = deterministic_split_bucket(t["task_id"])
        # Strict answer-free projection: NEVER include ground_truth or expected answers!
        sanitized_task = {
            "task_id": t["task_id"],
            "level": lvl,
            "question": t.get("question", ""),
            "file_name": t.get("file_name") or "",
            "has_attachment": bool(t.get("attachment_path")),
            "attachment_path": t.get("attachment_path") or None,
            "split": bucket,
        }
        splits[key][bucket].append(sanitized_task)

    summary = {
        lvl: {b: len(arr) for b, arr in buckets.items()}
        for lvl, buckets in splits.items()
    }
    out = {"summary": summary, "splits": splits}
    if output_path:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    return out


def classify_gaia_failure(row: dict) -> str:
    q = str(row.get("question") or "").lower()
    err = str(row.get("error") or "").lower()
    pred = str(row.get("extracted") or "")
    exp = str(row.get("expected") or "")
    mode = str(row.get("mode") or "")
    fn = str(row.get("file_name") or "").lower()

    if any(k in err for k in ("429", "503", "timeout", "quota", "http error")):
        return "Tool Execution Failure"
    if pred and exp and pred.lower().replace(",", "").replace(" ", "") == exp.lower().replace(",", "").replace(" ", ""):
        return "Answer Formatting Failure"
    if pred and any(w in pred.lower() for w in ("the provided", "insufficient", "cannot determine", "unable to")):
        return "Data Extraction Failure"
    if "youtube" in q or "video" in q:
        return "Tool Execution Failure"
    if any(k in q for k in ("pubchem", "orcid", "twitter", "wikipedia")) or fn.endswith((".jsonld",)):
        return "Web Search Failure" if "unknown" in pred.lower() else "Data Extraction Failure"
    if fn.endswith((".pdf", ".xlsx", ".xls", ".csv", ".zip")) or "paper" in q or "standards" in q or "chart" in q:
        return "File Processing Failure"
    if "freon-12" in q or "mpa" in q or "volume in milliliters" in q:
        return "Research Failure"
    if "consensus_agree" in mode and pred != exp:
        return "Multi-Agent Coordination Failure"
    if not pred or pred == "0":
        return "Evidence Failure"
    return "Incorrect Reasoning"


def evaluate_result_file(result_file: Path):
    data = json.loads(result_file.read_text(encoding="utf-8"))
    rows = data.get("results", [])
    total = len(rows)
    first_correct = 0
    final_correct = 0
    taxonomy = Counter()
    by_split = {
        "train_optimization": {"total": 0, "correct": 0},
        "validation": {"total": 0, "correct": 0},
        "holdout": {"total": 0, "correct": 0},
    }

    for r in rows:
        exp = str(r.get("expected") or "")
        final_pred = extract_final_answer(r.get("raw_output") or "") or str(r.get("extracted") or "")
        is_final_ok = bool(r.get("is_correct")) if "is_correct" in r else bool(compare_answers(final_pred, exp))
        if is_final_ok:
            final_correct += 1
        else:
            taxonomy[classify_gaia_failure(r)] += 1

        # First-attempt prediction when recorded (or infer cleanly when consensus ran >1 path vs single run)
        first_pred = r.get("first_attempt_extracted") or extract_final_answer(r.get("first_attempt_raw") or "")
        if first_pred:
            if compare_answers(first_pred, exp):
                first_correct += 1
        elif is_final_ok and not str(r.get("mode", "")).startswith(("consensus_judge", "consensus_majority", "consensus_tiebreaker")):
            first_correct += 1

        bucket = deterministic_split_bucket(r.get("task_id", ""))
        by_split[bucket]["total"] += 1
        if is_final_ok:
            by_split[bucket]["correct"] += 1

    fail_total = max(1, total - final_correct)
    taxonomy_rates = {
        k: {"count": v, "pct_of_failures": round((v / fail_total) * 100, 2)}
        for k, v in taxonomy.most_common()
    }
    return {
        "file": str(result_file),
        "total": total,
        "final_correct": final_correct,
        "final_verified_accuracy_pct": round((final_correct / max(1, total)) * 100, 2),
        "first_attempt_correct": first_correct,
        "first_attempt_accuracy_pct": round((first_correct / max(1, total)) * 100, 2),
        "by_split": {
            b: {**vals, "accuracy_pct": round((vals["correct"] / max(1, vals["total"])) * 100, 2)}
            for b, vals in by_split.items()
        },
        "failure_taxonomy": taxonomy_rates,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--action", choices=["build_splits", "eval_all"], default="eval_all")
    args = parser.parse_args()

    splits_out = DATA_DIR / "v10_answer_free_splits.json"
    split_report = build_answer_free_splits(splits_out)
    if args.action == "build_splits":
        print(json.dumps({"splits_saved": str(splits_out), "summary": split_report["summary"]}, indent=2))
        return

    l2 = evaluate_result_file(RESULTS_DIR / "level2_v89b_full86_merged.json")
    l3 = evaluate_result_file(RESULTS_DIR / "level3_v89c_full26_final.json")
    out = {
        "splits_summary": split_report["summary"],
        "level2_baseline": l2,
        "level3_baseline": l3,
    }
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
