#!/usr/bin/env bash
# Instala el servidor de Audiolibro en un Linux sin GPU (Debian/Ubuntu) y lo deja corriendo siempre.
#
#   bash servidor/instalar.sh audiolibro-xxxxxxxxxxxx      (el código que muestra la app en Ajustes → Mi servidor)
#
# Se corre desde una copia del repositorio. Vuelve a correrlo para actualizar: no borra nada.
set -euo pipefail
CODIGO="${1:-}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
USUARIO="${SUDO_USER:-$USER}"
CASA="$(getent passwd "$USUARIO" | cut -d: -f6)"
DATOS="${DATOS:-$CASA/audiolibro-datos}"
VENV="$CASA/.audiolibro-venv"

echo "== Paquetes del sistema"
sudo apt-get update -qq
sudo apt-get install -y -qq python3 python3-venv python3-dev ffmpeg git build-essential >/dev/null

echo "== Python (torch para CPU; tarda unos minutos la primera vez)"
sudo -u "$USUARIO" python3 -m venv "$VENV"
sudo -u "$USUARIO" "$VENV/bin/pip" install -q --upgrade pip wheel
sudo -u "$USUARIO" "$VENV/bin/pip" install -q --index-url https://download.pytorch.org/whl/cpu \
  torch==2.6.0 torchaudio==2.6.0 torchvision==0.21.0
sudo -u "$USUARIO" "$VENV/bin/pip" install -q \
  "git+https://github.com/resemble-ai/chatterbox.git@ab55923c27757c90cfcc407baa57dc25a7d25217" \
  pymupdf num2words soundfile

echo "== Configuración"
sudo -u "$USUARIO" mkdir -p "$DATOS"
ARGS=(--datos "$DATOS" --mostrar)
[ -n "$CODIGO" ] && ARGS+=(--codigo-app "$CODIGO")
sudo -u "$USUARIO" "$VENV/bin/python" "$REPO/servidor/audiolibro_servidor.py" "${ARGS[@]}" >/dev/null

echo "== Servicio (arranca solo al prender el servidor)"
sudo tee /etc/systemd/system/audiolibro.service >/dev/null <<UNIT
[Unit]
Description=Servidor de Audiolibro (voz clonada)
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
User=$USUARIO
WorkingDirectory=$REPO/servidor
ExecStart=$VENV/bin/python $REPO/servidor/audiolibro_servidor.py --datos $DATOS
Restart=always
RestartSec=20
Nice=10
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now audiolibro.service
sudo systemctl restart audiolibro.service

echo
echo "Listo. El servidor corre en segundo plano (sudo journalctl -u audiolibro -f para ver qué hace)."
echo "Código manual para la app, por si no lo encuentra sola:"
sudo -u "$USUARIO" "$VENV/bin/python" "$REPO/servidor/audiolibro_servidor.py" --datos "$DATOS" --mostrar
