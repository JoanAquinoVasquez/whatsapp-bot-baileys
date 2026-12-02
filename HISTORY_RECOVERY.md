# Recuperar mensajes de muchos chats

El comando `replay-pending` solo responde mensajes que ya estén guardados en `pending-messages/`. Si Baileys nunca recibió esos mensajes, se necesita una sincronización del historial de WhatsApp.

## Alcance

El modo de recuperación usa el conteo de mensajes no leídos que WhatsApp envía con cada chat. Dentro de ese conteo revisa hasta cinco mensajes entrantes recientes, agrupa los textos desde `PENDING_HISTORY_SINCE` hasta el arranque del bot y prepara una respuesta por chat si no hubo una salida posterior. Excluye grupos, estados y chats silenciados. Una marca manual de «no leído» sin un conteo positivo no basta para preparar una respuesta.

Si WhatsApp identifica un chat solo con un LID, se conserva esa dirección para responder al mismo chat. La API lo registra con el prefijo `lid:`. Si la sesión vinculada todavía carece de su propio LID, ese chat queda en cola hasta que la sesión pueda enviarle una respuesta.

La fecha limita lo que se guarda. Usa el modo `recent` en este servidor para procesar los lotes recientes. En este modo se rechaza `FULL` antes de descargarlo. WhatsApp decide qué fechas incluye el lote reciente y puede entregar menos de tres meses.

## Despliegue normal

Sube los archivos modificados al directorio del bot. El workflow de GitHub Actions del API no despliega ese directorio. Conserva el `.env` y `sessions/` del servidor. En modo normal deja `PENDING_HISTORY_MODE` vacío y `BAILEYS_FULL_HISTORY=false`. Reinicia PM2 y comprueba en los logs que `session-1` vuelva a conectarse con sus credenciales actuales.

## Prueba de recuperación

La sincronización en producción todavía requiere una prueba. Hazla en una ventana en la que puedas vigilar el servidor, con acceso al teléfono para escanear el QR si hace falta. Para activar temporalmente el modo en `session-1`, agrega estas variables al `.env` del servidor.

```env
BAILEYS_SESSIONS=session-1
BAILEYS_FULL_HISTORY=false
PENDING_HISTORY_MODE=recent
PENDING_HISTORY_SINCE=2026-09-01
```

Para recibir la sincronización inicial, detén PM2 y mueve `sessions/session-1` a un respaldo único antes de volver a arrancar. Comprueba que la carpeta de destino esté libre y conserva el dispositivo original en la lista de **Dispositivos vinculados**. Si hay un cupo libre, escanea el QR nuevo como dispositivo adicional. Durante el cambio el bot se detiene hasta que se conecta el nuevo dispositivo.

El modo `recent` prevalece si PM2 conserva `BAILEYS_FULL_HISTORY=true` de una prueba anterior. Si en otro servidor necesitas probar el historial completo, usa `PENDING_HISTORY_MODE=full`. El modo `full` usa el perfil Ubuntu Desktop. Su descarga puede consumir más memoria.

Si necesitas volver a la sesión original, detén PM2, mueve la carpeta nueva de sesión a otro nombre y devuelve el respaldo de esa prueba a `sessions/session-1`. Reinicia en modo normal. La cola está fuera del directorio de credenciales.

El envío de pendientes queda bloqueado hasta que Baileys reciba `RECENT` al 100 % en modo reciente, o `FULL` al 100 % en modo completo, y pase un minuto sin más lotes ni mensajes antiguos. Busca `Recuperación histórica completada` en los logs y revisa el conteo antes de hacer una prueba. Las líneas `Lote de historial` muestran el rango de fechas y cuántos textos llegaron. Un conteo de cero pendientes por sí solo no confirma que WhatsApp haya enviado los tres meses de historial.

```bash
npm run replay-pending -- --dry-run --limit=1
npm run replay-pending -- --limit=1
```

El primer comando muestra los conteos sin contactar a nadie. El segundo envía hasta una respuesta por sesión conectada. Confirma en WhatsApp que llegó al chat esperado y que la respuesta es pertinente antes de ampliar la tanda.

## Al terminar

Reinicia PM2 con `PENDING_HISTORY_MODE=` y `PENDING_HISTORY_SINCE=` vacíos, `BAILEYS_FULL_HISTORY=false` y el valor habitual de `BAILEYS_SESSIONS`. La cola ya guardada persiste después del reinicio.

Si necesitas reiniciar para reanudar solo lo que ya quedó en la cola de no leídos, conserva la vinculación y usa `PENDING_HISTORY_MODE=resume`, `BAILEYS_FULL_HISTORY=false` y `PENDING_HISTORY_SINCE=`. El bot usa la cola guardada sin solicitar otro historial. Empieza con `npm run replay-pending -- --dry-run --limit=1`.

Cuando la conexión se corta por momentos, `npm run replay-pending -- --limit=1 --wait-connected=60` espera hasta 60 segundos por una sesión conectada y hace un solo intento de enviar la respuesta. Si la sesión nunca conecta, la solicitud vence y la cola queda guardada. Si el resultado de un intento es incierto, revisa WhatsApp antes de repetirlo.
