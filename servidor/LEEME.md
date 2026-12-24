# Servidor de Audiolibro (en la casa, sin GPU)

Graba los libros con la voz clonada (Chatterbox en CPU) y le entrega a la app la «voz del celular».
La app lo encuentra sola y el usuario nunca ve nada de esto.

## Instalar (una vez)

En el servidor (Debian/Ubuntu, con Tailscale ya conectado a la misma cuenta que el celular):

```sh
git clone -b fase-1-app-android https://github.com/cristian-andres-criollo/audiolibro-app.git
cd audiolibro-app
bash servidor/instalar.sh audiolibro-xxxxxxxxxxxx   # el código de la app: Ajustes → Mi servidor
```

Deja un servicio `audiolibro` que arranca solo. Puerto 8765 (si hay firewall: `sudo ufw allow in on tailscale0 to any port 8765`).
La app encuentra el servidor por ntfy con ese código; si no, en Ajustes → Mi servidor → «Conectar a mano»
se pone lo que imprime `--mostrar` (`http://100.x.y.z:8765#clave`).

## Lo que hace la app con él

- **Tu voz → Elegir nota de voz**: sube la muestra (`POST /voz`).
- **Libro → ⋮ → Grabar con mi voz HD**: manda las frases (`POST /libros`). El servidor graba en segundo plano;
  la app revisa `GET /libros` cada minuto mientras está abierta, baja el paquete (`/libros/<id>/paquete`) y el
  libro de texto pasa a ser audiolibro con el mismo progreso. Después lo borra del servidor.
- **Tu voz en el celular**: baja `GET /voz-celular` (Piper, ~64 MB) y lee sin internet.

## Voz del celular

Se entrena una vez en Colab con `colab/Entrenar_voz_celular.ipynb` (GPU L4, varias horas) y se sube:

```sh
curl -H "X-Clave: <clave>" --data-binary @voz_celular.tar.bz2 http://<servidor>:8765/voz-celular
```

## Mantenimiento

- Ver qué hace: `sudo journalctl -u audiolibro -f`
- Datos: `~/audiolibro-datos` (config.json con la clave, la voz y los libros en curso).
- Ajustes de la voz en `config.json`: `modelo` (v3/latam), `exageracion`, `cfg`, `temperatura`, `dialogos`, `hilos` (CPU).
- `aviso`: un tema de ntfy para que llegue una notificación al celular cuando un libro termina.
- Actualizar: `git pull && bash servidor/instalar.sh`.
