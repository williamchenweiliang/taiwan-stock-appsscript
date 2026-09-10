#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
台股排程規則版本快照與隨時復原工具 (Prompt Version & Restore Utility)
支援隨時查看歷史快照、建立新快照、以及一鍵復原至任何歷史基準版本。
"""

import os
import sys
import shutil
import argparse
from datetime import datetime

# 固定 UTF-8 輸出避免 Windows 主機中文亂碼
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

REPO_DIR = os.path.dirname(os.path.abspath(__file__))
HISTORY_DIR = os.path.join(REPO_DIR, "prompts_history")

STOCK_ACTIVE_FILE = os.path.join(REPO_DIR, "台股個股收盤分析_排程規則.md")
MARKET_ACTIVE_FILE = os.path.join(REPO_DIR, "台股當日收盤分析_排程規則.md")


def ensure_history_dir():
    os.makedirs(HISTORY_DIR, exist_ok=True)


def list_snapshots():
    ensure_history_dir()
    files = [f for f in os.listdir(HISTORY_DIR) if f.endswith('.md')]
    if not files:
        print("目前 prompts_history 目錄下尚無任何快照檔案。")
        return

    print("================================================================================")
    print("【台股排程規則歷史快照一覽表】")
    print("================================================================================")
    for idx, f in enumerate(sorted(files), 1):
        full_path = os.path.join(HISTORY_DIR, f)
        mtime = datetime.fromtimestamp(os.path.getmtime(full_path)).strftime('%Y-%m-%d %H:%M:%S')
        size = os.path.getsize(full_path)
        print(f"[{idx:02d}] {f}")
        print(f"     更新時間: {mtime} | 檔案大小: {size:,} 位元組")
    print("================================================================================\n")


def create_snapshot(note=None):
    ensure_history_dir()
    now_str = datetime.now().strftime("%Y%m%d_%H%M%S")
    note_str = f"_{note}" if note else ""

    created = []
    if os.path.exists(STOCK_ACTIVE_FILE):
        dst = os.path.join(HISTORY_DIR, f"台股個股收盤分析_snapshot_{now_str}{note_str}.md")
        shutil.copy2(STOCK_ACTIVE_FILE, dst)
        created.append(dst)

    if os.path.exists(MARKET_ACTIVE_FILE):
        dst = os.path.join(HISTORY_DIR, f"台股當日收盤分析_snapshot_{now_str}{note_str}.md")
        shutil.copy2(MARKET_ACTIVE_FILE, dst)
        created.append(dst)

    if created:
        print(f"已成功建立新快照：")
        for c in created:
            print(f"  - {os.path.basename(c)}")
    else:
        print("未找到活動規則檔案，未建立快照。")


def restore_preset(target):
    ensure_history_dir()
    target = target.lower()

    if target in ["stock-v1.4.1", "v1.4.1", "stock", "個股"]:
        src = os.path.join(HISTORY_DIR, "台股個股收盤分析_V1.4.1_9檔基準完整版.md")
        dst = STOCK_ACTIVE_FILE
        name = "個股收盤分析 V1.4.1 (9檔純淨基準版)"
    elif target in ["stock-v1.1.0", "v1.1.0", "10檔"]:
        src = os.path.join(HISTORY_DIR, "台股個股收盤分析_V1.1.0_10檔原始完整版.md")
        dst = STOCK_ACTIVE_FILE
        name = "個股收盤分析 V1.1.0 (10檔原始完整版)"
    elif target in ["market-v2.10.9", "v2.10.9", "market", "大盤"]:
        src = os.path.join(HISTORY_DIR, "台股當日收盤分析_V2.10.9_原始完整版.md")
        dst = MARKET_ACTIVE_FILE
        name = "大盤當日收盤分析 V2.10.9 (原始完整版)"
    else:
        # 嘗試在 HISTORY_DIR 搜尋符合檔名關鍵字的快照
        matches = [f for f in os.listdir(HISTORY_DIR) if target in f.lower() and f.endswith('.md')]
        if len(matches) == 1:
            src = os.path.join(HISTORY_DIR, matches[0])
            if "個股" in matches[0]:
                dst = STOCK_ACTIVE_FILE
            else:
                dst = MARKET_ACTIVE_FILE
            name = f"快照檔案: {matches[0]}"
        elif len(matches) > 1:
            print(f"找到多個符合 '{target}' 的快照，請更精確指定：")
            for m in matches:
                print(f"  - {m}")
            return
        else:
            print(f"錯誤：找不到對應的快照 '{target}'。")
            print("可用預設：stock-v1.4.1 (9檔), stock-v1.1.0 (10檔), market-v2.10.9 (大盤)")
            return

    if not os.path.exists(src):
        print(f"錯誤：來源快照檔案不存在：{src}")
        return

    # 復原前先對現有工作檔案自動建立備份快照，防止誤觸覆蓋
    if os.path.exists(dst):
        auto_backup = os.path.join(
            HISTORY_DIR,
            f"{os.path.splitext(os.path.basename(dst))[0]}_auto_backup_before_restore_{datetime.now().strftime('%Y%m%d_%H%M%S')}.md"
        )
        shutil.copy2(dst, auto_backup)
        print(f"復原前安全防護：已將現行版本自動備份至 {os.path.basename(auto_backup)}")

    shutil.copy2(src, dst)
    print(f"已成功復原至：{name}！")
    print(f"目標檔案：{os.path.basename(dst)} (長度: {os.path.getsize(dst):,} 位元組)")


def main():
    parser = argparse.ArgumentParser(description="台股排程規則版本快照與隨時復原工具")
    parser.add_argument("--list", "-l", action="store_true", help="列出目前所有歷史快照與備份")
    parser.add_argument("--snapshot", "-s", type=str, nargs="?", const="", help="建立當前規則的最新快照備份（可附附註說明）")
    parser.add_argument("--restore", "-r", type=str, help="復原指定版本 (例: stock-v1.4.1, stock-v1.1.0, market-v2.10.9 或自訂快照關鍵字)")

    args = parser.parse_args()

    if args.list or len(sys.argv) == 1:
        list_snapshots()
    elif args.snapshot is not None:
        create_snapshot(args.snapshot)
    elif args.restore:
        restore_preset(args.restore)


if __name__ == "__main__":
    main()
