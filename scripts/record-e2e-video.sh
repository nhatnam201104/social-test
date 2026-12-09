#!/usr/bin/env bash
#
# record-e2e-video.sh — capture a real-time 1280x720 H.264 MP4 evidence recording of
# `scripts/e2e-gateway.mjs` running against the live Docker Compose stack (PostgreSQL + Redis +
# auth-user-service + api-gateway).
#
# Zero npm dependencies: relies only on standard Linux tools (Xvfb, xterm, ffmpeg, ffprobe).
#
# Usage:
#   bash scripts/record-e2e-video.sh [output.mp4] [output.log]
#
set -euo pipefail

OUTPUT_MP4="${1:-e2e-artifacts/e2e-gateway-evidence.mp4}"
OUTPUT_LOG="${2:-e2e-artifacts/e2e-gateway-log.txt}"
OUTPUT_DIR="$(dirname "$OUTPUT_MP4")"
RC_FILE="${OUTPUT_DIR}/.e2e-exit-code"
DISPLAY_NUM="${E2E_DISPLAY:-:99}"
export E2E_SLOW_MS="${E2E_SLOW_MS:-450}"

mkdir -p "$OUTPUT_DIR"
rm -f "$OUTPUT_MP4" "$OUTPUT_LOG" "$RC_FILE"

for bin in Xvfb xterm ffmpeg ffprobe node; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: required binary '$bin' not found on PATH" >&2
    exit 1
  fi
done

XVFB_PID=""
FFMPEG_PID=""

cleanup() {
  if [ -n "$FFMPEG_PID" ] && kill -0 "$FFMPEG_PID" 2>/dev/null; then
    kill -INT "$FFMPEG_PID" 2>/dev/null || true
    wait "$FFMPEG_PID" 2>/dev/null || true
  fi
  if [ -n "$XVFB_PID" ] && kill -0 "$XVFB_PID" 2>/dev/null; then
    kill -TERM "$XVFB_PID" 2>/dev/null || true
    wait "$XVFB_PID" 2>/dev/null || true
  fi
  rm -f "$RC_FILE"
}
trap cleanup EXIT

# 1. Start headless X11 framebuffer (1280x720, 24-bit color)
Xvfb "$DISPLAY_NUM" -screen 0 1280x720x24 -nolisten tcp >/dev/null 2>&1 &
XVFB_PID=$!

SOCK_NUM="${DISPLAY_NUM#:}"
for _ in $(seq 1 50); do
  if [ -S "/tmp/.X11-unix/X${SOCK_NUM}" ]; then
    break
  fi
  sleep 0.1
done

if [ ! -S "/tmp/.X11-unix/X${SOCK_NUM}" ]; then
  echo "ERROR: Xvfb failed to open display ${DISPLAY_NUM}" >&2
  exit 1
fi

# 2. Start H.264 screen recorder targeting the virtual display
ffmpeg -y -nostdin -loglevel warning \
  -f x11grab -video_size 1280x720 -framerate 24 -i "${DISPLAY_NUM}.0" \
  -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -movflags +faststart \
  "$OUTPUT_MP4" &
FFMPEG_PID=$!
sleep 1

# 3. Run the live E2E suite inside a dark-themed high-contrast terminal window
RUNNER_CMD="node scripts/e2e-gateway.mjs 2>&1 | tee \"${OUTPUT_LOG}\"; ec=\${PIPESTATUS[0]}; echo \"\$ec\" > \"${RC_FILE}\"; sleep 4"

DISPLAY="$DISPLAY_NUM" timeout 180 xterm \
  -fa "DejaVu Sans Mono" -fs 11 \
  -bg "#0b1120" -fg "#e2e8f0" \
  -geometry "136x38+8+8" \
  -T "social-test | Batch 1b-ii api-gateway E2E Evidence" \
  -e bash -c "$RUNNER_CMD" || true

# 4. Finalize MP4 container cleanly before inspecting
if [ -n "$FFMPEG_PID" ] && kill -0 "$FFMPEG_PID" 2>/dev/null; then
  kill -INT "$FFMPEG_PID" 2>/dev/null || true
  wait "$FFMPEG_PID" 2>/dev/null || true
  FFMPEG_PID=""
fi

if [ ! -s "$OUTPUT_MP4" ]; then
  echo "ERROR: evidence video was not produced at ${OUTPUT_MP4}" >&2
  exit 1
fi

echo "--- E2E Transcript (${OUTPUT_LOG}) ---"
if [ -f "$OUTPUT_LOG" ]; then
  cat "$OUTPUT_LOG"
fi

echo "--- Evidence Video Metadata (${OUTPUT_MP4}) ---"
ls -lh "$OUTPUT_MP4"
ffprobe -v error -select_streams v:0 \
  -show_entries stream=codec_name,width,height,r_frame_rate \
  -show_entries format=duration,size \
  -of default=noprint_wrappers=1 "$OUTPUT_MP4"

E2E_RC=1
if [ -f "$RC_FILE" ]; then
  E2E_RC="$(cat "$RC_FILE")"
fi
exit "$E2E_RC"
