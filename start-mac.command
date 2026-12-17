#!/bin/bash
cd "$(dirname "$0")"
if command -v python3 >/dev/null 2>&1; then
  python3 server.py
else
  echo "没找到 Python 3，请先安装：https://www.python.org/downloads/"
  read -n 1 -s -r -p "按任意键关闭"
fi
