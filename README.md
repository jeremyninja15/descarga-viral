# Descarga Viral

Aplicación web para analizar y descargar medios de enlaces compatibles usando yt-dlp.

## Funciones
- Interfaz adaptable a móviles y escritorio.
- Vista previa de título, canal, duración y miniatura.
- Descarga de video con audio o extracción de audio MP3.
- Extractor actualizado durante la construcción de la imagen Docker.
- Límites básicos de concurrencia y solicitudes.

## Plataformas y límites
La compatibilidad depende de yt-dlp y de los cambios de cada sitio. No se garantiza que todos los enlaces funcionen. Instagram puede limitar historias, destacadas y publicaciones que requieran sesión. Esta versión no solicita contraseñas ni intenta eludir privacidad, DRM o controles de acceso.

El usuario debe contar con autorización para descargar y reutilizar el contenido y respetar las condiciones de cada servicio.

## Desarrollo
Requiere Node.js 20+, Python 3, yt-dlp y FFmpeg.

```bash
npm install
npm start
```

## Railway
El repositorio incluye Dockerfile. Conecta el repositorio a Railway y despliega la rama `main`. El servidor escucha en `PORT` y expone `/health`.

## Seguridad
No expongas esta aplicación públicamente sin añadir autenticación, cuotas, límites de tamaño/tiempo y controles antiabuso adecuados.
