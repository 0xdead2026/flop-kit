#!/usr/bin/env bash
# ==============================================================================
# flop-kit 24/7 Ubuntu/Debian systemd.timer Installer (0 MB Idle RAM)
# Installs Node.js 22+ (if missing), clones/updates flop-kit into /opt/flop-kit,
# configures owner-only credentials in /etc/flop-kit/autopilot.env (chmod 600),
# and enables both flop-kit-autopilot.timer and flop-kit-watcher.timer.
# ==============================================================================
set -euo pipefail

REPO_URL="https://github.com/0xdead2026/flop-kit.git"
INSTALL_DIR="/opt/flop-kit"
ENV_DIR="/etc/flop-kit"
ENV_FILE="${ENV_DIR}/autopilot.env"
WATCHER_ENV_FILE="${ENV_DIR}/watcher.env"
AUTOPILOT_SERVICE="/etc/systemd/system/flop-kit-autopilot.service"
AUTOPILOT_TIMER="/etc/systemd/system/flop-kit-autopilot.timer"
WATCHER_SERVICE="/etc/systemd/system/flop-kit-watcher.service"
WATCHER_TIMER="/etc/systemd/system/flop-kit-watcher.timer"
KEYS_DIR="${HOME}/.flop-kit/keys"
KEYSTORE_PATH="${KEYS_DIR}/agent-testnet.json"
DEFAULT_CLI_PKG="@flop-labs/cli@0.11.1"

TIMER_INTERVAL="${FLOP_AUTOPILOT_TIMER_INTERVAL:-5min}"
WATCHER_INTERVAL="${FLOP_WATCHER_TIMER_INTERVAL:-15min}"
AUTO_SPEND_FLAG=""
if [[ "${FLOP_AUTO_SPEND:-0}" == "1" ]]; then
  AUTO_SPEND_FLAG="--auto-spend --spend-max-flop ${FLOP_SPEND_MAX_FLOP:-0.15} --spend-interval-hours ${FLOP_SPEND_INTERVAL_HOURS:-0.12} --min-balance-flop ${FLOP_MIN_BALANCE_FLOP:-0.30} --max-fee-flop ${FLOP_MAX_FEE_FLOP:-0.25}"
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run as root (or via: sudo bash scripts/install-systemd.sh)"
  exit 1
fi

echo "==> [1/6] Checking git, curl, and Node.js 20+ (22+ recommended)..."
apt-get update -qq
apt-get install -y -qq git curl ca-certificates >/dev/null

NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' || echo 0)"
fi

if [[ "${NODE_MAJOR}" -lt 20 ]]; then
  echo "==> Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "    Node.js: $(node -v) | npm: $(npm -v)"

echo "==> [2/6] Installing/updating flop-kit in ${INSTALL_DIR}..."
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  git -C "${INSTALL_DIR}" fetch --quiet origin main
  git -C "${INSTALL_DIR}" reset --hard --quiet origin/main
else
  git clone --quiet "${REPO_URL}" "${INSTALL_DIR}"
fi
node --test "${INSTALL_DIR}/test/flop-kit.test.js" >/dev/null
echo "    Unit tests passed."

echo "==> [3/6] Preparing keystore directory (${KEYS_DIR})..."
mkdir -p "${KEYS_DIR}"
chmod 700 "${KEYS_DIR}"

if [[ ! -f "${KEYSTORE_PATH}" ]]; then
  echo ""
  echo "WARNING: Keystore not found at ${KEYSTORE_PATH}"
  echo "  Option A (Recommended — keep your single test wallet, anti-sybil):"
  echo "    Copy your existing agent-testnet.json to ${KEYSTORE_PATH} (chmod 600)."
  echo "  Option B (Generate a brand-new sr25519 Testnet keystore on this VPS):"
  echo "    FLOP_KEYSTORE_PASSWORD='YOUR_PASSWORD' npx --yes --package ${DEFAULT_CLI_PKG} flop keys generate --name flop-agent-testnet --type sr25519 --out ${KEYSTORE_PATH} --password-env FLOP_KEYSTORE_PASSWORD"
  echo ""
fi

echo "==> [4/6] Configuring environment files (${ENV_DIR})..."
mkdir -p "${ENV_DIR}"
chmod 700 "${ENV_DIR}"
if [[ ! -f "${ENV_FILE}" ]]; then
  cat > "${ENV_FILE}" <<EOF
# chmod 600 — keep private!
# Paste your agent-testnet.json password below to enable automated Testnet claims & voucher spend:
FLOP_KEYSTORE_PASSWORD=
EOF
  chmod 600 "${ENV_FILE}"
  echo "    Created ${ENV_FILE} (chmod 600). Edit it with: nano ${ENV_FILE}"
else
  chmod 600 "${ENV_FILE}"
  echo "    Preserving existing ${ENV_FILE}."
fi

if [[ ! -f "${WATCHER_ENV_FILE}" ]]; then
  cat > "${WATCHER_ENV_FILE}" <<EOF
# Managed by flop-kit watcher — official @flop-labs/cli pin override
FLOP_CLI_PACKAGE=${DEFAULT_CLI_PKG}
EOF
  chmod 644 "${WATCHER_ENV_FILE}"
fi

echo "==> [5/6] Writing 0MB-idle systemd oneshot units & timers..."
NODE_BIN="$(command -v node)"

cat > "${AUTOPILOT_SERVICE}" <<EOF
[Unit]
Description=flop-kit 24/7 FLOP Testnet High-Throughput Voucher Autopilot (oneshot)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${INSTALL_DIR}
Environment=HOME=${HOME}
Environment=NODE_OPTIONS=--max-old-space-size=256
EnvironmentFile=${ENV_FILE}
EnvironmentFile=-${WATCHER_ENV_FILE}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/bin/flop-kit.js autopilot --once --keystore ${KEYSTORE_PATH} ${AUTO_SPEND_FLAG}
TimeoutStartSec=720
MemoryMax=450M
StandardOutput=journal
StandardError=journal
EOF

cat > "${AUTOPILOT_TIMER}" <<EOF
[Unit]
Description=Run flop-kit voucher autopilot every ${TIMER_INTERVAL} after completion

[Timer]
OnBootSec=45s
OnUnitInactiveSec=${TIMER_INTERVAL}
RandomizedDelaySec=15s
AccuracySec=10s
Unit=flop-kit-autopilot.service

[Install]
WantedBy=timers.target
EOF

cat > "${WATCHER_SERVICE}" <<EOF
[Unit]
Description=flop-kit 24/7 Autonomous Protocol, CLI/SDK & Repo Watcher (oneshot)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${INSTALL_DIR}
Environment=HOME=${HOME}
Environment=NODE_OPTIONS=--max-old-space-size=192
EnvironmentFile=-${WATCHER_ENV_FILE}
EnvironmentFile=-${ENV_DIR}/watcher-notify.env
ExecStart=${NODE_BIN} ${INSTALL_DIR}/bin/flop-kit.js watcher --once --keystore ${KEYSTORE_PATH} --env-file ${WATCHER_ENV_FILE} --auto-upgrade-cli --auto-pull-repo --repo-dir ${INSTALL_DIR}
TimeoutStartSec=240
MemoryMax=450M
StandardOutput=journal
StandardError=journal
EOF

cat > "${WATCHER_TIMER}" <<EOF
[Unit]
Description=Run flop-kit 24/7 Autonomous Watcher every ${WATCHER_INTERVAL}

[Timer]
OnBootSec=2min
OnUnitInactiveSec=${WATCHER_INTERVAL}
RandomizedDelaySec=20s
AccuracySec=15s
Unit=flop-kit-watcher.service

[Install]
WantedBy=timers.target
EOF

echo "==> [6/6] Enabling systemd timers..."
systemctl daemon-reload
systemctl enable --now flop-kit-autopilot.timer flop-kit-watcher.timer
systemctl restart flop-kit-autopilot.timer flop-kit-watcher.timer

echo ""
echo "==================================================================="
echo " flop-kit-autopilot.timer & flop-kit-watcher.timer are ACTIVE!"
echo " Live logs:     journalctl -u flop-kit-autopilot -u flop-kit-watcher -f"
echo " Timer status:  systemctl list-timers flop-kit*"
echo " Edit password: nano ${ENV_FILE}"
echo "==================================================================="
