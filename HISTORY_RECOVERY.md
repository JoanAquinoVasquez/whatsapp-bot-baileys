# Recuperar mensajes de muchos chats

El comando `replay-pending` solo responde mensajes que ya estén guardados en `pending-messages/`. Si Baileys nunca recibió esos mensajes, se necesita una sincronización del historial de WhatsApp.

## Alcance

El modo de recuperación usa el conteo de mensajes no leídos que WhatsApp envía con cada chat. Dentro de ese conteo revisa hasta cinco mensajes entrantes recientes, agrupa los textos desde `PENDING_HISTORY_SINCE` hasta el arranque del bot y prepara una respuesta por chat si no hubo una salida posterior. Excluye grupos, estados, chats silenciados e identificadores sin número de teléfono resuelto. Una marca manual de «no leído» sin un conteo positivo no basta para preparar una respuesta.

La fecha limita lo que se guarda, pero WhatsApp/Baileys puede transferir más historial durante la sincronización. El historial completo puede consumir mucha memoria y el servidor ya presentó errores de memoria, así que conviene hacerlo solo en `session-1` y vigilar los logs y la memoria.

## Despliegue normal

Sube los archivos modificados al directorio del bot. El workflow de GitHub Actions del API no despliega ese directorio. Conserva el `.env` y `sessions/` del servidor y deja `BAILEYS_FULL_HISTORY` sin activar. Reinicia PM2 y comprueba en los logs que `session-1` vuelva a conectarse con sus credenciales actuales.

## Prueba de recuperación

La sincronización en producción todavía requiere una prueba. Hazla en una ventana en la que puedas vigilar el servidor, con acceso al teléfono para escanear el QR si hace falta. Para activar temporalmente el modo en `session-1`, agrega estas variables al `.env` del servidor.

```env
BAILEYS_SESSIONS=session-1
BAILEYS_FULL_HISTORY=true
PENDING_HISTORY_SINCE=2026-09-01
```

La solicitud de historial completo se envía durante la vinculación. Para probarla con una vinculación nueva, detén PM2 y mueve `sessions/session-1` a `sessions/session-1.backup-historial` antes de volver a arrancar. Comprueba que la carpeta de destino esté libre y conserva el dispositivo original en la lista de **Dispositivos vinculados**. Si hay un cupo libre, escanea el QR nuevo como dispositivo adicional. Durante el cambio el bot se detiene hasta que se conecta el nuevo dispositivo.

Sube la versión de `BotInstance.js` que usa Ubuntu Desktop antes de repetir la prueba. El perfil de macOS Desktop coincidió con el cierre `428` antes de emitir el QR. Ubuntu sigue solicitando el historial completo durante el registro. La cantidad de historial disponible se confirma después de vincular.

Si necesitas volver a la sesión original, detén PM2, mueve la carpeta nueva de sesión a otro nombre y devuelve `sessions/session-1.backup-historial` a `sessions/session-1`. Arranca con el historial completo desactivado. La cola está fuera del directorio de credenciales.

El envío de pendientes queda bloqueado hasta que Baileys reciba un lote `FULL` al 100 % y pase un minuto sin más lotes ni mensajes antiguos. Busca `Recuperación histórica completada` en los logs y revisa el conteo antes de hacer una prueba. Las líneas `Lote de historial` muestran el rango de fechas y cuántos textos llegaron. Un conteo de cero pendientes por sí solo no confirma que WhatsApp haya enviado los tres meses de historial.

```bash
npm run replay-pending -- --dry-run --limit=5
npm run replay-pending -- --limit=5
```

El primer comando muestra los conteos sin contactar a nadie. El segundo envía hasta cinco respuestas por sesión conectada. Tras el primer lote, revisa en WhatsApp que las respuestas sean pertinentes antes de continuar.

## Al terminar

Desactiva `BAILEYS_FULL_HISTORY`, elimina `PENDING_HISTORY_SINCE` y restablece el valor habitual de `BAILEYS_SESSIONS`. Reinicia PM2. La cola ya guardada persiste después del reinicio.
