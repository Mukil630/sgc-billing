#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

export JAVA_HOME="/home/mukil/Data/android-dev/jdk17"
export ANDROID_HOME="/home/mukil/Data/android-dev/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:/home/mukil/Data/android-dev/gradle-8.7/bin:$PATH"

echo "[1/5] Generating Android launcher icons..."
python3 - <<'PY'
import os
from PIL import Image

src = '/home/mukil/sgc-billing/assets/icon.png'
res_dir = '/home/mukil/sgc-billing/android-app/app/src/main/res'
img = Image.open(src).convert('RGBA')
sizes = {
    'mipmap-mdpi': 48,
    'mipmap-hdpi': 72,
    'mipmap-xhdpi': 96,
    'mipmap-xxhdpi': 144,
    'mipmap-xxxhdpi': 192,
}
for folder, sz in sizes.items():
    out_dir = os.path.join(res_dir, folder)
    os.makedirs(out_dir, exist_ok=True)
    img.resize((sz, sz), Image.LANCZOS).save(os.path.join(out_dir, 'ic_launcher.png'))
print("Icons generated cleanly.")
PY

echo "[2/5] Syncing latest UI into Android assets..."
ASSETS_DIR="$SCRIPT_DIR/app/src/main/assets"
mkdir -p "$ASSETS_DIR"
cp "$ROOT_DIR/public/index.html" "$ASSETS_DIR/index.html"

echo "[3/5] Bundling local Drive & Gemini credentials (gitignored, local build only)..."
python3 - <<'PY'
import json, os

vault = json.load(open('/home/mukil/jarvis-core/storage/vault/google_drive_token.json', 'r', encoding='utf-8'))
gemini_key = ''
env_path = '/home/mukil/jarvis-core/.env'
if os.path.exists(env_path):
    for line in open(env_path, 'r', encoding='utf-8'):
        if line.strip().startswith('GEMINI_API_KEY='):
            gemini_key = line.split('=', 1)[1].strip().strip('"\' ')
            break

creds = {
    'client_id': vault.get('client_id', ''),
    'client_secret': vault.get('client_secret', ''),
    'refresh_token': vault.get('refresh_token', ''),
    'gemini_api_key': gemini_key,
}
out_path = '/home/mukil/sgc-billing/android-app/app/src/main/assets/sgc_local_creds.json'
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(creds, f)
print("Local credentials bundled (keys present:", all(bool(creds[k]) for k in ('client_id','client_secret','refresh_token')), ")")
PY

echo "sdk.dir=$ANDROID_HOME" > "$SCRIPT_DIR/local.properties"

echo "[4/5] Compiling SGC-Billing.apk with Gradle 8.7..."
cd "$SCRIPT_DIR"
gradle assembleDebug --no-daemon

APK_SRC="$SCRIPT_DIR/app/build/outputs/apk/debug/app-debug.apk"
cp "$APK_SRC" "$ROOT_DIR/SGC-Billing.apk"
cp "$APK_SRC" "$HOME/Desktop/SGC-Billing.apk"

echo "[5/5] SUCCESS! APK built at:"
ls -lh "$ROOT_DIR/SGC-Billing.apk" "$HOME/Desktop/SGC-Billing.apk"
