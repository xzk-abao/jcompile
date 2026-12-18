#!/usr/bin/env bash
# 官方 WSL 入口：用 Windows node.exe 运行 jcompile 的管理命令（doctor/test/ledger/stats/pending）。
#
# 为什么不直接用 WSL 的 Linux node：jcompile 的台账出处、Claude/Codex 配置、Codex hooks.state
# 信任键都是 Windows 路径语义；Linux node 会把 C:/、D:/ 当相对路径、~ 指向 /home。改用
# Windows node 并从 D 盘仓库目录启动，路径语义与在 Windows cmd 里运行一致。
#
# 边界：mistake 等依赖 cwd 计算 project_key 的写入命令不要走这里（Windows 下
# path.resolve('/home/...') 会得到 D:\home\...，项目归属会变）。请用 DSH 原生 Linux node：
#   node "<仓库>/compiler/jcompile.js" mistake ...
#
# 用法：scripts/jcompile-wsl.sh doctor | test [ID] | ledger | stats | pending
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="${JCOMPILE_HOOKS_DIR:-$REPO_DIR}"
SCRIPT_REL="compiler/jcompile.js"

# 依赖项目归属的写入命令不能走 Windows node（见上）。
cmd=""
for a in "$@"; do
  case "$a" in
    -*) ;;
    *) cmd="$a"; break;;
  esac
done
if [ "$cmd" = "mistake" ]; then
  echo "jcompile-wsl: mistake 会按 Windows 路径计算 project_key，请改用 DSH 原生 Linux node：node \"$REPO_DIR/$SCRIPT_REL\" mistake ..." >&2
  exit 2
fi
prev=""
for a in "$@"; do
  if [ "$prev" = "--cwd" ]; then
    case "$a" in
      /*) echo "jcompile-wsl: --cwd 传入了 WSL 路径（$a），Windows node 不会解析；请改用原生 node 或 Windows 路径" >&2; exit 2;;
    esac
  fi
  prev="$a"
done

if [ -n "${JCOMPILE_WIN_NODE:-}" ]; then
  node_exe="$JCOMPILE_WIN_NODE"
  if [ ! -x "$node_exe" ]; then
    echo "jcompile-wsl: JCOMPILE_WIN_NODE 指向的文件不可执行：$node_exe" >&2
    exit 2
  fi
else
  node_exe=""
  for c in \
    "/mnt/c/Program Files/nodejs/node.exe" \
    "/mnt/c/Program Files (x86)/nodejs/node.exe"; do
    if [ -x "$c" ]; then node_exe="$c"; break; fi
  done
  if [ -z "$node_exe" ] && [ -x /mnt/c/Windows/System32/where.exe ]; then
    found=$(/mnt/c/Windows/System32/where.exe node 2>/dev/null | tr -d '\r' | grep -iE '^[A-Za-z]:\\' | head -1 || true)
    if [ -n "$found" ]; then
      drive=$(printf '%s' "$found" | cut -c1 | tr 'A-Z' 'a-z')
      rest=$(printf '%s' "$found" | cut -c3- | tr '\\' '/')
      node_exe="/mnt/$drive/$rest"
    fi
  fi
fi
if [ -z "$node_exe" ] || [ ! -x "$node_exe" ]; then
  echo "jcompile-wsl: 未找到 Windows node.exe（可用 JCOMPILE_WIN_NODE 指定）" >&2
  exit 2
fi
if [ ! -f "$REPO_DIR/$SCRIPT_REL" ]; then
  echo "jcompile-wsl: 找不到 $REPO_DIR/$SCRIPT_REL（可用 JCOMPILE_HOOKS_DIR 指定 hooks 仓库）" >&2
  exit 2
fi

cd "$REPO_DIR"
if [ "$("$node_exe" -e 'console.log(process.platform)' 2>/dev/null)" != "win32" ]; then
  echo "jcompile-wsl: $node_exe 不是 Windows node（process.platform 非 win32）" >&2
  exit 2
fi
exec "$node_exe" "$SCRIPT_REL" "$@"
