#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/local-agent-subagents"

echo "Installing local-agent-subagents plugin to: ${TARGET_DIR}"
mkdir -p "${TARGET_DIR}/server"

for item in plugin.json mcp_config.json README.md README.zh-CN.md LICENSE assets agents skills rules sidecars; do
  if [ -e "${SOURCE_DIR}/${item}" ]; then
    rm -rf "${TARGET_DIR}/${item}"
    cp -R "${SOURCE_DIR}/${item}" "${TARGET_DIR}/${item}"
  fi
done

for sub in package.json package-lock.json index.mjs lib; do
  if [ -e "${SOURCE_DIR}/server/${sub}" ]; then
    rm -rf "${TARGET_DIR}/server/${sub}"
    cp -R "${SOURCE_DIR}/server/${sub}" "${TARGET_DIR}/server/${sub}"
  fi
done

echo "Installing MCP server dependencies..."
(cd "${TARGET_DIR}/server" && npm install --omit=dev --no-audit --no-fund)

echo ""
echo "Done! Plugin installed to ${TARGET_DIR}"
echo "Antigravity will load 'local-agent-subagents' automatically (restart or refresh the app if needed)."
