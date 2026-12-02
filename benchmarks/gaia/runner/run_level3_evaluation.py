import os
import sys
sys.stdout.reconfigure(line_buffering=True)
import time
import json
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
import urllib.request
from pathlib import Path

CURRENT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CURRENT_DIR))

from run_level1_and_level2_evaluation import load_data, evaluate_level

def main():
    workers = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    tasks, gt_map = load_data()
    evaluate_level(3, tasks, gt_map, "level3_evaluation_run1_live.json", "level3_evaluation_run1_v59.json", max_workers=workers)

if __name__ == "__main__":
    main()
